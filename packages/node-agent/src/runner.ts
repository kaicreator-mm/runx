/**
 * Job lifecycle execution (§11 agent duties, §15 lifecycle worker half:
 * Preparing → Running → Collecting → Completed/Failed/Interrupted).
 *
 * T08 (F-D01): BOTH job lanes (legacy prebuilt and NET001 revision-backed)
 * run through the ONE shared ExecutionSupervisor — the supervisor owns the
 * covered lifecycle phases (prepare → watchdog handoff → monitored launch →
 * abort-drain → verified teardown → collection → terminal reporting); the
 * lanes are thin adapters supplying the lane-specific seams.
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
import { lstat, mkdir, readdir, rm, writeFile } from "node:fs/promises";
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
import type { ArtifactBounds } from "@ecf/storage";
import { BoundedArtifactUploader } from "@ecf/storage";
import type { ControlPlaneClient } from "./client.ts";
import type { ContainerRuntime, RunResult, RuntimeRefInput } from "./runtime.ts";
import { ProcessRuntime } from "./runtime.ts";
import { LogStreamer } from "./logs.ts";
import type { NetworkAccountant } from "./accounting.ts";
import type { AgentConfig } from "./config.ts";
import type { GatePreparation, JobGateBoundary } from "./gate.ts";
import type {
  OciGatedLaneRuntime,
  OciGatedPrepared,
  RevisionBackedJobLane,
  RevisionBackedJobResolution,
} from "./oci-gated-runtime.ts";
import { ExecutionSupervisor, SupervisedExecutionFailure } from "./supervisor/index.ts";
import type {
  SupervisedMonitorOutcome,
  SupervisedTeardownResult,
} from "./supervisor/index.ts";

/** AgentLoop's view of a runner (test fakes implement this). */
export interface JobExecutor {
  readonly busy: boolean;
  readonly currentJobId: string | null;
  execute(assignment: JobAssignment): Promise<void>;
  /** Abort the running job (reaper / release directive, §17.3/§17.4). */
  abortCurrent(reason?: string): void;
  /** Release fence: finish asynchronous kill + verified teardown before exit.
   * Optional only for older structural test adapters; an active adapter that
   * cannot provide it MUST NOT be treated as safely stopped. */
  abortAndDrain?(reason?: string): Promise<void>;
}

export interface JobRunnerOptions {
  now?: () => string;
  /** Lease expiry supplier (from heartbeat responses) for timeout clamping. */
  getLeaseExpiresAt?: () => string | undefined | null;
  networkReportIntervalMs?: number;
  warn?: (msg: string) => void;
  /**
   * N002 F1: the network enforcement boundary. When configured, executeOne
   * CANNOT reach Running until the gate for this job is installed,
   * exact-readback-verified and admitted (fail-closed; refusal fails the
   * assignment before any process/scratch side effect beyond Preparing), the
   * job process is launched INSIDE the job netns (process backend), and the
   * gate is torn down (verified) on completion/failure/abort. Omitting it
   * preserves the ungated behavior — the real entrypoint (main.ts) always
   * configures it.
   */
  gate?: JobGateBoundary;
  /** Gate monitor cadence (byte counters + budget actions). Default 2000ms. */
  gateMonitorIntervalMs?: number;
  /**
   * NET001 A1: the revision-backed Job discriminator port. null/undefined ⇒
   * no revision-backed Job is ever recognized (legacy path byte-identical).
   * No production composition wires a resolver at this base — WIR001 (W2-R2
   * §B) owns capability-selected routing; guessing from wire shape is
   * forbidden by the pack.
   */
  revisionLane?: RevisionBackedJobLane | null;
  /**
   * NET001 A1: the gated OCI runtime the revision-backed lane executes
   * through. null ⇒ every resolved revision-backed Job is refused typed
   * BEFORE Running (fail-closed, K7) — there is no fallback path.
   */
  ociGated?: OciGatedLaneRuntime | null;
  /**
   * T08 F-D01: the shared execution lifecycle authority. Omitted ⇒ an
   * internal supervisor with this runner's cadence is composed; production
   * wiring (main.ts) composes ONE supervisor (with the independent watchdog)
   * across both lanes.
   */
  supervisor?: ExecutionSupervisor;
  /**
   * T08 F-D05: explicit artifact collection bounds. Undefined ⇒ unbounded
   * (legacy dev behavior); production wiring always sets explicit bounds.
   */
  artifactBounds?: ArtifactBounds;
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

/**
 * NET001 R1-AC5 pure admission step. It runs before the revision-backed lane
 * performs ANY filesystem call, so lexical escapes cannot create, delete, or
 * probe attacker-selected host paths. Backslashes are normalized to `/` first
 * so mixed-separator traversal has the same meaning on every host.
 */
export function normalizeRevisionBackedWorkdir(input: string | null | undefined): string | null {
  if (input === null || input === undefined || input === "") return null;
  const slash = input.replace(/\\/g, "/").replace(/\/+$/, "");
  if (slash === "") return null;
  if (slash.startsWith("/") || /^[A-Za-z]:/.test(slash)) {
    throw new EcfError("validation", `REFUSED_GATED_OCI_WORKDIR_ESCAPE: workdir must be relative to /workspace: ${input}`);
  }
  const raw = slash.split("/");
  if (raw.some((seg) => seg === "" || seg === "..")) {
    throw new EcfError("validation", `REFUSED_GATED_OCI_WORKDIR_ESCAPE: workdir traverses outside /workspace: ${input}`);
  }
  const normalized = path.posix.normalize(slash);
  if (normalized === ".") return null;
  if (normalized.startsWith("../") || normalized === ".." || normalized.startsWith("/")) {
    throw new EcfError("validation", `REFUSED_GATED_OCI_WORKDIR_ESCAPE: workdir traverses outside /workspace: ${input}`);
  }
  return normalized;
}

interface QueueItem {
  assignment: JobAssignment;
  resolve: () => void;
}

/**
 * E001-C03 admission ledger entry: one per assignment_id admitted in this
 * agent incarnation. Records the immutable identity fingerprint plus the fence
 * tuple (for sanitized conflict classification). Retained for the lifetime of
 * the JobRunner instance — the control plane may legitimately redeliver an
 * assignment until it observes the terminal status, and same-incarnation
 * post-terminal redelivery must stay suppressed (E001-C12 forbids evicting an
 * identity while it can still be redelivered).
 */
interface AdmissionRecord {
  fingerprint: string;
  tuple: { job_id: string; job_attempt: number; lease_id: string; epoch: number };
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
  private readonly gate: JobGateBoundary | null;
  private readonly gateMonitorIntervalMs: number;
  private readonly revisionLane: RevisionBackedJobLane | null;
  private readonly ociGated: OciGatedLaneRuntime | null;
  private readonly supervisor: ExecutionSupervisor;
  private readonly artifactBounds: ArtifactBounds | undefined;

  private queue: QueueItem[] = [];
  private pumping = false;
  /** A release is terminal for this agent incarnation: never run queued work. */
  private releaseRequested = false;
  private readonly pumpDrained: Array<() => void> = [];
  /** Latches an unverified teardown instead of reporting safe release. */
  private teardownUnverified = false;
  private jobId: string | null = null;
  private currentAbort: AbortController | null = null;
  /** E001-C03: same-incarnation delivery admission ledger keyed by assignment_id. */
  private readonly admitted = new Map<string, AdmissionRecord>();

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
    this.gate = opts.gate ?? null;
    this.gateMonitorIntervalMs = opts.gateMonitorIntervalMs ?? 2_000;
    this.revisionLane = opts.revisionLane ?? null;
    this.ociGated = opts.ociGated ?? null;
    this.artifactBounds = opts.artifactBounds;
    this.warn = opts.warn ?? ((msg) => console.warn(`[ecf-agent] ${msg}`));
    this.supervisor = opts.supervisor ?? new ExecutionSupervisor({
      warn: (msg) => this.warn(msg),
      monitorIntervalMs: this.gateMonitorIntervalMs,
    });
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

  /** The composed execution supervisor (composition diagnostics/tests). */
  get executionSupervisor(): ExecutionSupervisor {
    return this.supervisor;
  }

  /**
   * Run (or queue) an assignment. The returned promise resolves when THIS
   * assignment reaches a terminal phase — never rejects: agent-side errors
   * become Failed status events (§11: never crash the loop).
   *
   * Delivery admission (E001, R002/#25): the gate below runs synchronously
   * BEFORE any queue push so every dispatch caller shares one boundary.
   * - consistent duplicate of an already-admitted assignment_id → pure
   *   admission no-op (no second queue item, run, or terminal/result);
   * - same assignment_id with a conflicting fence tuple or changed immutable
   *   payload → fail closed with sanitized evidence and zero new status;
   * - a new assignment_id (authorized successor attempt) is admitted normally
   *   and still passes through the existing stale-epoch/attempt fences.
   * Per-incarnation memory only: no cross-restart or exactly-once guarantee.
   */
  execute(assignment: JobAssignment): Promise<void> {
    return new Promise<void>((resolve) => {
      if (this.releaseRequested) {
        this.warn(`assignment ${assignment.assignment_id} refused: agent release already requested`);
        resolve();
        return;
      }
      const admitted = this.admitted.get(assignment.assignment_id);
      if (admitted !== undefined) {
        if (admitted.fingerprint === assignmentFingerprint(assignment)) {
          this.warn(
            `duplicate delivery suppressed: assignment ${assignment.assignment_id} (job ${assignment.job_id}) already admitted in this agent incarnation`,
          );
        } else {
          this.warn(integrityConflictMessage(assignment, admitted));
        }
        resolve();
        return;
      }
      this.admitted.set(assignment.assignment_id, {
        fingerprint: assignmentFingerprint(assignment),
        tuple: {
          job_id: assignment.job_id,
          job_attempt: assignment.job_attempt,
          lease_id: assignment.lease_id,
          epoch: assignment.epoch,
        },
      });
      this.queue.push({ assignment, resolve });
      void this.pump();
    });
  }

  /**
   * CJ1 cancel safety: unlike abortCurrent() (a synchronous *request*),
   * this returns only once the current executeOne has awaited its full OCI
   * holder/workload + gate teardown and scratch cleanup.
   *
   * Pending, unstarted assignments are discarded; release may not start a
   * queued Job while waiting for the previous one to die.
   */
  async abortAndDrain(reason = "control-plane release"): Promise<void> {
    this.releaseRequested = true;
    for (const item of this.queue.splice(0)) item.resolve();
    const drained = this.pumping
      ? new Promise<void>((resolve) => this.pumpDrained.push(resolve))
      : Promise.resolve();
    this.abortCurrent(reason);
    await drained;
    if (this.teardownUnverified) {
      throw new EcfError("internal", "REFUSED_AGENT_RELEASE_UNVERIFIED_TEARDOWN");
    }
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
      for (const done of this.pumpDrained.splice(0)) done();
    }
  }

  private async executeOne(a: JobAssignment): Promise<void> {
    const { job_id, epoch } = a;
    // §17.3: refuse assignments fenced by an older epoch than ours.
    if (isStaleEpoch(epoch, this.config.epoch)) {
      this.warn(`ignoring assignment ${a.assignment_id} with stale epoch ${epoch} < ${this.config.epoch}`);
      await this.sendStatus(a, "Failed", { message: `stale epoch ${epoch}` }).catch(() => undefined);
      return;
    }
    this.jobId = job_id;
    const scratch = path.join(this.config.work_dir, "jobs", job_id);
    let logStreamer: LogStreamer | undefined;
    /** NET001 A1 lane resolution (null ⇒ legacy path, byte-identical). */
    const revisionJob = this.revisionLane?.resolve(a) ?? null;
    try {
      if (revisionJob !== null) {
        logStreamer = await this.runRevisionBacked(a, revisionJob, scratch);
      } else {
        logStreamer = await this.runLegacy(a, scratch);
      }
    } catch (err) {
      // Agent-side error → Failed status, never crash the loop (§11).
      const message = describeErr(err);
      this.warn(`job ${job_id} failed in agent code: ${message}`);
      if (err instanceof SupervisedExecutionFailure && err.teardownResult != null && !err.teardownResult.verified) {
        this.teardownUnverified = true;
      }
      try {
        await logStreamer?.flushAll();
      } catch {
        /* best-effort */
      }
      await this.sendStatus(a, "Failed", { message }).catch(() => undefined);
    } finally {
      // §11 scratch cleanup: always remove the job scratch dir.
      await rm(scratch, { recursive: true, force: true }).catch(() => undefined);
      // The legacy runtime's leftover sweep is scoped to THIS job's exact
      // identity (T08 F-D06) — the A1 lane never invoked it (N14) and its
      // containers are exact-id owned by the adapter teardown.
      if (revisionJob === null) await this.runtime.cleanup({ jobId: job_id }).catch(() => undefined);
      this.jobId = null;
    }
  }

  /**
   * Legacy prebuilt-Job lane adapter: every lifecycle decision runs inside
   * the shared ExecutionSupervisor; this adapter only supplies the seam
   * implementations (gate boundary, ProcessRuntime launch, gate teardown,
   * status reporting).
   */
  private async runLegacy(a: JobAssignment, scratch: string): Promise<LogStreamer | undefined> {
    const { job_id, job_attempt, lease_id, epoch, spec } = a;
    let logStreamer: LogStreamer | undefined;

    await this.supervisor.run<{ gate: GatePreparation | null }, RunResult>({
      name: `job:${job_id}`,
      prepare: async () => {
        // ---------------- Preparing ----------------
        await this.sendStatus(a, "Preparing");

        // ------------- GATE BOUNDARY (N002 F1, admission 5926450800) ------
        // Installed + EXACT-readback-verified + ADMITTED — or the assignment
        // fails BEFORE any process/scratch side effect beyond Preparing
        // itself. The prepare() refusal paths leave the node verified-dark.
        let gate: GatePreparation | null = null;
        if (this.gate !== null) {
          const prep = await this.gate.prepare({ assignment: a });
          if (!prep.admitted) {
            throw new EcfError("validation", `network gate refused (${prep.reason}): ${prep.detail}`);
          }
          // Container backends cannot join the per-job netns in this pack:
          // refusing to spawn OUTSIDE the gate is the only fail-closed option.
          if (!(this.runtime instanceof ProcessRuntime)) {
            throw new EcfError(
              "validation",
              "network gate requires the process backend (container netns join is not proven in this pack); refusing to launch outside the gate",
            );
          }
          gate = prep;
        }

        if (this.releaseRequested) {
          throw new EcfError("validation", "REFUSED_AGENT_RELEASE_BEFORE_LAUNCH");
        }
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
        // Network accountant periodic reporting (stopped via onSettled).
        this.accountant?.startPeriodic(
          (report) => this.client.sendNetwork(report).catch((err: unknown) => {
            this.warn(`network report send failed: ${describeErr(err)}`);
          }),
          { leaseId: lease_id, epoch, jobId: job_id },
          this.networkReportIntervalMs,
        );
        return { gate };
      },
      monitor: (p) => {
        const gate = p.gate;
        if (gate === null || !gate.admitted) return null;
        return {
          tick: async (): Promise<SupervisedMonitorOutcome> => {
            const out = await gate.monitorTick();
            if (out.kind === "ok") return { kind: "ok" };
            if (out.kind === "budget") return { kind: "budget", action: out.action, actionId: out.actionId, externalBytes: out.externalBytes };
            if (out.kind === "terminate") return { kind: "terminate", actionId: out.actionId, externalBytes: out.externalBytes };
            return { kind: "failed-closed", detail: out.detail };
          },
        };
      },
      watchdogBinding: (p) => {
        const gate = p.gate;
        if (gate === null || !gate.admitted) return null;
        return { jobId: job_id, netnsName: gate.binding.netnsName, vethHost: gate.binding.vethHost };
      },
      launch: async (p, { signal }) => {
        const gate = p.gate;
        const env = sanitizeJobEnv({
          ...spec.execution.env,
          ECF_JOB_ID: job_id,
          ECF_ARTIFACT_PREFIX: a.artifact_prefix,
          ECF_ARTIFACT_DIR: path.join(scratch, ARTIFACT_DIR),
        });
        const workdir = spec.execution.workdir ? path.join(scratch, spec.execution.workdir) : scratch;
        await mkdir(workdir, { recursive: true });
        const timeoutSeconds = this.resolveTimeout(spec.execution.timeout_seconds);
        // The admitted gate CONFINES the launch: the process backend runs the
        // command inside the job netns (ip netns exec) — there is no path that
        // spawns outside the gate once the boundary is configured.
        const command =
          gate !== null && gate.admitted ? [...gate.processPrefix, ...spec.execution.command] : spec.execution.command;
        if (this.releaseRequested) {
          throw new EcfError("validation", "REFUSED_AGENT_RELEASE_BEFORE_LEGACY_LAUNCH");
        }
        return await this.runtime.run({
          command,
          env,
          workdir,
          scratchDir: scratch,
          timeoutSeconds,
          image: a.runtime
            ? { image: a.runtime.image, digest: a.runtime.digest }
            : { image: spec.runtime.image, digest: spec.runtime.digest },
          jobId: job_id,
          abortSignal: signal,
          onStdout: (chunk) => logStreamer?.write("stdout", chunk),
          onStderr: (chunk) => logStreamer?.write("stderr", chunk),
        });
      },
      teardown: async (p, phase): Promise<SupervisedTeardownResult> => {
        const gate = p.gate;
        if (gate === null || !gate.admitted) {
          return { verified: true, describe: () => "ungated (no gate to tear down)" };
        }
        const td = await gate.teardown(phase === "terminal" ? "job finished" : "runner finally (abort/error path)");
        return { verified: td.verified, describe: () => `method=${td.method}` };
      },
      collect: async () => {
        // ---------------- Collecting ----------------
        await this.sendStatus(a, "Collecting");
        await logStreamer?.flushAll();
        if (this.accountant) {
          await this.accountant.sample();
          await this.client
            .sendNetwork(this.accountant.report(lease_id, epoch, job_id))
            .catch((err: unknown) => this.warn(`final network report failed: ${describeErr(err)}`));
        }
        await this.collectArtifacts(a, scratch);
      },
      terminal: async (_p, runResult) => {
        // ---------------- Terminal ----------------
        await this.sendTerminalStatus(a, runResult);
        return runResult;
      },
    }, {
      onAbortController: (controller) => {
        this.currentAbort = controller;
      },
      onSettled: () => {
        this.currentAbort = null;
        this.accountant?.stopPeriodic();
      },
    });
    return logStreamer;
  }

  /**
   * NET001 A1 revision-backed Job lane (W1-R2 §NET001): the SAME supervisor
   * lifecycle with the gated OCI adapter as the process core. Statuses/logs/
   * artifacts/budget monitor/timeout/abort authority stays in this runner and
   * the supervisor; the adapter owns image identity, holder/gate/workload
   * exact-id lifecycle and launch. Never touches this.runtime or this.gate.
   */
  private async runRevisionBacked(
    a: JobAssignment,
    resolution: RevisionBackedJobResolution,
    scratch: string,
  ): Promise<LogStreamer | undefined> {
    const { job_id, job_attempt, lease_id, epoch, spec } = a;
    let logStreamer: LogStreamer | undefined;
    const oci = this.ociGated;
    // Set once the prepare hook's capability gate has passed; every later
    // hook only runs for executions that cleared prepare.
    let capabilityGatePassed = false;

    await this.supervisor.run<OciGatedPrepared, RunResult>({
      name: `job:${job_id}`,
      prepare: async () => {
        await this.sendStatus(a, "Preparing");
        // 1. capability FIRST: absent/incompatible adapter ⇒ typed refusal
        //    BEFORE Running — zero adapter launches, zero legacy runtime/gate
        //    calls, zero fallback (K7/N13/N14).
        const support = oci?.supports(resolution);
        if (support != null && !support.supported) {
          throw new EcfError("validation", `REFUSED_GATED_OCI_CAPABILITY_UNSUPPORTED: ${support.reason}`);
        }
        if (oci === null) {
          throw new EcfError(
            "validation",
            "REFUSED_GATED_OCI_CAPABILITY_ABSENT: no gated OCI runtime configured on this agent " +
              "(ECF_GATED_OCI_HOLDER_IMAGE unset) — refusing a revision-backed Job before Running; " +
              "never falling back to an ungated or ProcessRuntime path (NET001-K7)",
          );
        }
        capabilityGatePassed = true;
        // R1-AC5: PURE lexical validation/normalization happens before the
        // first filesystem call in this lane; only after that do read-only
        // symlink ancestor checks run.
        const relWorkdir = normalizeRevisionBackedWorkdir(spec.execution.workdir ?? null);
        await assertRevisionBackedWorkdirConfined(scratch, relWorkdir);

        // 2. scratch + storage source fetch (same helpers as the legacy path).
        if (this.releaseRequested) {
          throw new EcfError("validation", "REFUSED_AGENT_RELEASE_BEFORE_LAUNCH");
        }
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

        // 3. prepare — materialize (digest-pinned) → holder → complete N001
        //    gate on the holder target → owner match, ALL before any workload
        //    process (K1/K6). A refusal throws typed; the adapter has cleaned
        //    up what it created.
        const prepared = await oci.prepare({
          identity: { jobId: job_id, leaseId: lease_id, epoch },
          owner: { kind: "job", jobId: job_id, leaseId: lease_id, epoch },
          spec: a.network,
          intent: a.gate ?? null,
          resolution,
          workspace: scratch,
        });

        // 4. Running — same status/log/accountant/monitor ownership as legacy.
        await this.sendStatus(a, "Running", { runtime_cache_hit: prepared.cacheHit });
        logStreamer = new LogStreamer(
          this.client,
          { job_id, job_attempt, lease_id, epoch },
          {
            maxChunkBytes: this.config.log_chunk_max_bytes,
            flushMs: this.config.log_flush_ms,
            now: this.now,
          },
        );
        // Network accountant periodic reporting (stopped via onSettled).
        this.accountant?.startPeriodic(
          (report) => this.client.sendNetwork(report).catch((err: unknown) => {
            this.warn(`network report send failed: ${describeErr(err)}`);
          }),
          { leaseId: lease_id, epoch, jobId: job_id },
          this.networkReportIntervalMs,
        );
        return prepared;
      },
      monitor: (p) => ({
        tick: async (): Promise<SupervisedMonitorOutcome> => {
          const out = await p.gate.monitorTick();
          if (out.kind === "ok") return { kind: "ok" };
          if (out.kind === "budget") return { kind: "budget", action: out.action, actionId: out.actionId, externalBytes: out.externalBytes };
          if (out.kind === "terminate") return { kind: "terminate", actionId: out.actionId, externalBytes: out.externalBytes };
          return { kind: "failed-closed", detail: out.detail };
        },
      }),
      watchdogBinding: (p) => ({
        jobId: job_id,
        netnsName: p.gate.binding.netnsName,
        vethHost: p.gate.binding.vethHost,
        netnsPid: p.target.namespacePid,
      }),
      launch: async (prepared, { signal }) => {
        if (!capabilityGatePassed || oci === null) {
          throw new EcfError("internal", "unreachable: the capability gate passed in prepare");
        }
        // The artifact dir is the CONTAINER path on this lane (the /workspace
        // bind); collection reads the same tree from the host scratch.
        const env = sanitizeJobEnv({
          ...spec.execution.env,
          ECF_JOB_ID: job_id,
          ECF_ARTIFACT_PREFIX: a.artifact_prefix,
          ECF_ARTIFACT_DIR: `/workspace/${ARTIFACT_DIR}`,
        });
        // relWorkdir is already normalized and symlink-ancestor checked
        // before the first scratch mutation; the host twin may be created now.
        const relWorkdir = normalizeRevisionBackedWorkdir(spec.execution.workdir ?? null);
        await mkdir(relWorkdir ? path.join(scratch, ...relWorkdir.split("/")) : scratch, { recursive: true });
        // Workload process creation happens ONLY through the adapter (K1
        // preceded it in prepare).
        if (this.releaseRequested) {
          throw new EcfError("validation", "REFUSED_AGENT_RELEASE_BEFORE_OCI_LAUNCH");
        }
        return await oci.launch(prepared, {
          command: spec.execution.command,
          env,
          workdir: relWorkdir,
          timeoutSeconds: this.resolveTimeout(spec.execution.timeout_seconds),
          abortSignal: signal,
          onStdout: (chunk) => logStreamer?.write("stdout", chunk),
          onStderr: (chunk) => logStreamer?.write("stderr", chunk),
        });
      },
      teardown: async (prepared, phase): Promise<SupervisedTeardownResult> => {
        if (!capabilityGatePassed || oci === null) {
          throw new EcfError("internal", "unreachable: the capability gate passed in prepare");
        }
        const td = await oci.teardown(prepared, phase === "terminal" ? "job finished" : "runner finally (abort/error path)");
        return {
          verified: td.verified,
          describe: () =>
            `workloadAbsent=${td.workloadAbsent}, gate=${td.gate.method}/verified=${td.gate.verified}, holderAbsent=${td.holderAbsent}`,
        };
      },
      collect: async () => {
        // 6. Collecting — artifacts from the host scratch (the /workspace bind).
        await this.sendStatus(a, "Collecting");
        await logStreamer?.flushAll();
        if (this.accountant) {
          await this.accountant.sample();
          await this.client
            .sendNetwork(this.accountant.report(lease_id, epoch, job_id))
            .catch((err: unknown) => this.warn(`final network report failed: ${describeErr(err)}`));
        }
        await this.collectArtifacts(a, scratch);
      },
      terminal: async (_p, runResult) => {
        // 7. terminal mapping identical to the legacy path.
        await this.sendTerminalStatus(a, runResult);
        return runResult;
      },
    }, {
      onAbortController: (controller) => {
        this.currentAbort = controller;
      },
      onSettled: () => {
        this.currentAbort = null;
        this.accountant?.stopPeriodic();
      },
    });
    return logStreamer;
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

  /** Shared terminal mapping (§15) — identical for both job lanes. */
  private async sendTerminalStatus(a: JobAssignment, result: RunResult): Promise<void> {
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
  }

  /**
   * Upload everything under <scratch>/ecf-artifacts to
   * `<artifact_prefix>artifacts/<relpath>` and emit ArtifactReady events with
   * sha256 + size (§11 artifact upload). T08 F-D05: uploads are STREAMED
   * under the explicit artifact bounds (typed oversize failure, no whole-file
   * buffering). If spec.storage.artifact_ref is set, artifacts are also
   * copied under that ref's key prefix.
   */
  private async collectArtifacts(a: JobAssignment, scratch: string): Promise<void> {
    const dir = path.join(scratch, ARTIFACT_DIR);
    const files = await listFilesRecursive(dir);
    const uploader = new BoundedArtifactUploader(this.storage, this.artifactBounds ?? {});
    for (const file of files) {
      const rel = path.relative(dir, file).split(path.sep).join("/");
      const key = `${withTrailingSlash(a.artifact_prefix)}artifacts/${rel}`;
      const { sizeBytes, sha256 } = await uploader.uploadFile(key, file);
      const event: ArtifactReadyEvent = {
        job_id: a.job_id,
        lease_id: a.lease_id,
        epoch: a.epoch,
        artifact_id: `${a.job_id}:${rel}`,
        uri: key,
        size_bytes: sizeBytes,
        sha256,
        at: this.now(),
      };
      await this.client.sendArtifact(event);
      if (a.spec.storage?.artifact_ref) {
        const target = parseStorageRef(a.spec.storage.artifact_ref);
        const targetKey = target.key === "" ? rel : `${target.key.replace(/\/+$/, "")}/${rel}`;
        await uploader.uploadFile(targetKey, file);
      }
    }
  }
}

function withTrailingSlash(prefix: string): string {
  return prefix === "" || prefix.endsWith("/") ? prefix : `${prefix}/`;
}

/**
 * R1-AC5 read-only symlink-ancestor proof. This is called only AFTER pure
 * lexical normalization and BEFORE the first mkdir/write. Missing paths are
 * safe to create; an existing symlink anywhere from scratch through the
 * requested workdir is a typed refusal and is never followed.
 */
async function assertRevisionBackedWorkdirConfined(scratch: string, relWorkdir: string | null): Promise<void> {
  if (relWorkdir === null) return;
  let cursor = scratch;
  const candidates = [scratch];
  for (const segment of relWorkdir.split("/")) {
    cursor = path.join(cursor, segment);
    candidates.push(cursor);
  }
  for (const candidate of candidates) {
    try {
      const stat = await lstat(candidate);
      if (stat.isSymbolicLink()) {
        throw new EcfError(
          "validation",
          `REFUSED_GATED_OCI_WORKDIR_SYMLINK: existing workdir ancestor is a symlink: ${candidate}`,
        );
      }
    } catch (err) {
      if (err instanceof EcfError) throw err;
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
      throw err;
    }
  }
}

/**
 * E001-C01 immutable delivery identity: assignment_id + fence tuple
 * (job_id/job_attempt/lease_id/epoch) + the immutable payload fields this
 * runner consumes (issued_at, spec, runtime, artifact_prefix, network).
 *
 * `storage_credentials` (§16.3) is deliberately excluded: the control plane
 * mints fresh short-lived credentials on every redelivery (expires_at is
 * wall-clock derived) and this runner never reads them — comparing them would
 * turn every legitimate redelivery into a false integrity conflict.
 */
function assignmentFingerprint(a: JobAssignment): string {
  return createHash("sha256")
    .update(
      canonicalJson({
        assignment_id: a.assignment_id,
        job_id: a.job_id,
        job_attempt: a.job_attempt,
        lease_id: a.lease_id,
        epoch: a.epoch,
        issued_at: a.issued_at,
        spec: a.spec,
        runtime: a.runtime ?? null,
        artifact_prefix: a.artifact_prefix,
        network: a.network,
      }),
    )
    .digest("hex");
}

/** Deterministic deep serialization: property key order never affects the result. */
function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return value === undefined ? "null" : JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const keys = Object.keys(value as Record<string, unknown>).sort();
  return `{${keys
    .map((k) => `${JSON.stringify(k)}:${canonicalJson((value as Record<string, unknown>)[k])}`)
    .join(",")}}`;
}

/** E001-C02 sanitized integrity evidence: fence ids only, never payload content. */
function integrityConflictMessage(a: JobAssignment, admitted: AdmissionRecord): string {
  const changed: string[] = [];
  if (admitted.tuple.job_id !== a.job_id) changed.push("job_id");
  if (admitted.tuple.job_attempt !== a.job_attempt) changed.push("job_attempt");
  if (admitted.tuple.lease_id !== a.lease_id) changed.push("lease_id");
  if (admitted.tuple.epoch !== a.epoch) changed.push("epoch");
  const what =
    changed.length > 0
      ? `a conflicting fence tuple (${changed.join(", ")})`
      : "changed immutable payload content";
  return (
    `assignment integrity conflict: ${a.assignment_id} redelivered with ${what}; ` +
    `failing closed without enqueue or status (E001-C02)`
  );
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
