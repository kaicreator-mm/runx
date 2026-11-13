/**
 * Shared test doubles: in-package fakes only — no real network, no real
 * containers (CONVENTIONS rule 7). Real processes appear only in trivial
 * ProcessRuntime tests (`node -e`).
 */
import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import {
  nowIso,
  signAgentToken,
  type AgentPhase,
  type AgentStatusEvent,
  type ArtifactReadyEvent,
  type HeartbeatRequest,
  type HeartbeatResponse,
  type JobAssignment,
  type JobSpec,
  type LogChunk,
  type NetworkReport,
  type StorageBackend,
  type StorageObjectMeta,
} from "@ecf/contracts";
import type { ControlPlaneClient } from "../src/client.ts";
import type { ContainerRuntime, RunOptions, RunResult, RuntimeRefInput, SpawnFn } from "../src/runtime.ts";
import type { JobExecutor } from "../src/runner.ts";
import type { AgentConfig } from "../src/config.ts";

export const DIGEST = `sha256:${"a".repeat(64)}`;
export const TEST_SECRET = "test-secret";
export const FAKE_TOKEN = signAgentToken({ agent_id: "agent-1", lease_id: "lease-1", epoch: 1 }, TEST_SECRET);
export const POOL_TOKEN = signAgentToken({ agent_id: "agent-pool", lease_id: "", epoch: 3 }, TEST_SECRET);

// ---------------------------------------------------------------------------
// Fake control plane
// ---------------------------------------------------------------------------

export type HeartbeatScriptEntry =
  | HeartbeatResponse
  | Error
  | ((req: HeartbeatRequest) => HeartbeatResponse | Error);

export function makeResponse(overrides: Partial<HeartbeatResponse> = {}): HeartbeatResponse {
  return { ack: true, epoch_ok: true, server_time: nowIso(), directives: [], ...overrides };
}

export class FakeControlPlaneClient implements ControlPlaneClient {
  readonly heartbeats: HeartbeatRequest[] = [];
  readonly statuses: AgentStatusEvent[] = [];
  readonly logBatches: LogChunk[][] = [];
  readonly artifacts: ArtifactReadyEvent[] = [];
  readonly networkReports: NetworkReport[] = [];
  /** Queued heartbeat responses (consumed in order before defaultResponse). */
  readonly script: HeartbeatScriptEntry[] = [];
  /** Throw on the next N heartbeat calls (transport failure simulation). */
  heartbeatFailures = 0;
  /** Throw on the next N sendLogs calls. Use Infinity for "always fails". */
  logFailures = 0;
  defaultResponse: () => HeartbeatResponse = () => makeResponse();

  async heartbeat(req: HeartbeatRequest): Promise<HeartbeatResponse> {
    this.heartbeats.push(req);
    if (this.heartbeatFailures > 0) {
      this.heartbeatFailures--;
      throw new Error("heartbeat transport failure (fake)");
    }
    const next = this.script.shift();
    const res = typeof next === "function" ? next(req) : (next ?? this.defaultResponse());
    if (res instanceof Error) throw res;
    return res;
  }

  async sendStatus(event: AgentStatusEvent): Promise<void> {
    this.statuses.push(event);
  }

  async sendLogs(chunks: LogChunk[]): Promise<void> {
    if (this.logFailures > 0) {
      if (Number.isFinite(this.logFailures)) this.logFailures--;
      throw new Error("log send failure (fake)");
    }
    this.logBatches.push([...chunks]);
  }

  async sendArtifact(event: ArtifactReadyEvent): Promise<void> {
    this.artifacts.push(event);
  }

  async sendNetwork(report: NetworkReport): Promise<void> {
    this.networkReports.push(report);
  }

  get phases(): AgentPhase[] {
    return this.statuses.map((s) => s.phase);
  }

  logText(): string {
    return this.logBatches.flat().map((c) => c.text).join("");
  }
}

// ---------------------------------------------------------------------------
// In-memory storage
// ---------------------------------------------------------------------------

export class MemStorage implements StorageBackend {
  readonly scheme = "mem" as const;
  readonly objects = new Map<string, Uint8Array>();

  seed(key: string, data: string | Uint8Array): void {
    this.objects.set(key, typeof data === "string" ? Buffer.from(data, "utf8") : data);
  }

  text(key: string): string | undefined {
    const b = this.objects.get(key);
    return b === undefined ? undefined : Buffer.from(b).toString("utf8");
  }

  async put(key: string, data: Uint8Array | AsyncIterable<Uint8Array>): Promise<StorageObjectMeta> {
    let bytes: Uint8Array;
    if (data instanceof Uint8Array) {
      bytes = data;
    } else {
      const chunks: Uint8Array[] = [];
      for await (const c of data) chunks.push(c);
      bytes = Buffer.concat(chunks);
    }
    this.objects.set(key, bytes);
    return { size_bytes: bytes.byteLength };
  }

  async getBytes(key: string): Promise<Uint8Array | undefined> {
    return this.objects.get(key);
  }

  async head(key: string): Promise<StorageObjectMeta | undefined> {
    const b = this.objects.get(key);
    return b === undefined ? undefined : { size_bytes: b.byteLength };
  }

  async delete(key: string): Promise<void> {
    this.objects.delete(key);
  }

  async list(prefix: string): Promise<string[]> {
    return [...this.objects.keys()].filter((k) => k.startsWith(prefix)).sort();
  }

  async getSignedUrl(): Promise<string | undefined> {
    return undefined;
  }
}

// ---------------------------------------------------------------------------
// Factories for contract-shaped objects
// ---------------------------------------------------------------------------

export function makeSpec(
  overrides: {
    command?: string[];
    timeout_seconds?: number;
    env?: Record<string, string>;
    source_ref?: string | null;
    artifact_ref?: string | null;
  } = {},
): JobSpec {
  return {
    job: { idempotency_key: "idem-1", tenant: "default", source: "generic", ssh_key: "" },
    compute: {
      cpu: 1,
      memory_gib: 1,
      disk_gib: 5,
      scratch_gib: 0,
      gpu: 0,
      arch: "x86_64",
      interruptible: true,
      max_seconds: 3600,
      isolation: "vm_or_trusted_pool",
      regions: [],
      provider: "",
      capabilities: [],
      billing: ["spot", "on_demand"],
    },
    runtime: { image: "node", digest: DIGEST },
    storage: {
      source_ref: overrides.source_ref ?? null,
      cache_ref: null,
      artifact_ref: overrides.artifact_ref ?? null,
    },
    network: { egress_class: "registries", allowlist: [], budget_action: "deny" },
    execution: {
      command: overrides.command ?? ["node", "-e", "console.log('ok')"],
      timeout_seconds: overrides.timeout_seconds ?? 60,
      side_effects: "none",
      env: overrides.env ?? {},
      workdir: null,
    },
  };
}

export function makeAssignment(overrides: Partial<JobAssignment> = {}): JobAssignment {
  return {
    assignment_id: "asg-1",
    job_id: "job-1",
    job_attempt: 1,
    lease_id: "lease-1",
    epoch: 1,
    issued_at: nowIso(),
    spec: makeSpec(),
    artifact_prefix: "jobs/job-1/",
    network: { egress_class: "registries", allowlist: [], budget_action: "deny" },
    ...overrides,
  };
}

export function makeConfig(overrides: Partial<AgentConfig> = {}): AgentConfig {
  return {
    control_plane_url: "https://cp.example",
    agent_token: FAKE_TOKEN,
    heartbeat_interval_seconds: 5,
    heartbeat_jitter_seconds: 1,
    missed_heartbeat_limit: 6,
    work_dir: "C:/tmp/ecf-agent-test",
    runtime_backend: "process",
    internal_cidrs: [],
    log_flush_ms: 250,
    log_chunk_max_bytes: 4096,
    worker_readiness_enabled: false,
    worker_readiness_timeout_ms: 5_000,
    worker_readiness_backoff_base_ms: 1_000,
    worker_readiness_backoff_max_ms: 30_000,
    agent_id: "agent-1",
    role: "elastic",
    epoch: 1,
    lease_id: "lease-1",
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Fake runner (AgentLoop tests)
// ---------------------------------------------------------------------------

export class FakeRunner implements JobExecutor {
  readonly received: JobAssignment[] = [];
  readonly aborts: string[] = [];
  busy = false;
  currentJobId: string | null = null;
  /** When true, execute() resolves immediately (job "finishes" at once). */
  autoComplete = true;
  private gates: (() => void)[] = [];

  execute(a: JobAssignment): Promise<void> {
    this.received.push(a);
    this.busy = true;
    this.currentJobId = a.job_id;
    if (this.autoComplete) {
      this.busy = false;
      this.currentJobId = null;
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      this.gates.push(() => {
        this.busy = false;
        this.currentJobId = null;
        resolve();
      });
    });
  }

  finishNext(): void {
    this.gates.shift()?.();
  }

  abortCurrent(reason?: string): void {
    this.aborts.push(reason ?? "");
    this.finishNext();
  }

  async abortAndDrain(reason?: string): Promise<void> {
    this.abortCurrent(reason);
    // Fake completion is synchronous; real JobRunner waits for all async
    // teardown in executeOne/finally before resolving this handshake.
  }
}

// ---------------------------------------------------------------------------
// Fake runtime (JobRunner ordering tests — no real processes)
// ---------------------------------------------------------------------------

export class OrderRuntime implements ContainerRuntime {
  readonly events: string[] = [];
  runDelayMs: number;
  exitCode: number;

  constructor(runDelayMs = 10, exitCode = 0) {
    this.runDelayMs = runDelayMs;
    this.exitCode = exitCode;
  }

  async materialize(_ref: RuntimeRefInput): Promise<{ cacheHit: boolean }> {
    this.events.push("materialize");
    return { cacheHit: true };
  }

  async run(opts: RunOptions): Promise<RunResult> {
    this.events.push(`start:${opts.jobId ?? "?"}`);
    await new Promise((r) => setTimeout(r, this.runDelayMs));
    this.events.push(`end:${opts.jobId ?? "?"}`);
    opts.onStdout("runtime-output");
    return { exitCode: this.exitCode, timedOut: false };
  }

  async cleanup(): Promise<void> {
    this.events.push("cleanup");
  }
}

// ---------------------------------------------------------------------------
// Fake child processes (CLI runtime tests — docker/nerdctl never really run)
// ---------------------------------------------------------------------------

export interface FakeChild {
  child: ChildProcess;
  stdout: EventEmitter & { setEncoding(enc?: string): void };
  stderr: EventEmitter & { setEncoding(enc?: string): void };
  kills: string[];
  emitClose(code: number | null, signal?: string | null): void;
  emitError(err: Error): void;
  writeStdout(text: string): void;
  writeStderr(text: string): void;
}

export function makeFakeChild(): FakeChild {
  const emitter = new EventEmitter();
  const stdout = Object.assign(new EventEmitter(), { setEncoding: (_enc?: string) => {} });
  const stderr = Object.assign(new EventEmitter(), { setEncoding: (_enc?: string) => {} });
  const kills: string[] = [];
  const kill = (signal?: string): boolean => {
    kills.push(signal ?? "SIGTERM");
    return true;
  };
  Object.assign(emitter, { stdout, stderr, kill });
  return {
    child: emitter as unknown as ChildProcess,
    stdout,
    stderr,
    kills,
    emitClose: (code, signal = null) => emitter.emit("close", code, signal),
    emitError: (err) => emitter.emit("error", err),
    writeStdout: (t) => stdout.emit("data", t),
    writeStderr: (t) => stderr.emit("data", t),
  };
}

export interface ScriptedSpawnResult {
  code: number | null;
  stdout?: string;
  stderr?: string;
  signal?: string | null;
}

/**
 * Injectable spawn that answers from a script and closes asynchronously
 * (after the runtime has attached its listeners).
 */
export function scriptedSpawn(
  handler: (cmd: string, args: readonly string[]) => ScriptedSpawnResult,
): { spawnFn: SpawnFn; calls: { cmd: string; args: string[] }[] } {
  const calls: { cmd: string; args: string[] }[] = [];
  const spawnFn: SpawnFn = (cmd, args) => {
    const argList = [...args];
    calls.push({ cmd, args: argList });
    const h = makeFakeChild();
    setTimeout(() => {
      const r = handler(cmd, argList);
      if (r.stdout !== undefined) h.writeStdout(r.stdout);
      if (r.stderr !== undefined) h.writeStderr(r.stderr);
      h.emitClose(r.code, r.signal ?? null);
    }, 0);
    return h.child;
  };
  return { spawnFn, calls };
}
