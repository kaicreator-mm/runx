/**
 * Container runtimes (§7.4, §11 runtime materialization, §13).
 *
 * Runtime identity is the immutable OCI digest — `image@sha256:...`. Pre-pulled
 * hot layers on the node image are cache only (§12.3): `materialize()` reports
 * cacheHit but always resolves by digest.
 *
 * Backends:
 * - ProcessRuntime: dev/test and fixed-pool single-trust-domain workers (§16.5).
 *   Spawns the command directly. IMPORTANT (§16.1): the child does NOT inherit
 *   the full agent environment — only a safe allowlist (PATH, HOME, ...) plus
 *   the explicit job env. The agent token / storage credentials must never
 *   reach untrusted job code.
 * - DockerRuntime / ContainerdRuntime: CLI-backed (`docker` / `nerdctl`;
 *   documented assumption: nerdctl is present on the node image). The spawn
 *   function is injectable for tests — no real containers needed.
 *
 * Platform note: dev machines are Windows, production workers are Linux. These
 * classes contain no platform-specific code beyond invoking the CLI; when the
 * CLI/runtime is missing, spawn fails with a clear EcfError.
 */
import { spawn as nodeSpawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { EcfError } from "@ecf/contracts";
import { killProcessTree } from "./supervisor/process-tree.ts";

export interface RuntimeRefInput {
  image: string;
  digest: string;
}

/**
 * T08 F-D06: container cleanup is scoped to the current execution identity.
 * A scope without a jobId touches NOTHING — unscoped label sweeps (which can
 * delete another job's containers) are forbidden.
 */
export interface CleanupScope {
  jobId?: string | null;
}

export interface RunOptions {
  command: string[];
  env: Record<string, string>;
  workdir: string;
  scratchDir: string;
  timeoutSeconds: number;
  /** Container backends: image to run; defaults to the last materialized ref. */
  image?: RuntimeRefInput;
  /** Container backends: label `ecf-job-id` for leftover cleanup (§17.2-style). */
  jobId?: string;
  /** Container backends: network mode (egress policy is enforced at the node/gateway, §10). */
  networkMode?: string;
  /** Aborts the run (reaper kill path, §17.3/§17.4). */
  abortSignal?: AbortSignal;
  onStdout(chunk: string): void;
  onStderr(chunk: string): void;
}

export interface RunResult {
  exitCode: number | null;
  timedOut: boolean;
  /** True when killed via abortSignal (epoch fence / deadman). */
  aborted?: boolean;
  signal?: string;
}

export interface ContainerRuntime {
  materialize(ref: RuntimeRefInput): Promise<{ cacheHit: boolean }>;
  run(opts: RunOptions): Promise<RunResult>;
  /** Remove leftover containers for THIS execution identity only (F-D06). */
  cleanup(scope?: CleanupScope): Promise<void>;
}

export type SpawnFn = (command: string, args: readonly string[], options: SpawnOptions) => ChildProcess;

/**
 * Env keys a job may inherit from the agent process (§16.1: job code is
 * untrusted — never hand it the agent's full environment, which carries the
 * agent token and storage credentials).
 */
const SAFE_INHERITED_ENV_KEYS = [
  "PATH",
  "HOME",
  "USERPROFILE",
  "HOMEPATH",
  "TEMP",
  "TMP",
  "TMPDIR",
  "LANG",
  "LC_ALL",
  "SHELL",
  "TERM",
  "TZ",
  "USERNAME",
  "LOGNAME",
  "SYSTEMROOT",
  "SYSTEMDRIVE",
  "COMSPEC",
  "PATHEXT",
  "PROCESSOR_ARCHITECTURE",
  "HOSTNAME",
  "OS",
] as const;

export function buildChildEnv(jobEnv: Record<string, string>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of SAFE_INHERITED_ENV_KEYS) {
    const v = process.env[key];
    if (typeof v === "string") env[key] = v;
  }
  return { ...env, ...jobEnv };
}

interface ChildRunPolicy {
  timeoutSeconds: number;
  killGraceMs: number;
  abortSignal?: AbortSignal;
  onStdout(chunk: string): void;
  onStderr(chunk: string): void;
}

/** Shared spawn + stream capture + timeout/abort kill (SIGTERM → SIGKILL). */
function runChild(
  spawnFn: SpawnFn,
  command: string,
  args: readonly string[],
  spawnOpts: SpawnOptions,
  policy: ChildRunPolicy,
): Promise<RunResult> {
  return new Promise<RunResult>((resolve, reject) => {
    let child: ChildProcess;
    try {
      // T08 F-D04: detached (its own process group on POSIX) so the whole
      // descendant tree can be signalled on timeout/abort.
      child = spawnFn(command, args, {
        shell: false,
        stdio: ["ignore", "pipe", "pipe"],
        detached: process.platform !== "win32",
        ...spawnOpts,
      });
    } catch (err) {
      reject(new EcfError("internal", `failed to spawn ${command}: ${err instanceof Error ? err.message : String(err)}`));
      return;
    }
    let timedOut = false;
    let aborted = false;
    let killed = false;
    let settled = false;
    let graceTimer: ReturnType<typeof setTimeout> | undefined;

    const kill = (reason: "timeout" | "abort"): void => {
      if (killed) return;
      killed = true;
      if (reason === "timeout") timedOut = true;
      else aborted = true;
      // Whole-tree signal first (descendants included), direct child as fallback.
      killProcessTree(child.pid, "SIGTERM", () => {
        try {
          child.kill("SIGTERM");
        } catch {
          /* already gone */
        }
      });
      // SIGKILL after grace if the process ignores SIGTERM.
      graceTimer = setTimeout(() => {
        killProcessTree(child.pid, "SIGKILL", () => {
          try {
            child.kill("SIGKILL");
          } catch {
            /* already gone */
          }
        });
      }, policy.killGraceMs);
    };

    const timeoutTimer = setTimeout(
      () => kill("timeout"),
      Math.max(1, Math.round(policy.timeoutSeconds * 1000)),
    );
    const onAbort = (): void => kill("abort");
    if (policy.abortSignal) {
      if (policy.abortSignal.aborted) onAbort();
      else policy.abortSignal.addEventListener("abort", onAbort, { once: true });
    }

    const cleanupTimers = (): void => {
      clearTimeout(timeoutTimer);
      if (graceTimer !== undefined) clearTimeout(graceTimer);
      policy.abortSignal?.removeEventListener("abort", onAbort);
    };

    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (d: unknown) => policy.onStdout(String(d)));
    child.stderr?.on("data", (d: unknown) => policy.onStderr(String(d)));
    child.on("error", (err: Error) => {
      if (settled) return;
      settled = true;
      cleanupTimers();
      reject(new EcfError("internal", `${command} failed to run: ${err.message}`));
    });
    child.on("close", (code: number | null, signal: NodeJS.Signals | null) => {
      if (settled) return;
      settled = true;
      cleanupTimers();
      resolve({
        exitCode: code,
        timedOut,
        aborted,
        signal: signal ?? (killed ? "SIGTERM" : undefined),
      });
    });
  });
}

// ---------------------------------------------------------------------------
// ProcessRuntime — direct spawn (dev/test/fixed pool, §16.5 single trust domain)
// ---------------------------------------------------------------------------

export interface ProcessRuntimeOptions {
  spawnFn?: SpawnFn;
  /** SIGTERM → SIGKILL grace. Default 5000ms. */
  killGraceMs?: number;
}

export class ProcessRuntime implements ContainerRuntime {
  private readonly spawnFn: SpawnFn;
  private readonly killGraceMs: number;

  constructor(opts: ProcessRuntimeOptions = {}) {
    this.spawnFn = opts.spawnFn ?? (nodeSpawn as SpawnFn);
    this.killGraceMs = opts.killGraceMs ?? 5000;
  }

  /** No materialization for direct process execution (runtime = node OS). */
  async materialize(_ref: RuntimeRefInput): Promise<{ cacheHit: boolean }> {
    return { cacheHit: false };
  }

  run(opts: RunOptions): Promise<RunResult> {
    const [cmd, ...args] = opts.command;
    if (cmd === undefined) {
      return Promise.reject(new EcfError("validation", "empty command"));
    }
    return runChild(
      this.spawnFn,
      cmd,
      args,
      { cwd: opts.workdir, env: buildChildEnv(opts.env) },
      {
        timeoutSeconds: opts.timeoutSeconds,
        killGraceMs: this.killGraceMs,
        abortSignal: opts.abortSignal,
        onStdout: opts.onStdout,
        onStderr: opts.onStderr,
      },
    );
  }

  async cleanup(): Promise<void> {
    /* nothing to clean — scratch removal is owned by the JobRunner */
  }
}

// ---------------------------------------------------------------------------
// CLI-backed runtimes (docker / nerdctl)
// ---------------------------------------------------------------------------

export interface CliRuntimeOptions {
  /** Injectable spawn for tests. */
  spawnFn?: SpawnFn;
  /** CLI binary override (default per subclass). */
  cli?: string;
  /** Default `--network` mode for `run`. Default "bridge". */
  networkMode?: string;
  killGraceMs?: number;
}

export class CliContainerRuntime implements ContainerRuntime {
  protected readonly cli: string;
  protected readonly defaultNetworkMode: string;
  private readonly spawnFn: SpawnFn;
  private readonly killGraceMs: number;
  private lastRef: RuntimeRefInput | null = null;

  constructor(cli: string, opts: CliRuntimeOptions = {}) {
    this.cli = opts.cli ?? cli;
    this.defaultNetworkMode = opts.networkMode ?? "bridge";
    this.spawnFn = opts.spawnFn ?? (nodeSpawn as SpawnFn);
    this.killGraceMs = opts.killGraceMs ?? 5000;
  }

  /** Buffered one-shot CLI call (inspect/pull/ps/rm). */
  protected exec(args: readonly string[]): Promise<{ code: number | null; stdout: string; stderr: string }> {
    return new Promise((resolve, reject) => {
      let child: ChildProcess;
      try {
        child = this.spawnFn(this.cli, args, { shell: false });
      } catch (err) {
        reject(
          new EcfError(
            "internal",
            `${this.cli} not available on this node: ${err instanceof Error ? err.message : String(err)}`,
          ),
        );
        return;
      }
      let out = "";
      let errText = "";
      child.stdout?.setEncoding("utf8");
      child.stderr?.setEncoding("utf8");
      child.stdout?.on("data", (d: unknown) => {
        out += String(d);
      });
      child.stderr?.on("data", (d: unknown) => {
        errText += String(d);
      });
      child.on("error", (err: Error) => {
        reject(new EcfError("internal", `${this.cli} ${args[0] ?? ""} failed: ${err.message}`));
      });
      child.on("close", (code: number | null) => resolve({ code, stdout: out, stderr: errText }));
    });
  }

  /**
   * §12.3: hot layers are cache; identity is always the digest. Cache hit =
   * `image inspect image@digest` succeeds; otherwise pull by digest.
   */
  async materialize(ref: RuntimeRefInput): Promise<{ cacheHit: boolean }> {
    this.lastRef = ref;
    const imageRef = `${ref.image}@${ref.digest}`;
    const inspect = await this.exec(["image", "inspect", imageRef]);
    if (inspect.code === 0) return { cacheHit: true };
    const pull = await this.exec(["pull", imageRef]);
    if (pull.code !== 0) {
      throw new EcfError(
        "internal",
        `${this.cli} pull ${imageRef} failed (exit ${pull.code}): ${pull.stderr.trim().slice(0, 500)}`,
      );
    }
    return { cacheHit: false };
  }

  run(opts: RunOptions): Promise<RunResult> {
    const ref = opts.image ?? this.lastRef;
    if (!ref) {
      return Promise.reject(
        new EcfError("validation", `no runtime image: materialize() must be called before ${this.cli} run()`),
      );
    }
    const args: string[] = ["run", "--rm"];
    const mode = opts.networkMode ?? this.defaultNetworkMode;
    if (mode !== "") args.push("--network", mode);
    if (opts.jobId) args.push("--label", `ecf-job-id=${opts.jobId}`);
    args.push("-v", `${opts.scratchDir}:/scratch`);
    args.push("-w", opts.workdir);
    for (const [k, v] of Object.entries(opts.env)) args.push("-e", `${k}=${v}`);
    args.push(`${ref.image}@${ref.digest}`, ...opts.command);
    // NOTE: killing the CLI on timeout/abort stops log streaming; the
    // container itself is reaped best-effort via cleanup() (label filter).
    return runChild(this.spawnFn, this.cli, args, {}, {
      timeoutSeconds: opts.timeoutSeconds,
      killGraceMs: this.killGraceMs,
      abortSignal: opts.abortSignal,
      onStdout: opts.onStdout,
      onStderr: opts.onStderr,
    });
  }

  /**
   * T08 F-D06: remove leftover containers for the EXACT execution identity
   * (`label=ecf-job-id=<jobId>`). A call without an identity performs NO
   * daemon calls at all — an unscoped label sweep could delete another job's
   * containers and is forbidden.
   */
  async cleanup(scope?: CleanupScope): Promise<void> {
    const jobId = scope?.jobId;
    if (jobId == null || jobId === "") return;
    try {
      const ps = await this.exec(["ps", "-q", "--filter", `label=ecf-job-id=${jobId}`]);
      const ids = ps.stdout
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter((s) => s !== "");
      for (const id of ids) {
        await this.exec(["rm", "-f", id]).catch(() => undefined);
      }
    } catch {
      /* best-effort: CLI missing or daemon down — degrade gracefully */
    }
  }
}

export class DockerRuntime extends CliContainerRuntime {
  constructor(opts: CliRuntimeOptions = {}) {
    super("docker", opts);
  }
}

/** Documented assumption: `nerdctl` ships on the production node image (§12). */
export class ContainerdRuntime extends CliContainerRuntime {
  constructor(opts: CliRuntimeOptions = {}) {
    super("nerdctl", opts);
  }
}
