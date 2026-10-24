/**
 * ENV003 node-side Environment owner runner.
 *
 * Additive to JobRunner. One owner-local Workspace Root survives bounded
 * command execution; all workload execution goes through NET001 gated OCI.
 * No allocation-release or Job terminal-cleanup capability exists here.
 */
import { createHash, randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
// RES002 (Q3-A): additive import line — zero-deletion edit discipline.
import { readdir } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import {
  CHK001_CONTRACT_VERSION,
  EcfError,
  WORKSPACE_CONTRACT_VERSION,
  WORKSPACE_ROOT,
  validateWorkspaceSeed,
} from "@ecf/contracts";
import type {
  EnvironmentCapabilityDescriptor,
  StorageBackend,
  WorkspaceManifestEntry,
} from "@ecf/contracts";
import type { GatedWorkloadOwner, JobGateIdentity } from "@ecf/network";
import {
  EnvironmentAgentCapabilitySchema,
  EnvironmentAgentCommandSchema,
  EnvironmentAgentPollResponseSchema,
  EnvironmentAgentResultAckSchema,
  EnvironmentAgentResultSchema,
  EnvironmentPrepareCommandSchema,
  environmentCapabilitySatisfies,
} from "../../contracts/src/environment-command.ts";
import type {
  EnvironmentAgentCapability,
  EnvironmentAgentCommand,
  EnvironmentAgentPollRequest,
  EnvironmentAgentResult,
  EnvironmentAgentResultAck,
  EnvironmentExecuteCommand,
  EnvironmentPrepareCommand,
  EnvironmentTrueIdleProof,
} from "../../contracts/src/environment-command.ts";
import type {
  OciGatedLaneRuntime,
  OciGatedPrepared,
  RevisionBackedJobResolution,
} from "./oci-gated-runtime.ts";
import type { RunResult } from "./runtime.ts";
import { ExecutionSupervisor, SupervisedExecutionFailure } from "./supervisor/index.ts";
import type { SupervisedMonitorOutcome, SupervisedTeardownResult } from "./supervisor/index.ts";
import type { V06AgentRunningProof } from "./v06-service-running-evidence.ts";
import {
  CheckpointSaveCaptureCommandSchema,
  createCheckpointCapture,
  sanitizeOutcome,
} from "./checkpoint-capture.ts";
import type {
  CheckpointCapture,
  CheckpointPutAuthority,
  CheckpointSaveCaptureCommand,
  CheckpointSaveCaptureOutcome,
} from "./checkpoint-capture.ts";
import { CheckpointRestoreInstallCommandSchema } from "./checkpoint-restore-command.ts";
import type {
  CheckpointRestoreInstallCommand,
  CheckpointRestoreInstallOutcome,
} from "./checkpoint-restore-command.ts";
import type { CheckpointRestoreOutcome, CheckpointRestorer } from "./checkpoint-restore.ts";

const MAX_CAPTURE_BYTES = 1024 * 1024;
const MAX_DUPLICATE_DELIVERY_OBSERVATIONS = 32;
// Lifecycle-Convergence #6 (#230): bounded memory of the owner roots this
// incarnation successfully prepared, keyed by the prepare command's op id.
const MAX_PREPARED_OWNER_ROOTS = 64;
const TAR_BLOCK = 512;

export interface EnvironmentOciRuntime extends OciGatedLaneRuntime {
  capabilityDescriptor(): EnvironmentCapabilityDescriptor;
}

export interface EnvironmentAgentTransport {
  poll(request: EnvironmentAgentPollRequest): Promise<EnvironmentAgentCommand | null>;
  result(result: EnvironmentAgentResult): Promise<EnvironmentAgentResultAck>;
  /**
   * Composition-Completion G5 (#220), node side: bridge poll/result for the
   * checkpoint command kinds. Optional so embedder transports stay valid; the
   * production EnvironmentHttpTransport implements both over the SAME
   * agent-token authenticated HTTP machinery as poll/result.
   */
  checkpointPoll?(request: EnvironmentAgentPollRequest): Promise<BridgedCheckpointCommand | null>;
  checkpointResult?(result: BridgedCheckpointCommandResult): Promise<EnvironmentAgentResultAck>;
  /** Trusted ENV003 Agent bridge; optional for legacy non-Service runners. */
  publishV06ServiceRunning?(proof: V06AgentRunningProof): Promise<void>;
}

/**
 * A checkpoint command delivered through the ENV003 dispatch bridge.
 * Composition-Completion R2 (#220): the RESUME resume-prepare command (an
 * ENV003 environment command of the same bridge shape class) rides the same
 * bridge channel.
 */
export type BridgedCheckpointCommand =
  | CheckpointSaveCaptureCommand
  | CheckpointRestoreInstallCommand
  | EnvironmentPrepareCommand;

/** The node-submitted typed outcome for one bridged checkpoint command. */
export interface BridgedCheckpointCommandResult {
  command_id: string;
  agent_incarnation_id: string;
  outcome: unknown;
}

/** Bounded observation for a redelivered command whose result was already submitted. */
export interface EnvironmentDuplicateDeliveryObservation {
  at: string;
  command_id: string;
}

export interface EnvironmentRunnerDeps {
  agentId: string;
  agentEpoch: number;
  transport: EnvironmentAgentTransport;
  oci: EnvironmentOciRuntime;
  storage: StorageBackend;
  workspaceBase: string;
  capability?: EnvironmentAgentCapability;
  incarnationId?: string;
  pollIntervalMs?: number;
  /**
   * T08 F-D01/F-D02: the shared execution lifecycle authority (the SAME
   * instance the Job lane composes). Omitted ⇒ an internal supervisor is
   * composed; production wiring (main.ts) shares one across both lanes so
   * gated Environment executions get Job-equivalent budget/counter/heartbeat
   * monitoring with fail-closed failures.
   */
  supervisor?: ExecutionSupervisor;
  warn?: (message: string) => void;
}

export interface EnvironmentHttpTransportOptions {
  controlPlaneUrl: string;
  agentToken: string;
  fetchFn?: typeof fetch;
}

export class EnvironmentHttpTransport implements EnvironmentAgentTransport {
  private readonly baseUrl: string;
  private readonly token: string;
  private readonly fetchFn: typeof fetch;

  constructor(options: EnvironmentHttpTransportOptions) {
    this.baseUrl = options.controlPlaneUrl.replace(/\/$/, "");
    this.token = options.agentToken;
    this.fetchFn = options.fetchFn ?? fetch;
  }

  async poll(request: EnvironmentAgentPollRequest): Promise<EnvironmentAgentCommand | null> {
    const response = await this.post("/v1/agent/environment/poll", request);
    return EnvironmentAgentPollResponseSchema.parse(response).command;
  }

  async result(result: EnvironmentAgentResult): Promise<EnvironmentAgentResultAck> {
    const response = await this.post("/v1/agent/environment/results", result);
    return EnvironmentAgentResultAckSchema.parse(response);
  }

  /** G5 (#220): bridge poll — the same POST/auth machinery as poll(). */
  async checkpointPoll(request: EnvironmentAgentPollRequest): Promise<BridgedCheckpointCommand | null> {
    const response = await this.post("/v1/agent/environment/checkpoint-commands/poll", request);
    const parsed = z
      .object({
        command: z
          .union([CheckpointSaveCaptureCommandSchema, CheckpointRestoreInstallCommandSchema, EnvironmentPrepareCommandSchema])
          .nullable(),
      })
      .strict()
      .parse(response);
    return parsed.command;
  }

  /** G5 (#220): bridge result submission — the same POST/auth machinery. */
  async checkpointResult(result: BridgedCheckpointCommandResult): Promise<EnvironmentAgentResultAck> {
    const response = await this.post("/v1/agent/environment/checkpoint-commands/results", result);
    return EnvironmentAgentResultAckSchema.parse(response);
  }

  /** Reuse the same authenticated ENV003 HTTP transport as poll/result. */
  async publishV06ServiceRunning(proof: V06AgentRunningProof): Promise<void> {
    const ack = await this.post("/v1/agent/environment/service-running", proof);
    const result = z.object({
      state: z.enum(["READY", "DENIED"]),
      revision: z.number().int().positive().optional(),
    }).strict().parse(ack);
    if (result.state !== "READY") {
      throw new EcfError("validation", "Service proof was not admitted");
    }
  }

  private async post(route: string, body: unknown): Promise<unknown> {
    const response = await this.fetchFn(`${this.baseUrl}${route}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${this.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
    const text = await response.text();
    let parsed: unknown = null;
    if (text !== "") {
      try {
        parsed = JSON.parse(text) as unknown;
      } catch {
        throw new EcfError("internal", `Environment transport returned non-JSON HTTP ${response.status}`);
      }
    }
    if (!response.ok) {
      throw new EcfError("internal", `Environment transport HTTP ${response.status}: ${text.slice(0, 300)}`);
    }
    return parsed;
  }
}

export function environmentCapabilityFromOci(
  oci: Pick<EnvironmentOciRuntime, "capabilityDescriptor">,
): EnvironmentAgentCapability {
  const base = oci.capabilityDescriptor();
  if (base.tuples.length === 0) throw new EcfError("validation", "gated OCI runtime advertised no Environment tuple");
  return EnvironmentAgentCapabilitySchema.parse({
    capability_id: `envcap-${createHash("sha256").update(JSON.stringify(base)).digest("hex").slice(0, 32)}`,
    protocol: "runx-environment",
    protocol_version: "1",
    workspace_contract_version: base.workspace_contract_version,
    checkpoint_contract_version: CHK001_CONTRACT_VERSION,
    tuples: base.tuples.map((entry) => ({
      platform: entry.platform,
      network_enforcer: "n001-netns-nft",
      oci_runtime: "net001-gated-oci",
    })),
  });
}

class BoundedText {
  private readonly maxBytes: number;
  private value = "";
  private bytes = 0;
  private truncated = false;
  constructor(maxBytes = MAX_CAPTURE_BYTES) { this.maxBytes = maxBytes; }
  append(chunk: string): void {
    if (chunk === "" || this.truncated) return;
    const encoded = Buffer.from(chunk, "utf8");
    const remaining = this.maxBytes - this.bytes;
    if (remaining <= 0) { this.truncated = true; return; }
    if (encoded.byteLength <= remaining) {
      this.value += chunk;
      this.bytes += encoded.byteLength;
      return;
    }
    this.value += encoded.subarray(0, remaining).toString("utf8");
    this.bytes = this.maxBytes;
    this.truncated = true;
  }
  text(): string { return this.truncated ? `${this.value}\n[runx: output truncated]\n` : this.value; }
}

interface DecodedWorkspaceFile { path: string; mode: number; data: Uint8Array; }
interface DecodedWorkspaceSymlink { path: string; target: string; }
interface DecodedWorkspace {
  entries: WorkspaceManifestEntry[];
  files: DecodedWorkspaceFile[];
  symlinks: DecodedWorkspaceSymlink[];
}

function tarString(block: Uint8Array, offset: number, length: number): string {
  const raw = block.subarray(offset, offset + length);
  let end = raw.indexOf(0);
  if (end < 0) end = raw.length;
  return Buffer.from(raw.subarray(0, end)).toString("utf8");
}

function tarNumber(block: Uint8Array, offset: number, length: number): number {
  const first = block[offset] ?? 0;
  if ((first & 0x80) !== 0) throw new EcfError("validation", "base-256 tar numeric fields are unsupported");
  const raw = tarString(block, offset, length).trim();
  if (raw === "") return 0;
  if (!/^[0-7]+$/.test(raw)) throw new EcfError("validation", "invalid tar octal field");
  const value = Number.parseInt(raw, 8);
  if (!Number.isSafeInteger(value) || value < 0) throw new EcfError("validation", "tar numeric field out of range");
  return value;
}

function isZeroBlock(block: Uint8Array): boolean {
  for (const byte of block) if (byte !== 0) return false;
  return true;
}

function verifyTarHeader(block: Uint8Array): void {
  const magic = tarString(block, 257, 6).trimEnd();
  if (magic !== "ustar") throw new EcfError("validation", "workspace source must be ustar/pax");
  const recorded = tarNumber(block, 148, 8);
  let sum = 0;
  for (let i = 0; i < TAR_BLOCK; i += 1) sum += i >= 148 && i < 156 ? 0x20 : (block[i] ?? 0);
  if (sum !== recorded) throw new EcfError("validation", "workspace source tar checksum mismatch");
}

function parsePax(data: Uint8Array): Map<string, string> {
  const text = Buffer.from(data).toString("utf8");
  const out = new Map<string, string>();
  let cursor = 0;
  while (cursor < text.length) {
    const space = text.indexOf(" ", cursor);
    if (space < 0) throw new EcfError("validation", "invalid PAX record");
    const length = Number.parseInt(text.slice(cursor, space), 10);
    if (!Number.isInteger(length) || length <= 0 || cursor + length > text.length) {
      throw new EcfError("validation", "invalid PAX record length");
    }
    const record = text.slice(space + 1, cursor + length - 1);
    const eq = record.indexOf("=");
    if (eq <= 0) throw new EcfError("validation", "invalid PAX key/value record");
    out.set(record.slice(0, eq), record.slice(eq + 1));
    cursor += length;
  }
  return out;
}

function canonicalArchivePath(raw: string, directory: boolean): string | null {
  let value = raw;
  while (value.startsWith("./")) value = value.slice(2);
  if (directory) value = value.replace(/\/+$/, "");
  if (value === "" || value === ".") return null;
  if (value.startsWith("/") || value.startsWith("\\") || /^[A-Za-z]:[\\/]/.test(value) || value.includes("\\")) {
    throw new EcfError("validation", `unsafe absolute/non-POSIX workspace path: ${raw}`);
  }
  const parts = value.split("/");
  if (parts.some((part) => part === "" || part === "." || part === "..")) {
    throw new EcfError("validation", `unsafe/non-canonical workspace path: ${raw}`);
  }
  return value;
}

function assertSafeSymlinkTarget(entryPath: string, target: string): void {
  if (target === "" || target.startsWith("/") || target.startsWith("\\") ||
      /^[A-Za-z]:[\\/]/.test(target) || target.includes("\\")) {
    throw new EcfError("validation", `unsafe workspace symlink target for ${entryPath}`);
  }
  const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(entryPath), target));
  if (resolved === ".." || resolved.startsWith("../") || path.posix.isAbsolute(resolved)) {
    throw new EcfError("validation", `workspace symlink escapes /workspace: ${entryPath} -> ${target}`);
  }
}

/** Complete decode + CHK001 validation happens before the first member write. */
export function decodeWorkspaceTar(bytes: Uint8Array): DecodedWorkspace {
  const entries: WorkspaceManifestEntry[] = [];
  const files: DecodedWorkspaceFile[] = [];
  const symlinks: DecodedWorkspaceSymlink[] = [];
  let offset = 0;
  let pendingPax: Map<string, string> | null = null;

  while (offset + TAR_BLOCK <= bytes.byteLength) {
    const block = bytes.subarray(offset, offset + TAR_BLOCK);
    if (isZeroBlock(block)) break;
    verifyTarHeader(block);
    const type = String.fromCharCode(block[156] ?? 0);
    const headerSize = tarNumber(block, 124, 12);
    const payloadOffset = offset + TAR_BLOCK;
    const payloadEnd = payloadOffset + headerSize;
    if (payloadEnd > bytes.byteLength) throw new EcfError("validation", "truncated workspace tar payload");
    const payload = bytes.slice(payloadOffset, payloadEnd);
    let next = payloadOffset + Math.ceil(headerSize / TAR_BLOCK) * TAR_BLOCK;
    if (next > bytes.byteLength) throw new EcfError("validation", "truncated workspace tar padding");

    if (type === "x") { pendingPax = parsePax(payload); offset = next; continue; }
    if (type === "g") { parsePax(payload); offset = next; continue; }
    if (type === "L" || type === "K") throw new EcfError("validation", "GNU longname/longlink workspace tar members are unsupported");

    const headerName = tarString(block, 0, 100);
    const prefix = tarString(block, 345, 155);
    const rawName = prefix === "" ? headerName : `${prefix}/${headerName}`;
    const name = pendingPax?.get("path") ?? rawName;
    const link = pendingPax?.get("linkpath") ?? tarString(block, 157, 100);
    const paxSizeText = pendingPax?.get("size") ?? null;
    let size = headerSize;
    if (paxSizeText != null) {
      if (!/^\d+$/.test(paxSizeText)) throw new EcfError("validation", "invalid PAX size record");
      size = Number.parseInt(paxSizeText, 10);
      if (!Number.isSafeInteger(size) || size < 0) throw new EcfError("validation", "PAX size out of range");
      const actualEnd = payloadOffset + size;
      if (actualEnd > bytes.byteLength) throw new EcfError("validation", "truncated PAX-sized workspace payload");
      next = payloadOffset + Math.ceil(size / TAR_BLOCK) * TAR_BLOCK;
      if (next > bytes.byteLength) throw new EcfError("validation", "truncated PAX-sized workspace padding");
    }
    const data = bytes.slice(payloadOffset, payloadOffset + size);
    const mode = tarNumber(block, 100, 8) & 0o777;
    pendingPax = null;

    if (type === "5") {
      const entryPath = canonicalArchivePath(name, true);
      if (entryPath != null) entries.push({ kind: "directory", path: entryPath, mode });
    } else if (type === "0" || type === "\0" || type === "") {
      const entryPath = canonicalArchivePath(name, false);
      if (entryPath == null) throw new EcfError("validation", "regular workspace member has empty path");
      const digest = createHash("sha256").update(data).digest("hex");
      entries.push({ kind: "file", path: entryPath, mode, size_bytes: data.byteLength, sha256: digest });
      files.push({ path: entryPath, mode, data });
    } else if (type === "2") {
      const entryPath = canonicalArchivePath(name, false);
      if (entryPath == null) throw new EcfError("validation", "workspace symlink has empty path");
      assertSafeSymlinkTarget(entryPath, link);
      entries.push({ kind: "symlink", path: entryPath, target: link });
      symlinks.push({ path: entryPath, target: link });
    } else {
      throw new EcfError("validation", `unsupported/special workspace tar entry type ${JSON.stringify(type)}`);
    }
    offset = next;
  }

  const validation = validateWorkspaceSeed({
    manifest: { contract_version: WORKSPACE_CONTRACT_VERSION, root: WORKSPACE_ROOT, entries },
  });
  if (!validation.ok) {
    throw new EcfError("validation", `CHK001 workspace seed rejected (${validation.code}): ${validation.reason}`);
  }
  return { entries: validation.manifest.entries, files, symlinks };
}

function safeChild(root: string, relative: string): string {
  const target = path.resolve(root, ...relative.split("/"));
  const rel = path.relative(root, target);
  if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new EcfError("validation", `workspace member escapes owner root: ${relative}`);
  }
  return target;
}

async function materializeDecodedWorkspace(root: string, decoded: DecodedWorkspace): Promise<void> {
  const directories = decoded.entries
    .filter((entry): entry is Extract<WorkspaceManifestEntry, { kind: "directory" }> => entry.kind === "directory")
    .sort((a, b) => a.path.split("/").length - b.path.split("/").length || a.path.localeCompare(b.path));
  for (const entry of directories) {
    const target = safeChild(root, entry.path);
    await mkdir(target, { recursive: true, mode: entry.mode });
    await chmod(target, entry.mode);
  }
  for (const file of decoded.files) {
    const target = safeChild(root, file.path);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, file.data, { flag: "wx", mode: file.mode });
    await chmod(target, file.mode);
  }
  for (const link of decoded.symlinks) {
    const target = safeChild(root, link.path);
    await mkdir(path.dirname(target), { recursive: true });
    await symlink(link.target, target);
  }
}

function workspaceIdentity(command: Pick<EnvironmentAgentCommand, "env_id" | "generation" | "owner_id">): string {
  return createHash("sha256").update(`${command.env_id}\0${command.generation}\0${command.owner_id}`).digest("hex");
}

export function ownerWorkspacePath(
  workspaceBase: string,
  command: Pick<EnvironmentAgentCommand, "env_id" | "generation" | "owner_id">,
): string {
  return path.join(path.resolve(workspaceBase), `owner-${workspaceIdentity(command)}`);
}

function gateIdentity(command: EnvironmentAgentCommand, agentEpoch: number): JobGateIdentity {
  if (command.allocation.kind === "lease") {
    return {
      jobId: `environment:${command.env_id}:${command.execution_id}`,
      leaseId: command.allocation.lease_id,
      epoch: command.allocation.epoch,
    };
  }
  // Internal NET001 gate coordinate only. The authoritative fixed-pool
  // AllocationRef remains {kind, allocation_id}; no allocation epoch exists.
  return {
    jobId: `environment:${command.env_id}:${command.execution_id}`,
    leaseId: `environment-fixed:${command.allocation.allocation_id}`,
    epoch: agentEpoch,
  };
}

function ociResolution(command: EnvironmentAgentCommand, agentEpoch: number): RevisionBackedJobResolution {
  const identity = gateIdentity(command, agentEpoch);
  return {
    consumer: {
      consumer_kind: "job",
      job_id: identity.jobId,
      lease_id: identity.leaseId,
      epoch: identity.epoch,
    },
    revision: {
      revision_id: command.revision.revision_id,
      repository: command.revision.repository,
      manifest_digest: command.revision.manifest_digest,
    },
    platform: command.revision.platform,
  };
}

function environmentOwner(command: EnvironmentAgentCommand): GatedWorkloadOwner {
  return { kind: "environment", envId: command.env_id, ownerId: command.owner_id, generation: command.generation };
}

function trueIdle(teardown: {
  workloadAbsent: boolean;
  holderAbsent: boolean;
  gate: { verified: boolean };
  verified: boolean;
}): EnvironmentTrueIdleProof | null {
  if (!teardown.workloadAbsent || !teardown.holderAbsent || !teardown.gate.verified || !teardown.verified) return null;
  return { owned_descendants_reaped: true, owned_container_reaped: true, gate_torn_down: true };
}

function idleObservation(teardown: {
  workloadAbsent: boolean;
  holderAbsent: boolean;
  gate: { verified: boolean };
}) {
  return {
    owned_descendants_reaped: teardown.workloadAbsent && teardown.holderAbsent,
    owned_container_reaped: teardown.workloadAbsent && teardown.holderAbsent,
    gate_torn_down: teardown.gate.verified,
  };
}

/**
 * Composition-Completion R2 (#220): the ENV003 typed refusal result for a
 * bridged prepare command — the AMBIGUOUS prepare result shape echoing the
 * command fence, so an owner refusal rides the submitted outcome verbatim
 * (the same refusal class as the checkpoint handlers' STALE_FENCE /
 * RESTORE_INSTALL_REFUSED outcomes; the resume orchestrator fail-closes
 * typed on it).
 */
export function environmentPrepareRefusal(
  command: Pick<
    EnvironmentAgentCommand,
    "command_id" | "env_id" | "generation" | "owner_id" | "agent_incarnation_id" | "op_id" | "execution_id" | "allocation"
  >,
  reason: string,
): EnvironmentAgentResult {
  return {
    command_kind: "prepare",
    command_id: command.command_id,
    env_id: command.env_id,
    generation: command.generation,
    owner_id: command.owner_id,
    agent_incarnation_id: command.agent_incarnation_id,
    op_id: command.op_id,
    execution_id: command.execution_id,
    allocation: command.allocation,
    status: "AMBIGUOUS",
    idle: { owned_descendants_reaped: false, owned_container_reaped: false, gate_torn_down: false },
    reason: reason.slice(0, 600),
    evidence_ref: null,
  };
}

export class EnvironmentRunner {
  readonly agentId: string;
  readonly agentEpoch: number;
  readonly incarnationId: string;
  readonly capability: EnvironmentAgentCapability;
  private readonly transport: EnvironmentAgentTransport;
  private readonly oci: EnvironmentOciRuntime;
  private readonly storage: StorageBackend;
  private readonly workspaceBase: string;
  private readonly pollIntervalMs: number;
  private readonly warn: (message: string) => void;
  private readonly supervisor: ExecutionSupervisor;
  private readonly completed = new Map<string, EnvironmentAgentResult>();
  private readonly duplicateDeliveries: EnvironmentDuplicateDeliveryObservation[] = [];
  // CHK002: one registered Save-capture handler; strict deps, no release path.
  private checkpointSaveCapture: {
    capture: CheckpointCapture["capture"];
    put: CheckpointPutAuthority;
  } | null = null;
  // RES002 (Q3-A): one registered restore-install handler; the strict dep is
  // the SEC1-narrowed createCheckpointRestorer port only — no staged-proof
  // minting, release, terminate or GC capability exists here.
  private checkpointRestoreInstall: {
    restorer: CheckpointRestorer;
  } | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private busy = false;
  // T08 F-D04: the in-flight execution's abort fence + drain handshake.
  private currentAbort: AbortController | null = null;
  private readonly drainedWaiters: Array<() => void> = [];
  // Lifecycle-Convergence #5 (#230): per-owner quiescence fence. ENV003 K3/K4
  // scope the single bounded execution lane to the runner ("permits at most
  // one bounded Environment execution at a time"), while the checkpoint/
  // prepare quiescence proof is per-OWNER authority — CHK002 §1.3: the node
  // owner "closes command admission for that owner ... and proves ENV003 true
  // quiescence before any capture read". This map therefore counts the
  // in-flight commands per workspace identity (env_id\0generation\0owner_id)
  // — a command in flight for a different environment never breaks the
  // target environment's quiescence, and the same environment's execute
  // teardown (whose owned execution already reached true idle) no longer
  // false-flags a sequential capture/restore.
  private readonly inFlightOwners = new Map<string, number>();
  // Lifecycle-Convergence #6 (#230): op_id -> workspace identity of the owner
  // root this incarnation successfully prepared (ENV003 K6 materialization
  // ran under that op). The RES002 restore-install reconciliation uses it to
  // prove a non-empty generation-(N+1) target root is this very op's prepared
  // seed (never a foreign tree) before the CHK003 restorer's atomic install.
  private readonly preparedOwnerRoots = new Map<string, string>();

  constructor(deps: EnvironmentRunnerDeps) {
    if (!Number.isInteger(deps.agentEpoch) || deps.agentEpoch < 1) {
      throw new EcfError("validation", "Environment runner agentEpoch must be >= 1");
    }
    this.agentId = deps.agentId;
    this.agentEpoch = deps.agentEpoch;
    this.incarnationId = deps.incarnationId ?? `env-inc-${randomUUID()}`;
    this.transport = deps.transport;
    this.oci = deps.oci;
    this.storage = deps.storage;
    this.workspaceBase = path.resolve(deps.workspaceBase);
    this.capability = deps.capability ?? environmentCapabilityFromOci(deps.oci);
    this.pollIntervalMs = deps.pollIntervalMs ?? 1000;
    this.warn = deps.warn ?? (() => {});
    this.supervisor = deps.supervisor ?? new ExecutionSupervisor({ warn: (m) => this.warn(m) });
  }

  start(): void {
    if (this.timer != null) return;
    const tick = (): void => {
      void this.runOnce().catch((error: unknown) => {
        this.warn(`Environment runner poll failed: ${error instanceof Error ? error.message : String(error)}`);
      });
    };
    tick();
    this.timer = setInterval(tick, this.pollIntervalMs);
  }

  stop(): void {
    if (this.timer == null) return;
    clearInterval(this.timer);
    this.timer = null;
  }

  /** Abort the in-flight execution (reaper/release semantics, §17.3-style). */
  abortCurrent(reason = "environment execution aborted by agent"): void {
    if (this.currentAbort && !this.currentAbort.signal.aborted) {
      this.currentAbort.abort(new Error(reason));
    }
  }

  /**
   * T08 F-D04: stop the poll loops, ABORT the in-flight workload and resolve
   * only once every owner command has settled — including its true-idle
   * teardown. Stop never abandons in-flight work.
   */
  async abortAndDrain(reason = "environment runner drain"): Promise<void> {
    this.stop();
    this.abortCurrent(reason);
    if (this.busy || this.inFlightOwners.size > 0) {
      await new Promise<void>((resolve) => this.drainedWaiters.push(resolve));
    }
  }

  /** True when every owner command has settled (drain handshake state). */
  private idleNow(): boolean {
    return !this.busy && this.inFlightOwners.size === 0;
  }

  private flushDrainedWaiters(): void {
    if (!this.idleNow()) return;
    for (const done of this.drainedWaiters.splice(0)) done();
  }

  async runOnce(): Promise<EnvironmentAgentResultAck | null> {
    if (this.busy) return null;
    this.busy = true;
    try {
      const command = await this.transport.poll({
        agent_id: this.agentId,
        agent_incarnation_id: this.incarnationId,
        capability: this.capability,
      });
      if (command == null) return null;
      const parsed = EnvironmentAgentCommandSchema.parse(command);
      if (parsed.agent_incarnation_id !== this.incarnationId) {
        throw new EcfError("validation", "control plane delivered Environment command for a different incarnation");
      }
      const cached = this.completed.get(parsed.command_id);
      if (cached != null) {
        // ENV003-F07: a redelivered command whose result was already submitted
        // is a bounded duplicate-delivery observation only. The cache never
        // auto-resubmits and the command is never re-executed; the control
        // plane's idempotency query answers duplicates explicitly.
        this.recordDuplicateDelivery(parsed.command_id);
        return null;
      }
      if (!environmentCapabilitySatisfies(this.capability, parsed.required_capability)) {
        throw new EcfError("validation", "Environment command requires an unadvertised capability tuple");
      }
      // Lifecycle-Convergence #5 (#230): publish which OWNER is executing so
      // the checkpoint/prepare quiescence gates scope to the target
      // environment. The mark clears the moment the owned command reaches its
      // terminal local state (execute returns only after the true-idle proof;
      // the subsequent result POST is pure transport and holds no environment
      // resource), so a same-environment execute-teardown -> capture sequence
      // converges deterministically instead of racing the poll-loop unwind.
      const validated = await this.withOwnerInFlight(
        { env_id: parsed.env_id, generation: parsed.generation, owner_id: parsed.owner_id },
        async () => EnvironmentAgentResultSchema.parse(
          parsed.command_kind === "prepare" ? await this.prepare(parsed) : await this.execute(parsed),
        ),
      );
      this.completed.set(parsed.command_id, validated);
      return await this.transport.result(validated);
    } finally {
      this.busy = false;
      this.flushDrainedWaiters();
    }
  }

  /**
   * Explicit duplicate-ack/idempotency query: the result this runner already
   * submitted for a command, if any. This is the ONLY consumer of the
   * completed-result cache — runOnce never resubmits from it.
   */
  submittedResult(commandIdValue: string): EnvironmentAgentResult | null {
    return this.completed.get(commandIdValue) ?? null;
  }

  /** Bounded duplicate-delivery observations, oldest first. */
  listDuplicateDeliveries(): readonly EnvironmentDuplicateDeliveryObservation[] {
    return [...this.duplicateDeliveries];
  }

  private recordDuplicateDelivery(commandIdValue: string): void {
    this.duplicateDeliveries.push({ at: new Date().toISOString(), command_id: commandIdValue });
    while (this.duplicateDeliveries.length > MAX_DUPLICATE_DELIVERY_OBSERVATIONS) {
      this.duplicateDeliveries.shift();
    }
    this.warn(`duplicate-delivery ignored without resubmission: ${commandIdValue}`);
  }

  // Lifecycle-Convergence #5 (#230): the per-owner quiescence gate. CHK002
  // §1.3 closes command admission "for that owner" only — a command in flight
  // for a DIFFERENT environment leaves the target owner's quiescence provable
  // (the gate/workspace/allocation fences are per-environment identities:
  // gateIdentity `environment:<env>:<execution>`, owner-local Workspace Root,
  // exact AllocationRef). True when the TARGET owner itself still has an owner
  // command executing on this runner.
  private ownerCommandInFlight(target: { env_id: string; generation: number; owner_id: string }): boolean {
    return this.inFlightOwners.has(workspaceIdentity(target));
  }

  /**
   * Mark the target owner as executing for the duration of a command body, so
   * genuinely concurrent same-environment commands still observe the exact
   * NOT_QUIESCENT / refusal surfaces. Counted per owner: the bridge loop and
   * the owner poll loop are separate single-flight lanes that can overlap for
   * DIFFERENT owners without clobbering each other's in-flight identity; only
   * the same-owner overlap is a quiescence violation.
   */
  private async withOwnerInFlight<T>(
    target: { env_id: string; generation: number; owner_id: string },
    body: () => Promise<T>,
  ): Promise<T> {
    const key = workspaceIdentity(target);
    this.inFlightOwners.set(key, (this.inFlightOwners.get(key) ?? 0) + 1);
    try {
      return await body();
    } finally {
      const remaining = (this.inFlightOwners.get(key) ?? 1) - 1;
      if (remaining <= 0) this.inFlightOwners.delete(key);
      else this.inFlightOwners.set(key, remaining);
      this.flushDrainedWaiters();
    }
  }

  private recordPreparedOwnerRoot(opId: string, identity: string): void {
    this.preparedOwnerRoots.set(opId, identity);
    while (this.preparedOwnerRoots.size > MAX_PREPARED_OWNER_ROOTS) {
      const oldest = this.preparedOwnerRoots.keys().next().value;
      if (oldest == null) break;
      this.preparedOwnerRoots.delete(oldest);
    }
  }

  private async prepare(command: EnvironmentPrepareCommand): Promise<EnvironmentAgentResult> {
    const workspace = ownerWorkspacePath(this.workspaceBase, command);
    let createdWorkspace = false;
    let prepared: OciGatedPrepared | null = null;
    let idle = { owned_descendants_reaped: false, owned_container_reaped: false, gate_torn_down: false };
    try {
      const resolution = ociResolution(command, this.agentEpoch);
      const support = this.oci.supports(resolution);
      if (!support.supported) throw new EcfError("validation", support.reason);

      await mkdir(this.workspaceBase, { recursive: true });
      await mkdir(workspace, { recursive: false, mode: 0o700 });
      createdWorkspace = true;
      if (command.revision.source.kind === "dockerfile") {
        const bytes = await this.storage.getBytes(command.revision.source.context_ref);
        if (bytes == null) throw new EcfError("not_found", "RT003 workspace source object is unavailable");
        const digest = createHash("sha256").update(bytes).digest("hex");
        const expected = command.revision.source.context_hash.replace(/^sha256:/, "");
        if (digest !== expected) throw new EcfError("validation", "workspace source hash does not match RT003 immutable source identity");
        const decoded = decodeWorkspaceTar(bytes);
        await materializeDecodedWorkspace(workspace, decoded);
      }

      prepared = await this.oci.prepare({
        identity: gateIdentity(command, this.agentEpoch),
        owner: environmentOwner(command),
        spec: command.network,
        intent: command.gate,
        resolution,
        workspace,
      });
      const teardown = await this.oci.teardown(prepared, "environment prepare capability verification");
      idle = idleObservation(teardown);
      const proof = trueIdle(teardown);
      if (proof == null) throw new EcfError("internal", "prepare enforcer verification did not reach verified true idle");
      // Lifecycle-Convergence #6 (#230): remember that THIS incarnation
      // successfully prepared this op's owner root (ENV003 K6 materialization
      // completed under `command.op_id`). The RES002 restore-install seam uses
      // this record to distinguish the op's own prepared seed root from any
      // foreign tree before the CHK003 restorer's atomic install replaces it.
      this.recordPreparedOwnerRoot(command.op_id, workspaceIdentity(command));

      return {
        command_kind: "prepare",
        command_id: command.command_id,
        env_id: command.env_id,
        generation: command.generation,
        owner_id: command.owner_id,
        agent_incarnation_id: command.agent_incarnation_id,
        op_id: command.op_id,
        execution_id: command.execution_id,
        allocation: command.allocation,
        status: "TERMINAL",
        idle: proof,
        prepare: {
          node_id: command.node_id,
          materialization_id: prepared.imageId,
          actual_digest: command.revision.manifest_digest,
          workspace_instance: `workspace-${workspaceIdentity(command)}`,
          capability_id: this.capability.capability_id,
          enforcer_id: command.enforcer_id,
        },
      };
    } catch (error) {
      if (prepared != null) {
        try {
          const teardown = await this.oci.teardown(prepared, "environment prepare failure cleanup");
          idle = idleObservation(teardown);
        } catch {
          idle = { owned_descendants_reaped: false, owned_container_reaped: false, gate_torn_down: false };
        }
      }
      if (createdWorkspace) await rm(workspace, { recursive: true, force: true }).catch(() => undefined);
      return {
        command_kind: "prepare",
        command_id: command.command_id,
        env_id: command.env_id,
        generation: command.generation,
        owner_id: command.owner_id,
        agent_incarnation_id: command.agent_incarnation_id,
        op_id: command.op_id,
        execution_id: command.execution_id,
        allocation: command.allocation,
        status: "AMBIGUOUS",
        idle,
        reason: (error instanceof Error ? error.message : String(error)).slice(0, 600),
        evidence_ref: null,
      };
    }
  }

  // -- CHK002: additive Save-capture handler registration ----------------------
  //
  // Registers the node-side checkpoint_save_capture handler. The strict input
  // admits only the capture codec and the op-scoped put authority — any
  // release/terminate/restore/GC capability key is rejected. Capture resolves
  // the current owner Workspace Root internally (never from the command),
  // runs only while the runner is truly quiescent (no command in flight), and
  // leaves the owner/allocation untouched.

  registerCheckpointSaveCaptureHandler(input: {
    capture?: CheckpointCapture;
    put: CheckpointPutAuthority;
  }): void {
    for (const key of Object.keys(input)) {
      if (key !== "capture" && key !== "put") {
        throw new EcfError("validation", `checkpoint save capture handler rejects unsupported capability key ${JSON.stringify(key)}`);
      }
    }
    if (this.checkpointSaveCapture != null) {
      throw new EcfError("conflict", "checkpoint save capture handler is already registered");
    }
    this.checkpointSaveCapture = {
      capture: (input.capture ?? createCheckpointCapture({})).capture,
      put: input.put,
    };
  }

  async handleCheckpointSaveCapture(raw: unknown): Promise<CheckpointSaveCaptureOutcome> {
    if (this.checkpointSaveCapture == null) {
      throw new EcfError("conflict", "no checkpoint save capture handler is registered");
    }
    const command = CheckpointSaveCaptureCommandSchema.parse(raw);
    if (command.agent_incarnation_id !== this.incarnationId) {
      return { disposition: "STALE_FENCE", detail: "capture command is bound to a different agent incarnation" };
    }
    // Lifecycle-Convergence #5 (#230): per-OWNER quiescence (CHK002 §1.3 —
    // command admission closes "for that owner"). A different environment's
    // command in flight leaves this owner's quiescence provable; the target
    // owner's own command in flight keeps the exact NOT_QUIESCENT refusal.
    if (this.ownerCommandInFlight(command)) {
      return { disposition: "NOT_QUIESCENT", detail: "an owner command is in flight for this environment; true quiescence is unproven" };
    }
    const workspace = ownerWorkspacePath(this.workspaceBase, {
      env_id: command.env_id,
      generation: command.generation,
      owner_id: command.owner_id,
    });
    return await this.withOwnerInFlight(command, () => this.captureCheckpointWorkspace(workspace, command));
  }

  private async captureCheckpointWorkspace(
    workspace: string,
    command: CheckpointSaveCaptureCommand,
  ): Promise<CheckpointSaveCaptureOutcome> {
    const handler = this.checkpointSaveCapture;
    if (handler == null) {
      throw new EcfError("conflict", "no checkpoint save capture handler is registered");
    }
    try {
      await this.assertWorkspaceRootCurrent(workspace);
    } catch (error) {
      return {
        disposition: "STALE_FENCE",
        detail: `owner Workspace Root is not current: ${error instanceof Error ? error.message : String(error)}`.slice(0, 300),
      };
    }
    const result = await handler.capture(workspace, command.limits);
    if (result.kind !== "CAPTURED") return sanitizeOutcome(result);
    const put = await handler.put.putCheckpointObjects({
      tenant: command.tenant,
      op_id: command.op_id,
      checkpoint_id: command.checkpoint_id,
      archive_bytes: result.facts.archive.bytes,
      manifest_bytes: result.facts.manifest_object.bytes,
    });
    // The server-owned storage reference must bind exactly the derived keys.
    if (!put.archive_key.startsWith(command.storage.op_prefix) || !put.manifest_key.startsWith(command.storage.op_prefix)) {
      return { disposition: "STALE_FENCE", detail: "put keys escaped the server-owned op prefix" };
    }
    if (
      put.backing.expected_archive_sha256 !== result.facts.archive.sha256 ||
      put.backing.expected_manifest_sha256 !== result.facts.manifest_object.sha256
    ) {
      return { disposition: "IO_FAILURE", path: null, detail: "verified backing does not match the captured facts" };
    }
    return {
      disposition: "CAPTURED",
      checkpoint_id: command.checkpoint_id,
      manifest_identity_sha256: result.facts.identity_sha256,
      entry_count: result.facts.entry_count,
      archive: { sha256: result.facts.archive.sha256, size_bytes: result.facts.archive.size_bytes },
      manifest_object: { sha256: result.facts.manifest_object.sha256, size_bytes: result.facts.manifest_object.size_bytes },
      archive_object_ref: put.archive_object_ref,
      manifest_object_ref: put.manifest_object_ref,
      backing: put.backing,
    };
  }

  // -- RES002: additive checkpoint_restore_install handler registration --------
  //
  // Registers the node-side restore-install handler. The strict input admits
  // ONLY the SEC1-narrowed createCheckpointRestorer port — any other
  // capability key (staged-proof minting, release/terminate/GC authority) is
  // rejected (SEC1: the staged helpers are package-internal and unauthorized
  // for RES002). Restore runs only while the runner is truly quiescent (no
  // owner command in flight), installs into the fresh generation-(N+1) owner
  // Workspace Root via the restorer's atomic same-filesystem install, and
  // returns the typed CheckpointRestoreOutcome verbatim (RES002-local
  // refusals carry the distinct RESTORE_INSTALL_REFUSED class).

  registerCheckpointRestoreInstallHandler(input: {
    restorer: CheckpointRestorer;
  }): void {
    for (const key of Object.keys(input)) {
      if (key !== "restorer") {
        throw new EcfError("validation", `checkpoint restore install handler rejects unsupported capability key ${JSON.stringify(key)}`);
      }
    }
    if (this.checkpointRestoreInstall != null) {
      throw new EcfError("conflict", "checkpoint restore install handler is already registered");
    }
    if (input.restorer == null || typeof input.restorer.restore !== "function") {
      throw new EcfError("validation", "checkpoint restore install handler requires the createCheckpointRestorer port");
    }
    this.checkpointRestoreInstall = { restorer: input.restorer };
  }

  async handleCheckpointRestoreInstall(raw: unknown): Promise<CheckpointRestoreInstallOutcome> {
    if (this.checkpointRestoreInstall == null) {
      throw new EcfError("conflict", "no checkpoint restore install handler is registered");
    }
    const command = CheckpointRestoreInstallCommandSchema.parse(raw);
    if (command.agent_incarnation_id !== this.incarnationId) {
      return { status: "RESTORE_INSTALL_REFUSED", reason: "restore command is bound to a different agent incarnation" };
    }
    // Lifecycle-Convergence #5 (#230): per-OWNER quiescence (RES002 Q3-A
    // mirrors the CHK002 §1.3 owner-scoped admission closure; ENV003 §6 —
    // cleanup and fences release only what "that Environment command" owns).
    if (this.ownerCommandInFlight(command)) {
      return { status: "RESTORE_INSTALL_REFUSED", reason: "an owner command is in flight for this environment; true quiescence is unproven" };
    }
    // RES002 never restores through a null reference: absence is detected
    // pre-claim by the control plane (Q1-A) and a null-ref command is refused
    // at this seam (DC-K2-null-ref-never-restored).
    if (command.request.current_ref == null) {
      return { status: "RESTORE_INSTALL_REFUSED", reason: "restore command carries a null current reference" };
    }
    const targetRoot = ownerWorkspacePath(this.workspaceBase, {
      env_id: command.env_id,
      generation: command.generation,
      owner_id: command.owner_id,
    });
    return await this.withOwnerInFlight(command, () => this.installCheckpointIntoFreshOwnerRoot(targetRoot, command));
  }

  /**
   * Lifecycle-Convergence #6 (#230): the RES002/ENV003 fresh-root
   * reconciliation. RES002 EXECUTION_CONTRACT §2.4 sequences the resume
   * prepare ("exact revision materialization ... fresh empty/new owner
   * Workspace Root" — ENV003 K6 materializes the dockerfile seed into the
   * generation-(N+1) root, per the RES002 IMPLEMENTATION_MAP's unchanged
   * prepare anchors :573-581) BEFORE §2.5's restore into "the fresh owner
   * root", and CHK003's SEC1 restorer installs by atomic same-filesystem
   * rename into a target that must NOT already exist. The two compose by
   * REPLACING this op's own prepared seed root with the pinned checkpoint
   * tree: the prepared root is deterministic revision content this
   * incarnation materialized under the same RESUME op (recorded at prepare
   * success), and the generation-(N+1) owner identity is unique to this op
   * (RES002-K4: new generation > every previous generation; fresh owner), so
   * no earlier command can have written there. A non-empty root that is NOT
   * this incarnation's recorded prepare output for this exact op keeps the
   * frozen typed refusal — never overwritten, never guessed.
   */
  private async installCheckpointIntoFreshOwnerRoot(
    targetRoot: string,
    command: CheckpointRestoreInstallCommand,
  ): Promise<CheckpointRestoreInstallOutcome> {
    const restorer = this.checkpointRestoreInstall;
    if (restorer == null) {
      throw new EcfError("conflict", "no checkpoint restore install handler is registered");
    }
    let targetState: "absent" | "empty" | "nonempty";
    try {
      targetState = await this.probeRestoreTarget(targetRoot);
    } catch (error) {
      return {
        status: "RESTORE_INSTALL_REFUSED",
        reason: `restore target is not a fresh owner root: ${error instanceof Error ? error.message : String(error)}`.slice(0, 300),
      };
    }
    if (targetState === "nonempty") {
      // #6 reconciliation: a NON-empty root is acceptable only when it is
      // provably this op's own prepared seed (this incarnation completed a
      // successful prepare for the same op id AND the same owner identity).
      // Any foreign tree keeps the frozen typed refusal — never overwritten.
      const preparedIdentity = this.preparedOwnerRoots.get(command.op_id);
      const ownPreparedSeed = preparedIdentity != null && preparedIdentity === workspaceIdentity({
        env_id: command.env_id,
        generation: command.generation,
        owner_id: command.owner_id,
      });
      if (!ownPreparedSeed) {
        return {
          status: "RESTORE_INSTALL_REFUSED",
          reason: "restore target is not a fresh (empty) owner root",
        };
      }
    }
    if (targetState !== "absent") {
      // The SEC1 restorer requires a non-existing install target: the prepared
      // owner root (prebuilt prepare's fresh-empty workspace, or the #6
      // reconciliation's proven own seed root) is removed so the checkpoint
      // tree installs atomically into the exact owner path.
      try {
        await rm(targetRoot, { recursive: true, force: true });
      } catch (error) {
        return {
          status: "RESTORE_INSTALL_REFUSED",
          reason: `prepared restore target could not be cleared for the atomic install: ${
            error instanceof Error ? error.message : String(error)
          }`.slice(0, 300),
        };
      }
    }
    // The restorer's stagingParent must be this workspace base (targetRoot is
    // its direct child); composition (WIR001/tests) constructs
    // createCheckpointRestorer with stagingParent = workspaceBase. A
    // misconfigured staging parent surfaces as the restorer's TypeError.
    const outcome: CheckpointRestoreOutcome = await restorer.restorer.restore({
      ...command.request,
      descriptor: command.descriptor,
      targetRoot,
      runtimeLimits: command.runtime_limits,
    });
    return outcome;
  }

  /** "absent" | "empty" | "nonempty"; throws for a non-real-directory target. */
  private async probeRestoreTarget(targetRoot: string): Promise<"absent" | "empty" | "nonempty"> {
    try {
      const rootStat = await lstat(targetRoot);
      if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
        throw new EcfError("validation", "restore target exists and is not a real directory");
      }
      const entries = await readdir(targetRoot);
      return entries.length === 0 ? "empty" : "nonempty";
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return "absent";
      throw error;
    }
  }

  // -- Composition-Completion R2 (#220): additive environment prepare handler ----
  //
  // The bridged RESUME resume-prepare command routes to the OWNER prepare
  // semantics UNCHANGED: the private prepare() below (revision
  // materialization + fresh owner Workspace Root + gated-OCI capability
  // verification + true-idle proof) runs verbatim. The fences mirror the
  // runner's own poll loop and the checkpoint owner handlers: incarnation
  // identity, owner-loop quiescence and the advertised capability tuple; a
  // refusal returns the typed ENV003 AMBIGUOUS prepare result so it rides
  // the submitted outcome (never a hang, never a swallow). Only a
  // schema-invalid command or a foreign command kind throws typed.

  async handleEnvironmentPrepare(raw: unknown): Promise<EnvironmentAgentResult> {
    const command = EnvironmentAgentCommandSchema.parse(raw);
    if (command.command_kind !== "prepare") {
      throw new EcfError("validation", "environment prepare handler requires a prepare command");
    }
    if (command.agent_incarnation_id !== this.incarnationId) {
      return environmentPrepareRefusal(command, "prepare command is bound to a different agent incarnation");
    }
    // Lifecycle-Convergence #5 (#230): per-OWNER quiescence (the R2 mirror of
    // the CHK002 §1.3 owner-scoped admission closure; ENV003 §6 fences own
    // only what "that Environment command" owns).
    if (this.ownerCommandInFlight(command)) {
      return environmentPrepareRefusal(command, "an owner command is in flight for this environment; prepare quiescence is unproven");
    }
    if (!environmentCapabilitySatisfies(this.capability, command.required_capability)) {
      return environmentPrepareRefusal(command, "Environment command requires an unadvertised capability tuple");
    }
    return await this.withOwnerInFlight(command, () => this.prepare(command));
  }

  private async assertWorkspaceRootCurrent(workspace: string): Promise<void> {
    const rootStat = await lstat(workspace);
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
      throw new EcfError("validation", "Environment owner Workspace Root is not a real directory");
    }
    const [baseReal, workspaceReal] = await Promise.all([realpath(this.workspaceBase), realpath(workspace)]);
    const rel = path.relative(baseReal, workspaceReal);
    if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) {
      throw new EcfError("validation", "Environment owner Workspace Root escaped configured workspace base");
    }
  }

  /**
   * T08 F-D01/F-D02: the Environment EXECUTION lane runs through the shared
   * ExecutionSupervisor — the same prepare → (watchdog handoff) → monitored
   * launch → abort-drain → verified-teardown → collection → terminal ladder
   * the Job lanes use. Gated Environment executions therefore get
   * Job-equivalent budget/counter/heartbeat monitoring: a monitor tick error,
   * a budget TERMINATE, a failed-closed outcome or a dead watchdog aborts the
   * in-flight workload and yields an AMBIGUOUS result after the verified
   * true-idle teardown (never TERMINAL on a fail-closed path).
   */
  private async execute(command: EnvironmentExecuteCommand): Promise<EnvironmentAgentResult> {
    const workspace = ownerWorkspacePath(this.workspaceBase, command);
    const stdout = new BoundedText();
    const stderr = new BoundedText();
    let prepared: OciGatedPrepared | null = null;
    let lastTeardown: Awaited<ReturnType<EnvironmentOciRuntime["teardown"]>> | null = null;
    let stdoutRef: string | null = null;
    let stderrRef: string | null = null;
    const identity = gateIdentity(command, this.agentEpoch);

    try {
      if (command.v06_service_id != null &&
          (command.allocation.kind !== "lease" ||
           this.transport.publishV06ServiceRunning == null)) {
        throw new EcfError("validation", "Service execution requires a supported Agent transport");
      }
      await this.assertWorkspaceRootCurrent(workspace);
      const result = await this.supervisor.run<OciGatedPrepared, EnvironmentAgentResult>({
        name: `environment:${command.env_id}:${command.execution_id}`,
        prepare: async () => {
          const resolution = ociResolution(command, this.agentEpoch);
          const support = this.oci.supports(resolution);
          if (!support.supported) throw new EcfError("validation", support.reason);
          const p = await this.oci.prepare({
            identity,
            owner: environmentOwner(command),
            spec: command.network,
            intent: command.gate,
            resolution,
            workspace,
          });
          prepared = p;
          return p;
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
          jobId: identity.jobId,
          netnsName: p.gate.binding.netnsName,
          vethHost: p.gate.binding.vethHost,
          netnsPid: p.target.namespacePid,
        }),
        launch: async (p, { signal }) => this.oci.launch(p, {
          command: command.execution.command,
          env: command.execution.env,
          workdir: command.execution.workdir ?? null,
          timeoutSeconds: command.execution.timeout_seconds,
          abortSignal: signal,
          onStdout: (chunk) => stdout.append(chunk),
          onStderr: (chunk) => stderr.append(chunk),
          ...(command.v06_service_id != null &&
              command.allocation.kind === "lease" &&
              this.transport.publishV06ServiceRunning != null ? {
            v06ServiceRunning: {
              service_id: command.v06_service_id,
              execution_id: command.execution_id,
              lease_id: command.allocation.lease_id,
              epoch: command.allocation.epoch,
              agent_incarnation_id: command.agent_incarnation_id,
              publishVerified: (proof: V06AgentRunningProof) =>
                this.transport.publishV06ServiceRunning!(proof),
            },
          } : {}),
        }),
        teardown: async (p, phase, runResult): Promise<SupervisedTeardownResult> => {
          const td = await this.oci.teardown(
            p,
            phase === "terminal" && runResult != null && !runResult.aborted
              ? "environment command terminal"
              : "environment command failed",
          );
          lastTeardown = td;
          return {
            verified: td.verified,
            describe: () =>
              `workloadAbsent=${td.workloadAbsent}, gate=${td.gate.method}/verified=${td.gate.verified}, holderAbsent=${td.holderAbsent}`,
          };
        },
        collect: async () => {
          const prefix = `environments/${workspaceIdentity(command)}/executions/${command.execution_id}`;
          stdoutRef = `${prefix}/stdout.txt`;
          stderrRef = `${prefix}/stderr.txt`;
          await this.storage.put(stdoutRef, Buffer.from(stdout.text(), "utf8"), "text/plain; charset=utf-8");
          await this.storage.put(stderrRef, Buffer.from(stderr.text(), "utf8"), "text/plain; charset=utf-8");
        },
        terminal: async (_p, runResult, outcome) => {
          // Fail-closed paths are NEVER TERMINAL: monitor violations and
          // drain/abort requests surface as AMBIGUOUS with verified idle facts.
          if (outcome.monitorViolation != null) {
            throw new EcfError("validation", `environment execution failed closed: ${outcome.monitorViolation}`);
          }
          if (runResult.aborted) {
            throw new EcfError("validation", `execution aborted before natural completion (drain/abort): ${runResult.signal ?? "abort requested"}`);
          }
          const proof = lastTeardown != null ? trueIdle(lastTeardown) : null;
          if (proof == null) {
            throw new EcfError("internal", "owned workload/container/gate true idle was not positively verified");
          }
          return {
            command_kind: "execute",
            command_id: command.command_id,
            env_id: command.env_id,
            generation: command.generation,
            owner_id: command.owner_id,
            agent_incarnation_id: command.agent_incarnation_id,
            op_id: command.op_id,
            execution_id: command.execution_id,
            allocation: command.allocation,
            status: "TERMINAL",
            idle: proof,
            outcome: { exit_code: runResult?.exitCode ?? null, stdout_ref: stdoutRef, stderr_ref: stderrRef },
          };
        },
      }, {
        // The lane's abort fence (abortAndDrain/abortCurrent) drives the
        // supervisor's launch signal.
        onAbortController: (controller) => {
          this.currentAbort = controller;
        },
      });
      return result;
    } catch (error) {
      const idle = lastTeardown != null ? idleObservation(lastTeardown) : undefined;
      return this.executeAmbiguous(command, this.executionFailurePrefix(error), error, stdoutRef, stderrRef, idle);
    } finally {
      this.currentAbort = null;
    }
  }
  /**
   * Preserves the ENV003 AMBIGUOUS reason taxonomy through the supervised
   * phases: the prefix names the phase where the execution left the
   * well-understood path (prepare / launch+cleanup / true-idle / persistence).
   */
  private executionFailurePrefix(error: unknown): string {
    if (!(error instanceof SupervisedExecutionFailure)) {
      // Raw prepare-stage refusals (service transport check, workspace root
      // currentness, capability) never produced a prepared handle.
      return "gated OCI prepare did not yield a teardown handle";
    }
    const td = error.teardownResult;
    switch (error.phase) {
      case "launch":
        if (td == null) return "gated OCI teardown threw before true-idle proof";
        return td.verified
          ? "execution failed with cleanup verified but process outcome was not returned"
          : "owned workload/container/gate true idle was not positively verified";
      case "teardown":
        return td == null
          ? "gated OCI teardown threw before true-idle proof"
          : "owned workload/container/gate true idle was not positively verified";
      case "collect":
        return "private output persistence failed after execution";
      default:
        // watchdog / terminal: the fail-closed message itself is the reason.
        return error.message;
    }
  }

  private executeAmbiguous(
    command: EnvironmentExecuteCommand,
    prefix: string,
    error: unknown,
    stdoutRef: string | null,
    stderrRef: string | null,
    idle: { owned_descendants_reaped: boolean; owned_container_reaped: boolean; gate_torn_down: boolean } = {
      owned_descendants_reaped: false, owned_container_reaped: false, gate_torn_down: false,
    },
  ): EnvironmentAgentResult {
    const detail = error == null ? prefix : `${prefix}: ${error instanceof Error ? error.message : String(error)}`;
    return {
      command_kind: "execute",
      command_id: command.command_id,
      env_id: command.env_id,
      generation: command.generation,
      owner_id: command.owner_id,
      agent_incarnation_id: command.agent_incarnation_id,
      op_id: command.op_id,
      execution_id: command.execution_id,
      allocation: command.allocation,
      status: "AMBIGUOUS",
      idle,
      reason: detail.slice(0, 600),
      evidence_ref: null,
      outcome: { exit_code: null, stdout_ref: stdoutRef, stderr_ref: stderrRef },
    };
  }
}
