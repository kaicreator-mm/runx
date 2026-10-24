/**
 * T08 GateWatchdogService (F-D03): the supervisor's ownership seam for the
 * INDEPENDENT gate watchdog. The watchdog logic runs in a SEPARATE OS PROCESS
 * (`node supervisor/watchdog-child.ts`) — never in-process, never an
 * "equivalently isolated context". This class owns startup/shutdown, health,
 * and the binding handoff:
 *
 *   start()    adopt-or-spawn the child (a live child from a previous agent
 *              incarnation on the same run dir is ADOPTED — never a second
 *              watchdog for the same node state);
 *   handoff()  publish the gated binding set as a generation-bumped
 *              bindings.json (atomic tmp+rename) and require the child's
 *              ack.json — an unacked handoff is a typed error, so no binding
 *              is ever silently untracked;
 *   checkHealth() the child's self-written health.json must exist, carry a
 *              live pid and be recent;
 *   release()  drop the binding after the verified teardown (best-effort ack;
 *              a watchdog that misses a release errs dark, never open);
 *   stop()     SIGTERM → bounded wait → SIGKILL.
 *
 * Because the child is a separate process, killing the agent (up to SIGKILL)
 * leaves the watchdog alive to perform its verified cut once the persisted
 * heartbeat (the GateRuntime heartbeatPath file) goes stale.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { EcfError } from "@ecf/contracts";
import type { SupervisedWatchdogBinding, SupervisedWatchdogPort } from "./execution-supervisor.ts";

/** The default child entry: watchdog-child.ts ships beside this module. */
const DEFAULT_CHILD_ENTRY = fileURLToPath(new URL("./watchdog-child.ts", import.meta.url));

export interface GateWatchdogServiceOptions {
  /** State directory: bindings.json / ack.json / health.json / receipts/. */
  runDir: string;
  /** The enforcement heartbeat file the GateRuntime persists (its executor). */
  heartbeatPath: string;
  /** Stale threshold the child enforces (<= every binding's declared budget). */
  staleThresholdMs?: number;
  /** Child sweep cadence. Default 250ms. */
  pollMs?: number;
  /** Bounded wait for the child's generation ack. Default 5000ms. */
  ackTimeoutMs?: number;
  /** Bounded wait for the child's first health record. Default 15000ms. */
  startTimeoutMs?: number;
  /** Override the child executable (tests). Default process.execPath. */
  execPath?: string;
  /** Override the child entry module (tests). Default this file's sibling. */
  entryPath?: string;
  /** Extra argv for the child (tests: fixture cut backend / clock files). */
  extraArgs?: readonly string[];
  env?: NodeJS.ProcessEnv;
  warn?: (message: string) => void;
}

interface WatchdogHealthRecord {
  pid: number;
  generation: number;
  at: string;
  state?: string;
}

interface BindingsFile {
  generation: number;
  jobs: SupervisedWatchdogBinding[];
}

export interface WatchdogCutReceipt {
  jobId: string;
  method: "deleted" | "blocked" | "failed";
  verified: boolean;
  attempts: number;
  reason: string;
  generation: number;
  at: string;
}

const HEALTH_STALE_MS = 30_000;
const STOP_GRACE_MS = 3_000;

export class GateWatchdogService implements SupervisedWatchdogPort {
  private readonly runDir: string;
  private readonly heartbeatPath: string;
  private readonly staleThresholdMs: number;
  private readonly pollMs: number;
  private readonly ackTimeoutMs: number;
  private readonly startTimeoutMs: number;
  private readonly execPath: string;
  private readonly entryPath: string;
  private readonly extraArgs: readonly string[];
  private readonly env: NodeJS.ProcessEnv | undefined;
  private readonly warn: (message: string) => void;

  private readonly bindings = new Map<string, SupervisedWatchdogBinding>();
  private generation = 0;
  private child: ChildProcess | null = null;
  private childPid: number | null = null;

  constructor(options: GateWatchdogServiceOptions) {
    this.runDir = path.resolve(options.runDir);
    this.heartbeatPath = options.heartbeatPath;
    this.staleThresholdMs = options.staleThresholdMs ?? 10_000;
    this.pollMs = options.pollMs ?? 250;
    this.ackTimeoutMs = options.ackTimeoutMs ?? 5_000;
    this.startTimeoutMs = options.startTimeoutMs ?? 15_000;
    this.execPath = options.execPath ?? process.execPath;
    this.entryPath = options.entryPath ?? DEFAULT_CHILD_ENTRY;
    this.extraArgs = options.extraArgs ?? [];
    this.env = options.env;
    this.warn = options.warn ?? ((m) => console.warn(`[ecf-agent][watchdog] ${m}`));
  }

  get pid(): number | null {
    return this.childPid;
  }

  /** The composed child entry path (exposed for diagnostics/tests). */
  get childEntryPath(): string {
    return this.entryPath;
  }

  /**
   * Startup ownership: adopt a live child for this run dir, or spawn one.
   * Spawning uses `detached: true` (its own process group on POSIX) so the
   * watchdog survives agent death up to SIGKILL, and `unref()` so the agent's
   * event loop does not wait on it.
   */
  async start(): Promise<void> {
    await mkdir(path.join(this.runDir, "receipts"), { recursive: true });
    const healthPath = path.join(this.runDir, "health.json");
    const existing = await this.readHealth();
    if (existing != null && this.pidAlive(existing.pid)) {
      // Adopt: exactly one watchdog per node state, even across agent restarts.
      this.childPid = existing.pid;
      this.child = null;
      this.warn(`adopted live watchdog child pid=${existing.pid} (generation ${existing.generation})`);
      return;
    }
    const entry = this.entryPath;
    const args = [
      entry,
      "--run-dir", this.runDir,
      "--heartbeat", this.heartbeatPath,
      "--poll-ms", String(this.pollMs),
      "--stale-threshold-ms", String(this.staleThresholdMs),
      ...this.extraArgs,
    ];
    const child = spawn(this.execPath, args, {
      detached: true,
      stdio: "ignore",
      shell: false,
      ...(this.env !== undefined ? { env: this.env } : {}),
    });
    this.child = child;
    this.childPid = child.pid ?? null;
    if (this.childPid === null) {
      throw new EcfError("internal", "GATE_WATCHDOG_SPAWN_FAILED: child process has no pid");
    }
    child.unref();
    // Startup proof: the child must publish its own health record.
    const deadline = Date.now() + this.startTimeoutMs;
    for (;;) {
      const health = await this.readHealth();
      if (health != null && health.pid === this.childPid) return;
      if (child.exitCode !== null || child.signalCode !== null) {
        throw new EcfError("internal", `GATE_WATCHDOG_SPAWN_FAILED: child exited early (code ${child.exitCode}, signal ${child.signalCode})`);
      }
      if (Date.now() > deadline) {
        await this.stop().catch(() => undefined);
        throw new EcfError("internal", `GATE_WATCHDOG_SPAWN_FAILED: no health record within ${this.startTimeoutMs}ms`);
      }
      await sleep(50);
    }
  }

  /** Publish the binding set and require the child's generation ack. */
  async handoff(binding: SupervisedWatchdogBinding): Promise<void> {
    this.bindings.set(binding.jobId, binding);
    await this.publishBindings();
    await this.awaitAck("handoff");
  }

  /** Drop a binding after the verified teardown. Best-effort ack (dark-safe). */
  async release(jobId: string): Promise<void> {
    if (!this.bindings.delete(jobId)) return;
    await this.publishBindings();
    try {
      await this.awaitAck("release");
    } catch (err) {
      this.warn(`release ack timeout for ${jobId}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /**
   * The watchdog must be alive, recent, and acked up to the current
   * generation — a gated execution is refused otherwise (fail-closed).
   */
  async checkHealth(): Promise<void> {
    const health = await this.readHealth();
    if (health == null) {
      throw new EcfError("internal", `GATE_WATCHDOG_UNHEALTHY: no health record in ${this.runDir}`);
    }
    if (!this.pidAlive(health.pid)) {
      throw new EcfError("internal", `GATE_WATCHDOG_UNHEALTHY: child pid ${health.pid} is not alive`);
    }
    const age = Date.now() - Date.parse(health.at);
    if (!Number.isFinite(age) || age > HEALTH_STALE_MS) {
      throw new EcfError("internal", `GATE_WATCHDOG_UNHEALTHY: health record is ${Number.isFinite(age) ? `${age}ms` : "unparsable"} old (stale > ${HEALTH_STALE_MS}ms)`);
    }
    if (health.state === "stopping") {
      throw new EcfError("internal", "GATE_WATCHDOG_UNHEALTHY: child reported it is stopping");
    }
    if (health.generation < this.generation) {
      throw new EcfError("internal", `GATE_WATCHDOG_UNHEALTHY: child acked generation ${health.generation} < current ${this.generation}`);
    }
  }

  /**
   * Shutdown ownership: SIGTERM the child, bounded wait, SIGKILL. Clears the
   * pid so a later start() on the same run dir spawns (or re-adopts) fresh.
   */
  async stop(): Promise<void> {
    const pid = this.childPid;
    this.child = null;
    this.childPid = null;
    if (pid == null) return;
    // Best-effort stopping marker so checkHealth never trusts a dying child.
    await this.markStopping(pid).catch(() => undefined);
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      return; // already gone
    }
    const deadline = Date.now() + STOP_GRACE_MS;
    while (Date.now() < deadline && this.pidAlive(pid)) {
      await sleep(50);
    }
    if (this.pidAlive(pid)) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        /* gone */
      }
    }
  }

  /** Latest cut receipt for a job (verified-cut evidence). */
  async receipt(jobId: string): Promise<WatchdogCutReceipt | null> {
    try {
      const text = await readFile(path.join(this.runDir, "receipts", `${safeName(jobId)}.json`), "utf8");
      return JSON.parse(text) as WatchdogCutReceipt;
    } catch {
      return null;
    }
  }

  private async readHealth(): Promise<WatchdogHealthRecord | null> {
    try {
      const text = await readFile(path.join(this.runDir, "health.json"), "utf8");
      return JSON.parse(text) as WatchdogHealthRecord;
    } catch {
      return null;
    }
  }

  private async publishBindings(): Promise<void> {
    this.generation += 1;
    const file: BindingsFile = { generation: this.generation, jobs: [...this.bindings.values()] };
    const finalPath = path.join(this.runDir, "bindings.json");
    const tmpPath = `${finalPath}.tmp`;
    await writeFile(tmpPath, JSON.stringify(file), "utf8");
    await rename(tmpPath, finalPath);
  }

  private async awaitAck(what: string): Promise<void> {
    const deadline = Date.now() + this.ackTimeoutMs;
    for (;;) {
      const health = await this.readHealth();
      if (health != null && health.generation >= this.generation && this.pidAlive(health.pid)) return;
      if (Date.now() > deadline) {
        throw new EcfError(
          "internal",
          `GATE_WATCHDOG_HANDOFF_UNACKED: watchdog child did not ack generation ${this.generation} within ${this.ackTimeoutMs}ms (${what})`,
        );
      }
      await sleep(50);
    }
  }

  private async markStopping(pid: number): Promise<void> {
    const health = await this.readHealth();
    if (health == null || health.pid !== pid) return;
    const healthPath = path.join(this.runDir, "health.json");
    await writeFile(healthPath, JSON.stringify({ ...health, state: "stopping" } satisfies WatchdogHealthRecord), "utf8");
  }

  private pidAlive(pid: number): boolean {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  }
}

function safeName(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9_.-]+/g, "-").slice(0, 120);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Best-effort removal of a stale service state dir (restart hygiene). */
export async function clearWatchdogRunDir(runDir: string): Promise<void> {
  await rm(path.join(runDir), { recursive: true, force: true });
}
