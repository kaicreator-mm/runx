/**
 * Job lifecycle execution (§11 agent duties, §15 lifecycle worker half:
 * Preparing → Running → Collecting → Completed/Failed/Interrupted).
 *
 * Single concurrency (Woodpecker agent-pool semantics, §14: one workflow per
 * agent): the runner is busy-flag guarded; extra assignments queue and run
 * strictly in order.
 *
 * Security (§16.1, P9): job code is untrusted — the agent token and cloud
 * credentials are never added to the job env, env keys that look like
 * credentials are filtered, and ProcessRuntime only inherits a safe allowlist.
 */
import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  EcfError,
  nowIso,
  parseStorageRef,
  isStaleEpoch,
  type AgentPhase,
  type ArtifactReadyEvent,
  type JobAssignment,
  type StorageBackend,
} from "@ecf/contracts";
import type { ControlPlaneClient } from "./client.ts";
import type { ContainerRuntime, RunResult, RuntimeRefInput } from "./runtime.ts";
import { LogStreamer } from "./logs.ts";
import type { NetworkAccountant } from "./accounting.ts";
import type { AgentConfig } from "./config.ts";

/** AgentLoop's view of a runner (test fakes implement this). */
export interface JobExecutor {
  readonly busy: boolean;
  readonly currentJobId: string | null;
  execute(assignment: JobAssignment): Promise<void>;
  /** Abort the running job (reaper / release directive, §17.3/§17.4). */
  abortCurrent(reason?: string): void;
}

export interface JobRunnerOptions {
  now?: () => string;
  /** Lease expiry supplier (from heartbeat responses) for timeout clamping. */
  getLeaseExpiresAt?: () => string | undefined | null;
  networkReportIntervalMs?: number;
  warn?: (msg: string) => void;
}

/** Artifact convention: everything the job writes under <scratch>/ecf-artifacts. */
const ARTIFACT_DIR = "ecf-artifacts";

/**
 * §16.1/P9 defense-in-depth: even though the spec env comes from the trusted
 * control plane, never forward credential-shaped variables into job code.
 */
const DENY_ENV_PATTERN = /(token|secret|credential|password|private[_-]?key|access[_-]?key|session[_-]?key)/i;

export function sanitizeJobEnv(env: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (DENY_ENV_PATTERN.test(k)) continue;
    out[k] = v;
  }
  return out;
}

interface QueueItem {
  assignment: JobAssignment;
  resolve: () => void;
}

export class JobRunner implements JobExecutor {
  private readonly client: ControlPlaneClient;
  private readonly runtime: ContainerRuntime;
  private readonly storage: StorageBackend;
  private readonly accountant: NetworkAccountant | null;
  private readonly config: AgentConfig;
  private readonly now: () => string;
  private readonly getLeaseExpiresAt: (() => string | undefined | null) | undefined;
  private readonly networkReportIntervalMs: number;
  private readonly warn: (msg: string) => void;

  private queue: QueueItem[] = [];
  private pumping = false;
  private jobId: string | null = null;
  private currentAbort: AbortController | null = null;

  constructor(
    client: ControlPlaneClient,
    runtime: ContainerRuntime,
    storage: StorageBackend,
    accountant: NetworkAccountant | null,
    config: AgentConfig,
    opts: JobRunnerOptions = {},
  ) {
    this.client = client;
    this.runtime = runtime;
    this.storage = storage;
    this.accountant = accountant;
    this.config = config;
    this.now = opts.now ?? nowIso;
    this.getLeaseExpiresAt = opts.getLeaseExpiresAt;
    this.networkReportIntervalMs = opts.networkReportIntervalMs ?? 10_000;
    this.warn = opts.warn ?? ((msg) => console.warn(`[ecf-agent] ${msg}`));
  }

  get busy(): boolean {
    return this.pumping;
  }

  get currentJobId(): string | null {
    return this.jobId;
  }

  /** Queue size (assignments waiting behind the running one). */
  get queuedCount(): number {
    return this.queue.length;
  }

  /**
   * Run (or queue) an assignment. The returned promise resolves when THIS
   * assignment reaches a terminal phase — never rejects: agent-side errors
   * become Failed status events (§11: never crash the loop).
   */
  execute(assignment: JobAssignment): Promise<void> {
    return new Promise<void>((resolve) => {
      this.queue.push({ assignment, resolve });
      void this.pump();
    });
  }

  /** Reaper/release kill path (§17.3, §17.4). */
  abortCurrent(reason?: string): void {
    if (this.currentAbort && !this.currentAbort.signal.aborted) {
      this.currentAbort.abort(new Error(reason ?? "aborted by agent"));
    }
  }

  private async pump(): Promise<void> {
    if (this.pumping) return;
    this.pumping = true;
    try {
      let item = this.queue.shift();
      while (item) {
        try {
          await this.executeOne(item.assignment);
        } catch (err) {
          // executeOne is already total; this is a last-resort guard so one
          // broken job can never kill the agent loop (§11).
          this.warn(`job loop error (job ${item.assignment.job_id}): ${describeErr(err)}`);
        } finally {
          item.resolve();
          item = this.queue.shift();
        }
      }
    } finally {
      this.pumping = false;
    }
  }

  private async executeOne(a: JobAssignment): Promise<void> {
    const { job_id, job_attempt, lease_id, epoch, spec, artifact_prefix } = a;
    // §17.3: refuse assignments fenced by an older epoch than ours.
    if (isStaleEpoch(epoch, this.config.epoch)) {
      this.warn(`ignoring assignment ${a.assignment_id} with stale epoch ${epoch} < ${this.config.epoch}`);
      await this.sendStatus(a, "Failed", { message: `stale epoch ${epoch}` }).catch(() => undefined);
      return;
    }
    this.jobId = job_id;
    const scratch = path.join(this.config.work_dir, "jobs", job_id);
    let logStreamer: LogStreamer | undefined;
    try {
      // ---------------- Preparing ----------------
      await this.sendStatus(a, "Preparing");
      await mkdir(scratch, { recursive: true });
      if (spec.storage?.source_ref) {
        const ref = spec.storage.source_ref;
        const parsed = parseStorageRef(ref);
        const bytes = await this.storage.getBytes(parsed.key);
        if (bytes === undefined) {
          throw new EcfError("not_found", `job source not found in storage: ${ref}`);
        }
        await writeFile(path.join(scratch, "source"), bytes);
      }
      // Runtime identity = OCI digest (§7.4); assignment.runtime wins over spec.
      const runtimeRef: RuntimeRefInput = a.runtime
        ? { image: a.runtime.image, digest: a.runtime.digest }
        : { image: spec.runtime.image, digest: spec.runtime.digest };
      const { cacheHit } = await this.runtime.materialize(runtimeRef);

      // ---------------- Running ----------------
      await this.sendStatus(a, "Running", { runtime_cache_hit: cacheHit });
      logStreamer = new LogStreamer(
        this.client,
        { job_id, job_attempt, lease_id, epoch },
        {
          maxChunkBytes: this.config.log_chunk_max_bytes,
          flushMs: this.config.log_flush_ms,
          now: this.now,
        },
      );
      const env = sanitizeJobEnv({
        ...spec.execution.env,
        ECF_JOB_ID: job_id,
        ECF_ARTIFACT_PREFIX: artifact_prefix,
        ECF_ARTIFACT_DIR: path.join(scratch, ARTIFACT_DIR),
      });
      const workdir = spec.execution.workdir ? path.join(scratch, spec.execution.workdir) : scratch;
      await mkdir(workdir, { recursive: true });
      const timeoutSeconds = this.resolveTimeout(spec.execution.timeout_seconds);
      this.currentAbort = new AbortController();
      this.accountant?.startPeriodic(
        (report) => this.client.sendNetwork(report).catch((err: unknown) => {
          this.warn(`network report send failed: ${describeErr(err)}`);
        }),
        { leaseId: lease_id, epoch, jobId: job_id },
        this.networkReportIntervalMs,
      );
      let result: RunResult;
      try {
        result = await this.runtime.run({
          command: spec.execution.command,
          env,
          workdir,
          scratchDir: scratch,
          timeoutSeconds,
          image: runtimeRef,
          jobId: job_id,
          abortSignal: this.currentAbort.signal,
          onStdout: (chunk) => logStreamer?.write("stdout", chunk),
          onStderr: (chunk) => logStreamer?.write("stderr", chunk),
        });
      } finally {
        this.accountant?.stopPeriodic();
        this.currentAbort = null;
      }

      // ---------------- Collecting ----------------
      await this.sendStatus(a, "Collecting");
      await logStreamer.flushAll();
      if (this.accountant) {
        await this.accountant.sample();
        await this.client
          .sendNetwork(this.accountant.report(lease_id, epoch, job_id))
          .catch((err: unknown) => this.warn(`final network report failed: ${describeErr(err)}`));
      }
      await this.collectArtifacts(a, scratch);

      // ---------------- Terminal ----------------
      if (result.aborted) {
        // Fenced/deadman kill → Interrupted (§15), exit code as observed.
        await this.sendStatus(a, "Interrupted", {
          exit_code: result.exitCode,
          message: "job aborted by agent (epoch fence or local reaper)",
        });
      } else if (result.timedOut) {
        await this.sendStatus(a, "Failed", { exit_code: result.exitCode, message: "timeout" });
      } else if (result.exitCode === 0) {
        await this.sendStatus(a, "Completed", { exit_code: 0 });
      } else {
        await this.sendStatus(a, "Failed", {
          exit_code: result.exitCode,
          message: `command exited with code ${result.exitCode ?? "null"}${result.signal ? ` (signal ${result.signal})` : ""}`,
        });
      }
    } catch (err) {
      // Agent-side error → Failed status, never crash the loop (§11).
      const message = describeErr(err);
      this.warn(`job ${job_id} failed in agent code: ${message}`);
      try {
        await logStreamer?.flushAll();
      } catch {
        /* best-effort */
      }
      await this.sendStatus(a, "Failed", { message }).catch(() => undefined);
    } finally {
      // §11 scratch cleanup: always remove the job scratch dir.
      await rm(scratch, { recursive: true, force: true }).catch(() => undefined);
      await this.runtime.cleanup().catch(() => undefined);
      this.jobId = null;
    }
  }

  /** min(spec timeout, remaining lease time) so a job can outlive its lease. */
  private resolveTimeout(specSeconds: number): number {
    const expiry = this.getLeaseExpiresAt?.();
    if (!expiry) return specSeconds;
    const t = Date.parse(expiry);
    if (Number.isNaN(t)) return specSeconds;
    const remaining = Math.floor((t - Date.now()) / 1000);
    if (remaining <= 0) return 1;
    return Math.max(1, Math.min(specSeconds, remaining));
  }

  private sendStatus(
    a: JobAssignment,
    phase: AgentPhase,
    extra: { exit_code?: number | null; message?: string; runtime_cache_hit?: boolean } = {},
  ): Promise<void> {
    return this.client.sendStatus({
      job_id: a.job_id,
      job_attempt: a.job_attempt,
      lease_id: a.lease_id,
      epoch: a.epoch,
      phase,
      exit_code: extra.exit_code ?? null,
      message: extra.message ?? null,
      runtime_cache_hit: extra.runtime_cache_hit ?? null,
      at: this.now(),
    });
  }

  /**
   * Upload everything under <scratch>/ecf-artifacts to
   * `<artifact_prefix>artifacts/<relpath>` and emit ArtifactReady events with
   * sha256 + size (§11 artifact upload). If spec.storage.artifact_ref is set,
   * artifacts are also copied under that ref's key prefix.
   */
  private async collectArtifacts(a: JobAssignment, scratch: string): Promise<void> {
    const dir = path.join(scratch, ARTIFACT_DIR);
    const files = await listFilesRecursive(dir);
    for (const file of files) {
      const rel = path.relative(dir, file).split(path.sep).join("/");
      const bytes = await readFile(file);
      const sha256 = createHash("sha256").update(bytes).digest("hex");
      const key = `${withTrailingSlash(a.artifact_prefix)}artifacts/${rel}`;
      await this.storage.put(key, bytes);
      const event: ArtifactReadyEvent = {
        job_id: a.job_id,
        lease_id: a.lease_id,
        epoch: a.epoch,
        artifact_id: `${a.job_id}:${rel}`,
        uri: key,
        size_bytes: bytes.byteLength,
        sha256,
        at: this.now(),
      };
      await this.client.sendArtifact(event);
      if (a.spec.storage?.artifact_ref) {
        const target = parseStorageRef(a.spec.storage.artifact_ref);
        const targetKey = target.key === "" ? rel : `${target.key.replace(/\/+$/, "")}/${rel}`;
        await this.storage.put(targetKey, bytes);
      }
    }
  }
}

function withTrailingSlash(prefix: string): string {
  return prefix === "" || prefix.endsWith("/") ? prefix : `${prefix}/`;
}

async function listFilesRecursive(dir: string): Promise<string[]> {
  const out: string[] = [];
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return out; // no artifacts dir → nothing to collect
  }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...(await listFilesRecursive(p)));
    else if (e.isFile()) out.push(p);
  }
  return out;
}

function describeErr(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
