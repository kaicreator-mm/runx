/**
 * T08 watchdog-child — THE independent gate watchdog OS process (F-D03).
 *
 * Spawned (detached) and supervised by GateWatchdogService; NEVER runs inside
 * the agent. It owns nothing but the node's gating truth:
 *
 *   - reads the generation-bumped bindings.json the supervisor publishes
 *     (atomic tmp+rename) and ACKs every adopted generation via ack.json /
 *     health.json — no binding is ever silently untracked;
 *   - reads the enforcement heartbeat the GateRuntime persists through its
 *     executor (the /run/ecf/heartbeat seam: uptime seconds) and computes its
 *     age on the node monotonic clock — the SAME clock the gate refreshes;
 *   - on a stale/missing heartbeat it runs the REAL verified-cut ladder
 *     (watchdogSweep from @ecf/network: veth delete trusted only after
 *     verified absence, kill-switch fallback verified live, unverified cuts
 *     stay listed) over the CURRENT binding set;
 *   - records every cut as receipts/<jobId>.json + sweeps.ndjson evidence;
 *   - keeps health.json fresh (pid + acked generation) so the supervisor's
 *     fail-closed health checks see it; on SIGTERM it marks "stopping".
 *
 * Executor backends:
 *   host mode (default): host commands (ip/nft) via child_process — requires
 *   the privileged Linux worker; failures fail the cut honestly ("failed",
 *   retried next sweep).
 *   fixture mode (--fixture-links <dir> + --uptime-file <path>): a file-backed
 *   stand-in for the privileged ladder used by tests on unprivileged dev
 *   machines — "ip link del" becomes rename-to-<veth>.cut and verification is
 *   the real absence check. NOT a real E3 tuple; never claimed as one.
 *
 * usage:
 *   node watchdog-child.ts --run-dir <dir> --heartbeat <path>
 *        [--poll-ms <ms>] [--stale-threshold-ms <ms>] [--exec-timeout-ms <ms>]
 *        [--uptime-file <path>] [--fixture-links <dir>]
 */
import { execFile } from "node:child_process";
import { appendFile, readFile, rename, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { watchdogSweep, type GateExecutor, type WatchdogJobRef } from "@ecf/network";

interface ChildConfig {
  runDir: string;
  heartbeat: string;
  pollMs: number;
  staleThresholdMs: number;
  execTimeoutMs: number;
  uptimeFile: string | null;
  fixtureLinks: string | null;
}

function parseArgv(argv: readonly string[]): ChildConfig {
  const get = (flag: string): string | undefined => {
    const i = argv.indexOf(flag);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const runDir = get("--run-dir");
  const heartbeat = get("--heartbeat");
  if (runDir == null || heartbeat == null) {
    console.error("watchdog-child: --run-dir and --heartbeat are required");
    process.exit(2);
  }
  const int = (raw: string | undefined, fallback: number): number => {
    const n = raw == null ? Number.NaN : Number.parseInt(raw, 10);
    return Number.isFinite(n) && n > 0 ? n : fallback;
  };
  return {
    runDir: path.resolve(runDir),
    heartbeat: path.resolve(heartbeat),
    pollMs: int(get("--poll-ms"), 250),
    staleThresholdMs: int(get("--stale-threshold-ms"), 10_000),
    execTimeoutMs: int(get("--exec-timeout-ms"), 10_000),
    uptimeFile: get("--uptime-file") != null ? path.resolve(get("--uptime-file")!) : null,
    fixtureLinks: get("--fixture-links") != null ? path.resolve(get("--fixture-links")!) : null,
  };
}

/** Parse "seconds. centiseconds" (the /proc/uptime first field shape). */
function parseUptimeSecondsToMs(text: string): number | null {
  const first = text.trim().split(/\s+/)[0] ?? "";
  if (!/^[0-9]+\.[0-9]+$/.test(first)) return null;
  return Math.round(Number(first) * 1000);
}

async function readUptimeMs(cfg: ChildConfig): Promise<number | "STALE"> {
  try {
    const text = await readFile(cfg.uptimeFile ?? "/proc/uptime", "utf8");
    return parseUptimeSecondsToMs(text) ?? "STALE";
  } catch {
    return "STALE";
  }
}

async function readHeartbeatUptimeMs(cfg: ChildConfig): Promise<number | "STALE"> {
  // M3: the heartbeat writer is non-atomic in place — a torn/partial read is
  // transient, so a failed/unparsable read is retried with a small bounded
  // budget (mirroring the service's readHealthWithRetry) before it counts as
  // a STALE determination at all.
  const attempts = 3;
  for (let attempt = 1; ; attempt++) {
    try {
      const text = await readFile(cfg.heartbeat, "utf8");
      const parsed = parseUptimeSecondsToMs(text);
      if (parsed != null) return parsed;
    } catch {
      /* missing or unreadable this attempt */
    }
    if (attempt >= attempts) return "STALE";
    await sleep(25);
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Host commands (ip/nft) with a bounded timeout — the production ladder. */
function hostExecutor(execTimeoutMs: number): GateExecutor {
  return {
    exec(
      argv: readonly string[],
      opts?: { timeoutMs?: number; input?: string },
    ): Promise<{ code: number; stdout: string; stderr: string }> {
      return new Promise((resolve) => {
        const child = execFile(
          argv[0] ?? "",
          argv.slice(1),
          { timeout: opts?.timeoutMs ?? execTimeoutMs, shell: false, encoding: "utf8" },
          (err, stdout, stderr) => {
            if (err != null && (err as NodeJS.ErrnoException).code === "ENOENT") {
              resolve({ code: -1, stdout: "", stderr: `${argv[0]} not available` });
              return;
            }
            const errCode = (err as { code?: unknown } | null)?.code;
            const code = typeof errCode === "number" ? errCode : err != null ? -1 : 0;
            resolve({ code, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
          },
        );
        // nft -f - stdin payloads (the kill-switch ladder) ride the same seam.
        if (opts?.input !== undefined) child.stdin?.end(opts.input);
        else child.stdin?.end();
      });
    },
  };
}

/**
 * File-backed fixture executor: the verified-cut ladder against files.
 * `ip link del <v>` renames <dir>/<safe(v)> to <dir>/<safe(v)>.cut;
 * `ip link show <v>` is the genuine absence check; every other argv fails —
 * so the kill-switch fallback stays honestly "failed" in fixture mode.
 */
function fixtureExecutor(linksDir: string): GateExecutor {
  return {
    async exec(
      argv: readonly string[],
    ): Promise<{ code: number; stdout: string; stderr: string }> {
      const safe = (raw: string): string => raw.replace(/[^a-zA-Z0-9_.-]+/g, "-");
      if (argv[0] === "ip" && argv[1] === "link" && argv[2] === "del" && typeof argv[3] === "string") {
        const from = path.join(linksDir, safe(argv[3]));
        try {
          await rename(from, `${from}.cut`);
          return { code: 0, stdout: "", stderr: "" };
        } catch (err) {
          return { code: 1, stdout: "", stderr: `cannot delete ${argv[3]}: ${(err as Error).message}` };
        }
      }
      if (argv[0] === "ip" && argv[1] === "link" && argv[2] === "show" && typeof argv[3] === "string") {
        try {
          await stat(path.join(linksDir, safe(argv[3])));
          return { code: 0, stdout: "link", stderr: "" };
        } catch {
          return { code: 1, stdout: '', stderr: `Device "${argv[3]}" does not exist.` };
        }
      }
      return { code: 1, stdout: "", stderr: "fixture executor: unsupported argv" };
    },
  };
}

interface BindingsFile {
  generation: number;
  jobs: WatchdogJobRef[];
}

async function main(): Promise<void> {
  const cfg = parseArgv(process.argv.slice(2));
  const receiptsDir = path.join(cfg.runDir, "receipts");
  const ackPath = path.join(cfg.runDir, "ack.json");
  const healthPath = path.join(cfg.runDir, "health.json");
  const sweepsPath = path.join(cfg.runDir, "sweeps.ndjson");
  const startedAt = new Date().toISOString();

  // Generation 0 = the initial empty binding set (the service's first
  // publishBindings() bumps to 1); "no bindings file yet" IS generation 0.
  let generation = 0;
  let jobs: WatchdogJobRef[] = [];
  let sweeping = false;
  let sweepCount = 0;
  let tmpSeq = 0;
  // M1: a transient Windows rename failure (an open handle mid-read) must not
  // lose the tick — one bounded retry, then the next poll retries anyway.
  const renameAtomic = async (tmp: string, file: string): Promise<void> => {
    try {
      await rename(tmp, file);
    } catch {
      await new Promise((r) => setTimeout(r, 25));
      await rename(tmp, file);
    }
  };

  const writeJson = async (file: string, value: unknown): Promise<void> => {
    // Atomic publish (M1): tmp+rename — a concurrent reader (the service's
    // adoption/health/ack probes) never observes a truncated/torn record.
    const tmp = `${file}.${process.pid}.${tmpSeq++}.tmp`;
    await writeFile(tmp, JSON.stringify(value), "utf8");
    await renameAtomic(tmp, file);
  };

  const writeHealth = async (state?: string): Promise<void> => {
    await writeJson(healthPath, { pid: process.pid, generation, at: new Date().toISOString(), sweeps: sweepCount, ...(state !== undefined ? { state } : {}) });
  };

  const loadBindings = async (): Promise<void> => {
    let parsed: BindingsFile;
    try {
      parsed = JSON.parse(await readFile(path.join(cfg.runDir, "bindings.json"), "utf8")) as BindingsFile;
    } catch {
      return; // not published yet — the initial empty set stays in force
    }
    if (!Number.isFinite(parsed?.generation) || parsed.generation <= generation) return;
    generation = parsed.generation;
    jobs = Array.isArray(parsed.jobs) ? parsed.jobs : [];
    await writeJson(ackPath, { generation, at: new Date().toISOString() });
    await writeHealth();
  };

  const executor: GateExecutor = cfg.fixtureLinks !== null ? fixtureExecutor(cfg.fixtureLinks) : hostExecutor(cfg.execTimeoutMs);

  // M3 stale confirmation: a SINGLE stale/over-threshold determination is
  // never enough to cut — the heartbeat writer is non-atomic in place, so one
  // torn/unparsable read must never kill healthy workloads. A sweep only runs
  // on the SECOND consecutive stale/over-threshold determination across
  // polls; any healthy read resets the streak. A genuinely dead agent (or a
  // withdrawn heartbeat) still cuts within the declared threshold + one poll.
  let staleStreak = 0;

  const sweep = async (): Promise<void> => {
    if (sweeping) return;
    sweeping = true;
    try {
      const nowMs = await readUptimeMs(cfg);
      const heartbeatMs = await readHeartbeatUptimeMs(cfg);
      const age: number | "STALE" = nowMs === "STALE" || heartbeatMs === "STALE" ? "STALE" : Math.max(0, nowMs - heartbeatMs);
      if (age !== "STALE" && age <= cfg.staleThresholdMs) {
        staleStreak = 0;
        return;
      }
      staleStreak += 1;
      if (staleStreak < 2) return; // first stale determination: confirm on the next poll
      const reason = age === "STALE" ? "enforcement heartbeat stale or missing" : `heartbeat age ${age}ms > ${cfg.staleThresholdMs}ms`;
      const result = await watchdogSweep({
        executor,
        heartbeatAgeMs: async () => age,
        staleThresholdMs: cfg.staleThresholdMs,
        nowIso: () => new Date().toISOString(),
        nowMs: () => Date.now(),
        jobs,
      });
      sweepCount += 1;
      for (const cut of result.cuts) {
        await writeJson(
          path.join(receiptsDir, `${cut.jobId.replace(/[^a-zA-Z0-9_.-]+/g, "-")}.json`),
          { ...cut, verified: cut.method !== "failed", reason, generation, at: new Date().toISOString() },
        );
      }
      await appendFile(sweepsPath, `${JSON.stringify({ at: new Date().toISOString(), ...result })}\n`, "utf8");
    } catch (err) {
      // A sweep error must never kill the watchdog process — the next poll retries.
      await appendFile(sweepsPath, `${JSON.stringify({ at: new Date().toISOString(), error: String(err) })}\n`, "utf8").catch(() => undefined);
    } finally {
      sweeping = false;
    }
  };

  process.on("SIGTERM", () => {
    void writeHealth("stopping").catch(() => undefined).then(() => process.exit(0));
  });
  process.on("SIGINT", () => {
    void writeHealth("stopping").catch(() => undefined).then(() => process.exit(0));
  });

  await writeHealth();
  await loadBindings();
  await writeHealth();
  const timer = setInterval(() => {
    void loadBindings()
      .then(() => sweep())
      .then(() => writeHealth())
      .catch(() => undefined);
  }, cfg.pollMs);
  // The interval keeps the process alive; nothing else is awaited.
  timer.unref?.();
  // Explicit keep-alive: this process exists ONLY to keep watching.
  setInterval(() => {}, 60_000);
}

void main().catch((err: unknown) => {
  console.error("watchdog-child fatal:", err);
  process.exit(1);
});
