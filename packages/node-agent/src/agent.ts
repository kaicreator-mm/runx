/**
 * Agent heartbeat loop (§11, §17.3 fencing, §17.4 deadman).
 *
 * Cadence: immediate first heartbeat, then every heartbeat_interval_seconds +
 * random jitter (avoid thundering herd after control-plane recovery).
 * Heartbeats run on a timer and CONTINUE while a job executes — assignments
 * are dispatched to the JobRunner, which enforces single concurrency (§14
 * Woodpecker semantics: one workflow per agent; extra assignments queue).
 *
 * Directives from the control plane:
 * - continue: no-op;
 * - drain: finish the current job, stop accepting assignments (state=draining);
 * - release / shutdown: abort + cleanup + stop loop + exitFn(0).
 */
import { statfs } from "node:fs/promises";
import os from "node:os";
import {
  isStaleEpoch,
  type AgentState,
  type HeartbeatRequest,
  type JobAssignment,
} from "@ecf/contracts";
import type { ControlPlaneClient } from "./client.ts";
import type { JobExecutor } from "./runner.ts";
import type { ExitFn, LocalReaper } from "./reaper.ts";
import type { AgentConfig } from "./config.ts";
import type { SshHostKeyReader } from "./ssh-host-key.ts";

export interface AgentResources {
  cpu_free: number | null;
  memory_free_gib: number | null;
  disk_free_gib: number | null;
}

export interface AgentLoopClock {
  /** Epoch milliseconds. */
  now(): number;
}

export interface AgentLoopOptions {
  clock?: AgentLoopClock;
  /** Jitter source, injectable for deterministic tests. Default Math.random. */
  random?: () => number;
  /** Resource sampler (defaults to os-based best-effort). */
  resources?: () => AgentResources | Promise<AgentResources>;
  exitFn?: ExitFn;
  warn?: (msg: string) => void;
  agentVersion?: string;
  /** Advertised only after production composition installs the gated OCI runtime. */
  ociRuntimeProtocol?: "rt003_dockerfile_oci_v1";
  /**
   * M05 Worker SSH: reads the runtime OpenSSH Ed25519 PUBLIC host key for the
   * heartbeat. Composed only by production main() (and tests); an absent
   * reader keeps the heartbeat field omitted (legacy behavior, fail-closed at
   * the control plane). Only the .pub file is ever read.
   */
  sshHostKey?: SshHostKeyReader;
  setTimeoutFn?: (cb: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimeoutFn?: (h: ReturnType<typeof setTimeout>) => void;
}

/** Best-effort node resources for the heartbeat (§11); disk is optional. */
export async function defaultAgentResources(workDir: string): Promise<AgentResources> {
  let cpu_free: number | null = null;
  try {
    cpu_free = typeof os.availableParallelism === "function" ? os.availableParallelism() : os.cpus().length;
  } catch {
    cpu_free = null;
  }
  let memory_free_gib: number | null = null;
  try {
    memory_free_gib = Math.round((os.freemem() / 2 ** 30) * 100) / 100;
  } catch {
    memory_free_gib = null;
  }
  let disk_free_gib: number | null = null;
  try {
    const s = await statfs(workDir);
    disk_free_gib = Math.round(((s.bavail * s.bsize) / 2 ** 30) * 100) / 100;
  } catch {
    disk_free_gib = null; // best-effort only (platform/fs without statfs)
  }
  return { cpu_free, memory_free_gib, disk_free_gib };
}

export class AgentLoop {
  private readonly client: ControlPlaneClient;
  private readonly runner: JobExecutor;
  private readonly reaper: LocalReaper;
  private readonly config: AgentConfig;
  private readonly clock: AgentLoopClock;
  private readonly random: () => number;
  private readonly resourcesFn: () => AgentResources | Promise<AgentResources>;
  private readonly exitFn: ExitFn;
  private readonly warn: (msg: string) => void;
  private readonly agentVersion: string;
  private readonly ociRuntimeProtocol: HeartbeatRequest["oci_runtime_protocol"];
  private readonly sshHostKey: SshHostKeyReader | undefined;
  private readonly setTimeoutFn: (cb: () => void, ms: number) => ReturnType<typeof setTimeout>;
  private readonly clearTimeoutFn: (h: ReturnType<typeof setTimeout>) => void;

  private acked = false;
  private draining = false;
  private stopping = false;
  private stopped = false;
  private ticking = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private idleSince: string | null = null;
  private lastReportedState: AgentState = "booting";

  constructor(
    client: ControlPlaneClient,
    runner: JobExecutor,
    reaper: LocalReaper,
    config: AgentConfig,
    opts: AgentLoopOptions = {},
  ) {
    this.client = client;
    this.runner = runner;
    this.reaper = reaper;
    this.config = config;
    this.clock = opts.clock ?? { now: () => Date.now() };
    this.random = opts.random ?? Math.random;
    this.resourcesFn = opts.resources ?? (() => defaultAgentResources(config.work_dir));
    this.exitFn = opts.exitFn ?? ((code) => process.exit(code));
    this.warn = opts.warn ?? ((msg) => console.warn(`[ecf-agent] ${msg}`));
    this.agentVersion = opts.agentVersion ?? "0.1.0";
    this.ociRuntimeProtocol = opts.ociRuntimeProtocol;
    this.sshHostKey = opts.sshHostKey;
    this.setTimeoutFn = opts.setTimeoutFn ?? ((cb, ms) => setTimeout(cb, ms));
    this.clearTimeoutFn = opts.clearTimeoutFn ?? ((h) => clearTimeout(h));
  }

  /** Start heartbeating: one immediate beat, then interval + jitter. */
  async start(): Promise<void> {
    if (this.stopped) return;
    this.reaper.start();
    await this.tick();
    this.scheduleNext();
  }

  /** Graceful stop: final "stopping" heartbeat, cancel timers (§11). */
  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopping = true;
    this.clearTimer();
    // Even when idle, fence any in-flight heartbeat response or queued
    // dispatch: shutdown cannot race a newly assigned workload into Running.
    // On an active job this also awaits the full OCI cleanup before exit.
    if (this.runner.abortAndDrain != null) {
      await this.runner.abortAndDrain("agent graceful shutdown");
    } else if (this.runner.busy) {
      this.runner.abortCurrent("agent graceful shutdown");
      throw new Error("REFUSED_AGENT_SHUTDOWN_ABORT_COMPLETION_UNAVAILABLE");
    }
    this.stopped = true;
    this.reaper.stop();
    try {
      await this.client.heartbeat(await this.buildHeartbeat("stopping"));
    } catch (err) {
      this.warn(`final heartbeat failed: ${describeErr(err)}`);
    }
  }

  private scheduleNext(): void {
    if (this.stopped || this.stopping) return;
    const jitterMs = Math.floor(this.random() * this.config.heartbeat_jitter_seconds * 1000);
    const delayMs = this.config.heartbeat_interval_seconds * 1000 + jitterMs;
    this.timer = this.setTimeoutFn(() => {
      void this.tickAndSchedule();
    }, delayMs);
  }

  private async tickAndSchedule(): Promise<void> {
    await this.tick();
    this.scheduleNext();
  }

  private async tick(): Promise<void> {
    if (this.ticking || this.stopped || this.stopping) return;
    this.ticking = true;
    try {
      const req = await this.buildHeartbeat(this.currentState());
      let res;
      try {
        res = await this.client.heartbeat(req);
      } catch (err) {
        // Each failed heartbeat call counts toward the missed limit (§17.4);
        // client-level retries already happened inside the call.
        this.reaper.recordHeartbeatFailure();
        this.warn(`heartbeat failed (missed=${this.reaper.missedHeartbeats}): ${describeErr(err)}`);
        return;
      }
      this.reaper.recordHeartbeatResponse(res);
      if (res.epoch_ok === false || this.reaper.isTripped) {
        // §17.3 fenced: reaper trips (kill + exit 3); stop the loop.
        this.stopping = true;
        this.clearTimer();
        return;
      }
      this.acked = true;
      // A graceful signal may have arrived while this HTTP heartbeat was
      // in-flight. Never dispatch its stale assignment after stop() began.
      if (this.stopping || this.stopped) return;
      for (const directive of res.directives ?? []) {
        this.handleDirective(directive);
        if (this.stopping) return;
      }
      const assignment: JobAssignment | null = res.assignment ?? null;
      if (assignment && !this.draining) {
        if (isStaleEpoch(assignment.epoch, this.config.epoch)) {
          this.warn(`ignoring assignment with stale epoch ${assignment.epoch} (§17.3)`);
        } else {
          this.dispatch(assignment);
        }
      } else if (assignment && this.draining) {
        this.warn(`draining: refusing assignment ${assignment.assignment_id}`);
      }
    } finally {
      this.ticking = false;
    }
  }

  private dispatch(a: JobAssignment): void {
    // Not awaited: heartbeats must continue while the job runs (§11). The
    // runner guarantees single concurrency — extra assignments queue there.
    void this.runner.execute(a).catch((err: unknown) => {
      this.warn(`job ${a.job_id} execution error: ${describeErr(err)}`);
    });
  }

  private handleDirective(directive: string): void {
    switch (directive) {
      case "continue":
        return;
      case "drain":
        // Finish the current job, then stop requesting/accepting work.
        this.draining = true;
        return;
      case "release":
      case "shutdown":
        this.stopping = true;
        void this.releaseAndExit();
        return;
      default:
        this.warn(`unknown directive: ${directive}`);
    }
  }

  private async releaseAndExit(): Promise<void> {
    this.clearTimer();
    try {
      const reason = "control-plane directive (release/shutdown)";
      if (this.runner.abortAndDrain != null) {
        // abortCurrent only requests cancellation; real Docker signal and
        // holder+workload teardown are asynchronous. Do not exit the agent
        // while those effects are still running (CJ1 E3 #448).
        await this.runner.abortAndDrain(reason);
      } else {
        this.runner.abortCurrent(reason);
        if (this.runner.busy) {
          throw new Error("REFUSED_AGENT_RELEASE_ABORT_COMPLETION_UNAVAILABLE");
        }
      }
    } catch (err) {
      // Safety: never report successful agent release if workload/holder
      // absence could not be verified. The independent watchdog stops
      // refreshing once this loop is stopped, darkening the network.
      this.warn(`release cleanup not verified; refusing normal exit: ${describeErr(err)}`);
      this.reaper.stop();
      return;
    }
    this.reaper.stop();
    if (!this.stopped) {
      this.stopped = true;
      try {
        await this.client.heartbeat(await this.buildHeartbeat("stopping"));
      } catch {
        /* best-effort final beat */
      }
    }
    this.exitFn(0);
  }

  private currentState(): AgentState {
    if (this.stopping) return "stopping";
    if (!this.acked) return "booting";
    if (this.draining) return "draining";
    return this.runner.busy ? "busy" : "idle";
  }

  private async buildHeartbeat(state: AgentState): Promise<HeartbeatRequest> {
    // idle_since: stamped on busy → idle transitions.
    if (state === "busy") {
      this.idleSince = null;
    } else if (state === "idle" && this.lastReportedState !== "idle") {
      this.idleSince = this.isoNow();
    }
    this.lastReportedState = state;
    let resources: AgentResources = this.cachedResources ?? { cpu_free: null, memory_free_gib: null, disk_free_gib: null };
    try {
      resources = await this.resourcesFn();
      this.cachedResources = resources;
    } catch {
      /* best-effort: fall back to last known / nulls */
    }
    // M05: fresh read every beat — an sshd that generates its host key after
    // boot simply starts reporting it; a failed read omits the field and the
    // control plane keeps failing Worker SSH info closed.
    let workerSshHostKey: string | null = null;
    if (this.sshHostKey != null) {
      try {
        workerSshHostKey = await this.sshHostKey.read();
      } catch {
        workerSshHostKey = null;
      }
    }
    return {
      agent_id: this.config.agent_id,
      lease_id: this.config.lease_id,
      epoch: this.config.epoch,
      role: this.config.role,
      state,
      running_job_id: this.runner.currentJobId,
      idle_since: this.idleSince,
      node_image_revision: this.config.node_image_revision ?? null,
      resources,
      observed_at: this.isoNow(),
      agent_version: this.agentVersion,
      ...(this.ociRuntimeProtocol != null ? { oci_runtime_protocol: this.ociRuntimeProtocol } : {}),
      ...(workerSshHostKey != null ? { worker_ssh_host_key: workerSshHostKey } : {}),
    };
  }

  private cachedResources: AgentResources | null = null;

  private isoNow(): string {
    return new Date(this.clock.now()).toISOString();
  }

  private clearTimer(): void {
    if (this.timer !== null) {
      this.clearTimeoutFn(this.timer);
      this.timer = null;
    }
  }
}

function describeErr(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
