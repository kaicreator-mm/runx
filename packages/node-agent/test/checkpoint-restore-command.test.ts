/**
 * RES002 node-side checkpoint_restore_install seam oracles (Q3-A S3) plus the
 * structural replacement tuple (RES002-P2, Q6 boundary).
 *
 * The handler under test invokes ONLY the SEC1-narrowed createCheckpointRestorer
 * chain (never the package-internal staged-proof helpers). The P2 structural
 * tuple proves the Q6 worker boundary: two disjoint node-agent worker
 * identities (own agent id, own incarnation, own workspace base — no shared
 * filesystem path between worker roots) exchanging checkpoint objects ONLY
 * through the storage backend. Gated by RUNX_RES002_REAL_LINUX=1 +
 * RUNX_RES002_REPLACEMENT_TUPLE=1 (run in the WSL2 tuple; a same-kernel run
 * records RES002_REPLACEMENT_CROSS_MACHINE=NOT_CLAIMED explicitly).
 */
import { createHash } from "node:crypto";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  EcfError,
  EnvironmentCapabilityDescriptorSchema,
  ManifestDigestSchema,
  NetworkSpecSchema,
} from "@ecf/contracts";
import type { StorageBackend, StorageObjectMeta } from "@ecf/contracts";
import type {
  EnvironmentAgentCommand,
  EnvironmentAgentPollRequest,
  EnvironmentAgentResult,
  EnvironmentAgentResultAck,
} from "../../contracts/src/environment-command.ts";
import { CheckpointRestoreInstallCommandSchema } from "../src/checkpoint-restore-command.ts";
import type { CheckpointRestoreInstallCommand, CheckpointRestoreInstallOutcome } from "../src/checkpoint-restore-command.ts";
import { createCheckpointCapture } from "../src/checkpoint-capture.ts";
import type { CheckpointPutAuthority } from "../src/checkpoint-capture.ts";
import { createCheckpointRestorer } from "../src/checkpoint-restore.ts";
import type { CheckpointRestoreDeps, CheckpointRestoreInput } from "../src/checkpoint-restore.ts";
import { EnvironmentRunner, ownerWorkspacePath } from "../src/environment-runner.ts";
import type {
  EnvironmentAgentTransport,
  EnvironmentOciRuntime,
} from "../src/environment-runner.ts";
import type {
  GatedOciSupportVerdict,
  OciGatedLaunchPolicy,
  OciGatedPrepared,
  OciGatedPrepareRequest,
  OciGatedTeardownResult,
  RevisionBackedJobResolution,
} from "../src/oci-gated-runtime.ts";
import type { RunResult } from "../src/runtime.ts";

function hash(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

const DIGEST = `sha256:${"a".repeat(64)}`;
const LIMITS = { max_entries: 100, max_file_bytes: 1024 * 1024, max_total_file_bytes: 4 * 1024 * 1024 };
const FILE_BYTES = Buffer.from([0, 1, 2, 3, 255, 10]);

class MemoryStorage implements StorageBackend {
  readonly scheme = "mem" as const;
  readonly objects = new Map<string, Uint8Array>();
  puts = 0;
  gets = 0;

  async put(key: string, data: Uint8Array | AsyncIterable<Uint8Array>): Promise<StorageObjectMeta> {
    this.puts += 1;
    let bytes: Uint8Array;
    if (data instanceof Uint8Array) bytes = data;
    else {
      const chunks: Uint8Array[] = [];
      for await (const chunk of data) chunks.push(chunk);
      bytes = Buffer.concat(chunks);
    }
    this.objects.set(key, bytes);
    return { size_bytes: bytes.byteLength };
  }
  async getBytes(key: string): Promise<Uint8Array | undefined> {
    this.gets += 1;
    return this.objects.get(key);
  }
  async head(key: string): Promise<StorageObjectMeta | undefined> {
    const bytes = this.objects.get(key);
    return bytes === undefined ? undefined : { size_bytes: bytes.byteLength };
  }
  async delete(_key: string): Promise<void> { /* not needed here */ }
  async list(_prefix: string): Promise<string[]> { return []; }
  async getSignedUrl(): Promise<string | undefined> { return undefined; }
}

class FakeOci implements EnvironmentOciRuntime {
  prepareCalls: OciGatedPrepareRequest[] = [];
  launchCalls = 0;
  teardownCalls = 0;

  capabilityDescriptor() {
    return EnvironmentCapabilityDescriptorSchema.parse({
      protocol: "runx-environment",
      protocol_version: "1",
      workspace_contract_version: "0.4.0-workspace-r1",
      tuples: [{ platform: "linux/amd64", network_enforcer: "n001-netns-nft", oci_runtime: "net001-gated-oci" }],
    });
  }
  supports(_resolution: RevisionBackedJobResolution): GatedOciSupportVerdict { return { supported: true }; }
  async prepare(req: OciGatedPrepareRequest): Promise<OciGatedPrepared> {
    this.prepareCalls.push(req);
    return {
      owner: req.owner,
      target: {
        holderContainerId: "holder-fake",
        namespacePid: 1234,
        namespaceInode: 5678,
        owner: req.owner,
      },
      holderName: "holder",
      workloadName: "workload",
      workloadContainerId: "workload-id",
      workspaceRoot: req.workspace,
      imageRef: `${req.resolution.revision.repository}@${req.resolution.revision.manifest_digest}`,
      imageId: "sha256:image-fake",
      cacheHit: false,
      gate: {} as OciGatedPrepared["gate"],
    };
  }
  async launch(_prepared: OciGatedPrepared, policy: OciGatedLaunchPolicy): Promise<RunResult> {
    this.launchCalls += 1;
    policy.onStdout("hello\n");
    return { exitCode: 0, timedOut: false };
  }
  async teardown(_prepared: OciGatedPrepared, _reason: string): Promise<OciGatedTeardownResult> {
    this.teardownCalls += 1;
    return {
      workloadAbsent: true,
      holderAbsent: true,
      gate: { verified: true } as OciGatedTeardownResult["gate"],
      verified: true,
    };
  }
}

class QueueTransport implements EnvironmentAgentTransport {
  readonly requests: EnvironmentAgentPollRequest[] = [];
  readonly results: EnvironmentAgentResult[] = [];
  private readonly queue: EnvironmentAgentCommand[];
  constructor(commands: EnvironmentAgentCommand[]) { this.queue = [...commands]; }
  async poll(request: EnvironmentAgentPollRequest): Promise<EnvironmentAgentCommand | null> {
    this.requests.push(request);
    return this.queue.shift() ?? null;
  }
  async result(result: EnvironmentAgentResult): Promise<EnvironmentAgentResultAck> {
    this.results.push(result);
    return { ack: true, disposition: "accepted", reason: null };
  }
}


function prepareCommand(incarnation: string, envId: string, generation: number, ownerId: string, source: { kind: "prebuilt" } | { kind: "dockerfile"; context_ref: string; context_hash: string }): EnvironmentAgentCommand {
  return {
    command_kind: "prepare",
    command_id: `prepare-${ownerId}`,
    env_id: envId,
    generation,
    owner_id: ownerId,
    agent_incarnation_id: incarnation,
    op_id: `op-res002-${ownerId}`,
    execution_id: `execution-${ownerId}`,
    allocation: { kind: "fixed_pool", allocation_id: `alloc-${ownerId}` },
    required_capability: {
      protocol: "runx-environment" as const,
      protocol_version: "1" as const,
      workspace_contract_version: "0.4.0-workspace-r1",
      checkpoint_contract_version: "0.4.0-chk001-r1" as const,
      platform: "linux/amd64",
      network_enforcer: "n001-netns-nft" as const,
      oci_runtime: "net001-gated-oci" as const,
    },
    revision: {
      revision_id: "runtime-res002",
      repository: "registry.example.test/res002",
      manifest_digest: DIGEST,
      platform: "linux/amd64",
      source,
    },
    network: NetworkSpecSchema.parse({}),
    gate: {
      topology: { seq: 1, resolverIps: ["10.0.0.2"], proxyEndpoints: [], internalCidrs: [], metadataEndpoints: [] },
      enforcer: { enforcerId: "env003-enforcer", enforcerRevision: "n001-r1", heartbeatTimeoutMs: 3000 },
    },
    node_id: "node-res002",
    enforcer_id: "env003-enforcer",
  };
}

const RUNTIME_REVISION = {
  contract_version: "0.4.0-rt001-r1",
  revision_id: "runtime-res002",
  tenant: "tenant-res002",
  visibility: "tenant",
  source_kind: "prebuilt",
  source_id: null,
  build_id: null,
  prebuilt_index: "example.invalid/runx/runtime:fixed",
  platform: "linux/amd64",
  repository: "registry.example.test/res002",
  manifest_digest: DIGEST,
  manifest_media_type: "application/vnd.oci.image.manifest.v1+json",
  config_image_id: null,
  requirements: { kernel_min: null, libc: null },
  provenance_ref: null,
  evidence_ref: null,
  created_at: "2026-10-05T00:00:00Z",
  state: "READY",
  publication: { complete: true, platform_verified: true, verified_at: "2026-10-05T00:00:00Z" },
  build_token: "build-token",
  input_fingerprint: "input-fingerprint",
  error: null,
};

function buildRestorer(storage: StorageBackend, stagingParent: string) {
  const deps: CheckpointRestoreDeps = {
    storage: {
      getBytes: (key) => storage.getBytes(key),
      head: (key) => storage.head(key),
    },
    resolveRuntimeRevision: async () => RUNTIME_REVISION as never,
    limits: { policy: LIMITS, worker: LIMITS },
    stagingParent,
  };
  return createCheckpointRestorer(deps);
}

function restoreCommand(input: {
  incarnation: string;
  envId: string;
  generation: number;
  ownerId: string;
  descriptor: unknown;
  checkpointRevision: number;
  /** Lifecycle-Convergence #6 (#230): override linking the restore to a specific op (the resume prepare op id). */
  opId?: string;
}): CheckpointRestoreInstallCommand {
  const descriptor = CheckpointRestoreInstallCommandSchema.shape.descriptor.parse(input.descriptor);
  return CheckpointRestoreInstallCommandSchema.parse({
    command_kind: "checkpoint_restore_install",
    command_id: `restore-${input.ownerId}`,
    tenant: "tenant-res002",
    env_id: input.envId,
    generation: input.generation,
    owner_id: input.ownerId,
    agent_incarnation_id: input.incarnation,
    op_id: input.opId ?? `op-resume-${input.ownerId}`,
    operation_token: "env-token-fixture",
    allocation: { kind: "fixed_pool", allocation_id: `alloc-${input.ownerId}` },
    checkpoint_id: descriptor.checkpoint_id,
    checkpoint_revision: input.checkpointRevision,
    descriptor,
    request: {
      tenant: "tenant-res002",
      env_id: input.envId,
      current_ref: { checkpoint_id: descriptor.checkpoint_id, checkpoint_revision: input.checkpointRevision },
      workspace_contract_version: "0.4.0-workspace-r1",
      runtime_revision_id: "runtime-res002",
      runtime_platform: "linux/amd64",
      runtime_manifest_digest: DIGEST,
    },
    runtime_limits: LIMITS,
  });
}

function rootOfWorkspace(base: string, envId: string, generation: number, ownerId: string): string {
  return ownerWorkspacePath(base, { env_id: envId, generation, owner_id: ownerId });
}


// --- minimal ustar builder (CHK003 test-harness precedent) -------------------

interface TarEntry {
  path: string;
  kind: "file" | "directory" | "symlink";
  mode?: number;
  bytes?: Uint8Array;
  target?: string;
}

function writeAscii(block: Buffer, offset: number, length: number, value: string): void {
  block.fill(0, offset, offset + length);
  block.write(value, offset, Math.min(length, Buffer.byteLength(value)), "utf8");
}

function writeOctal(block: Buffer, offset: number, length: number, value: number): void {
  const raw = value.toString(8).padStart(length - 1, "0").slice(-(length - 1));
  writeAscii(block, offset, length, raw + " ");
}

function tar(entries: TarEntry[]): Uint8Array {
  const chunks: Buffer[] = [];
  for (const entry of entries) {
    const body = Buffer.from(entry.bytes ?? []);
    const header = Buffer.alloc(512);
    writeAscii(header, 0, 100, entry.path + (entry.kind === "directory" && !entry.path.endsWith("/") ? "/" : ""));
    writeOctal(header, 100, 8, entry.mode ?? (entry.kind === "directory" ? 0o755 : 0o644));
    writeOctal(header, 108, 8, 0);
    writeOctal(header, 116, 8, 0);
    writeOctal(header, 124, 12, entry.kind === "file" ? body.length : 0);
    writeOctal(header, 136, 12, 0);
    header.fill(0x20, 148, 156);
    header[156] = entry.kind === "file" ? 0x30 : entry.kind === "directory" ? 0x35 : 0x32;
    if (entry.target) writeAscii(header, 157, 100, entry.target);
    writeAscii(header, 257, 6, "ustar");
    writeAscii(header, 263, 2, "00");
    let checksum = 0;
    for (const byte of header) checksum += byte;
    header.write(checksum.toString(8).padStart(6, "0"), 148, 6, "ascii");
    header[154] = 0;
    header[155] = 0x20;
    chunks.push(header);
    if (body.length > 0) {
      chunks.push(body);
      const padding = (512 - (body.length % 512)) % 512;
      if (padding) chunks.push(Buffer.alloc(padding));
    }
  }
  chunks.push(Buffer.alloc(1024));
  return Buffer.concat(chunks);
}

// ---------------------------------------------------------------------------
// S3 handler oracles (ungated; portable).
// ---------------------------------------------------------------------------

describe("RES002 node restore-install handler (Q3-A S3)", () => {
  it("RES002-DC-MN-restore-through-non-chain: registration rejects extra capability keys and a non-restorer port (strict deps)", async () => {
    const base = await mkdtemp(path.join(os.tmpdir(), "res002-s3-nonchain-"));
    try {
      const runner = new EnvironmentRunner({
        agentId: "agent-b", agentEpoch: 1, incarnationId: "inc-b",
        transport: new QueueTransport([]), oci: new FakeOci(), storage: new MemoryStorage(), workspaceBase: base,
      });
      expect(() => runner.registerCheckpointRestoreInstallHandler({
        restorer: buildRestorer(new MemoryStorage(), base),
        stagedProofMint: (() => {}) as never,
      } as never)).toThrow(EcfError);
      expect(() => runner.registerCheckpointRestoreInstallHandler({
        restorer: { mintStagedProof: () => true } as never,
      })).toThrow(EcfError);
      expect(() => runner.registerCheckpointRestoreInstallHandler({
        restorer: null as never,
      })).toThrow(EcfError);
      // one-time registration
      runner.registerCheckpointRestoreInstallHandler({ restorer: buildRestorer(new MemoryStorage(), base) });
      expect(() => runner.registerCheckpointRestoreInstallHandler({ restorer: buildRestorer(new MemoryStorage(), base) })).toThrow(EcfError);
    } finally {
      await rm(base, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it("RES002-S3 refusals: unregistered throws; wrong incarnation and null current_ref are typed refusals (the restorer never sees a null ref)", async () => {
    const base = await mkdtemp(path.join(os.tmpdir(), "res002-s3-refusals-"));
    try {
      const runner = new EnvironmentRunner({
        agentId: "agent-b", agentEpoch: 1, incarnationId: "inc-b",
        transport: new QueueTransport([]), oci: new FakeOci(), storage: new MemoryStorage(), workspaceBase: base,
      });
      await expect(runner.handleCheckpointRestoreInstall({})).rejects.toThrow(EcfError);
      runner.registerCheckpointRestoreInstallHandler({ restorer: buildRestorer(new MemoryStorage(), base) });
      const descriptor = {
        contract_version: "0.4.0-chk001-r1",
        checkpoint_id: "checkpoint-fixture",
        tenant: "tenant-res002",
        env_id: "env-res002",
        checkpoint_revision: 1,
        workspace_contract_version: "0.4.0-workspace-r1",
        runtime: { revision_id: "runtime-res002", platform: "linux/amd64", manifest_digest: DIGEST },
        archive: { sha256: hash(Buffer.from("a")), size_bytes: 1, object_ref: { storage_key: "archive", version_id: null } },
        manifest: { sha256: hash(Buffer.from("m")), size_bytes: 1, entry_count: 1, object_ref: { storage_key: "manifest", version_id: null } },
        produced_by: { op_id: "op-1", owner_id: "owner-a", generation: 1, state_version: 0 },
        committed_at: "2026-10-05T00:00:00Z",
      };
      const wrongIncarnation = restoreCommand({
        incarnation: "inc-other", envId: "env-res002", generation: 2, ownerId: "owner-b",
        descriptor, checkpointRevision: 1,
      });
      const refused = await runner.handleCheckpointRestoreInstall(wrongIncarnation);
      expect(refused).toMatchObject({ status: "RESTORE_INSTALL_REFUSED" });
      // DC-K2-null-ref-never-restored: a null current_ref is refused at the
      // seam — the restorer is never constructed with a null ref.
      const nullRef = CheckpointRestoreInstallCommandSchema.parse({
        ...wrongIncarnation,
        agent_incarnation_id: "inc-b",
        request: { ...(wrongIncarnation as { request: object }).request, current_ref: null },
      });
      const nullRefused = await runner.handleCheckpointRestoreInstall(nullRef) as CheckpointRestoreInstallOutcome;
      expect(nullRefused).toMatchObject({ status: "RESTORE_INSTALL_REFUSED" });
    } finally {
      await rm(base, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it("RES002-S3 quiescence (LIFE #5 rescope): an owner command in flight for the SAME environment refuses the restore install", async () => {
    const base = await mkdtemp(path.join(os.tmpdir(), "res002-s3-busy-"));
    try {
      // Lifecycle-Convergence #5 (#230): the quiescence gate is scoped to the
      // TARGET owner (CHK002 §1.3 owner-scoped admission closure). A genuine
      // same-owner prepare command (env-res002 generation 2 owner-b) executes
      // on the owner poll loop, blocked inside oci.prepare.
      let release: (() => void) | undefined;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      const oci = new FakeOci();
      const realPrepare = oci.prepare.bind(oci);
      oci.prepare = async (req: OciGatedPrepareRequest) => { await gate; return realPrepare(req); };
      const transport = new QueueTransport([
        prepareCommand("inc-b", "env-res002", 2, "owner-b", { kind: "prebuilt" }),
      ]);
      const runner = new EnvironmentRunner({
        agentId: "agent-b", agentEpoch: 1, incarnationId: "inc-b",
        transport, oci, storage: new MemoryStorage(), workspaceBase: base,
      });
      runner.registerCheckpointRestoreInstallHandler({ restorer: buildRestorer(new MemoryStorage(), base) });
      const inFlight = runner.runOnce();
      await new Promise<void>((resolve) => setTimeout(resolve, 20));
      const descriptor = {
        contract_version: "0.4.0-chk001-r1",
        checkpoint_id: "checkpoint-fixture",
        tenant: "tenant-res002",
        env_id: "env-res002",
        checkpoint_revision: 1,
        workspace_contract_version: "0.4.0-workspace-r1",
        runtime: { revision_id: "runtime-res002", platform: "linux/amd64", manifest_digest: DIGEST },
        archive: { sha256: hash(Buffer.from("a")), size_bytes: 1, object_ref: { storage_key: "archive", version_id: null } },
        manifest: { sha256: hash(Buffer.from("m")), size_bytes: 1, entry_count: 1, object_ref: { storage_key: "manifest", version_id: null } },
        produced_by: { op_id: "op-1", owner_id: "owner-a", generation: 1, state_version: 0 },
        committed_at: "2026-10-05T00:00:00Z",
      };
      const command = restoreCommand({
        incarnation: "inc-b", envId: "env-res002", generation: 2, ownerId: "owner-b",
        descriptor, checkpointRevision: 1,
      });
      const refused = await runner.handleCheckpointRestoreInstall(command);
      expect(refused).toMatchObject({ status: "RESTORE_INSTALL_REFUSED", reason: expect.stringContaining("quiescence") });
      release?.();
      await inFlight;
    } finally {
      await rm(base, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  // The SEC1 restorer's private-staging permission proof is POSIX-only
  // (CHK003 portable-boundary precedent): the real install oracle runs in the
  // WSL2 real-Linux tuple (verify/v0.4-res002 07-wsl-restore).
  const posixIt = process.platform === "win32" ? it.skip : it;
  posixIt("RES002-S3 install: the SEC1-narrowed restorer chain installs the pinned descriptor into the fresh owner root atomically", async () => {
    const base = await mkdtemp(path.join(os.tmpdir(), "res002-s3-install-"));
    try {
      const storage = new MemoryStorage();
      // CHK003-valid checkpoint object pair (the CP minted the descriptor).
      const manifest = {
        contract_version: "0.4.0-workspace-r1",
        root: "/workspace",
        entries: [
          { kind: "directory", path: "bin", mode: 0o755 },
          { kind: "file", path: "bin/tool", mode: 0o755, size_bytes: FILE_BYTES.byteLength, sha256: hash(FILE_BYTES) },
        ],
      };
      const manifestBytes = Buffer.from(JSON.stringify(manifest));
      const archive = tar([
        { kind: "directory", path: "bin", mode: 0o755 },
        { kind: "file", path: "bin/tool", mode: 0o755, bytes: FILE_BYTES },
      ]);
      storage.objects.set("checkpoints/a/archive.pax", archive);
      storage.objects.set("checkpoints/a/manifest.json", manifestBytes);
      const descriptor = {
        contract_version: "0.4.0-chk001-r1",
        checkpoint_id: "checkpoint-fixture",
        tenant: "tenant-res002",
        env_id: "env-res002",
        checkpoint_revision: 1,
        workspace_contract_version: "0.4.0-workspace-r1",
        runtime: { revision_id: "runtime-res002", platform: "linux/amd64", manifest_digest: DIGEST },
        archive: { sha256: hash(archive), size_bytes: archive.byteLength, object_ref: { storage_key: "checkpoints/a/archive.pax", version_id: null } },
        manifest: { sha256: hash(manifestBytes), size_bytes: manifestBytes.byteLength, entry_count: 2, object_ref: { storage_key: "checkpoints/a/manifest.json", version_id: null } },
        produced_by: { op_id: "op-1", owner_id: "owner-a", generation: 1, state_version: 0 },
        committed_at: "2026-10-05T00:00:00Z",
      };
      const runner = new EnvironmentRunner({
        agentId: "agent-b", agentEpoch: 1, incarnationId: "inc-b",
        transport: new QueueTransport([]), oci: new FakeOci(), storage, workspaceBase: base,
      });
      runner.registerCheckpointRestoreInstallHandler({ restorer: buildRestorer(storage, base) });
      const command = restoreCommand({
        incarnation: "inc-b", envId: "env-res002", generation: 2, ownerId: "owner-b",
        descriptor, checkpointRevision: 1,
      });
      const outcome = await runner.handleCheckpointRestoreInstall(command);
      expect(outcome).toMatchObject({ status: "INSTALLED", checkpoint_id: "checkpoint-fixture" });
      if (outcome.status !== "INSTALLED") throw new Error("expected INSTALLED");
      expect(outcome.target_root).toBe(rootOfWorkspace(base, "env-res002", 2, "owner-b"));
      expect(await readFile(path.join(outcome.target_root, "bin", "tool"))).toEqual(FILE_BYTES);
      // staging cleaned (CHK003-K4)
      const leftovers = (await import("node:fs/promises")).readdir(base);
      expect((await leftovers).filter((entry) => entry.startsWith(".runx-chk003-"))).toEqual([]);
    } finally {
      await rm(base, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it("RES002-S3 fresh-root rule: a non-empty owner root is refused, never overwritten", async () => {
    const base = await mkdtemp(path.join(os.tmpdir(), "res002-s3-fresh-"));
    try {
      const storage = new MemoryStorage();
      const runner = new EnvironmentRunner({
        agentId: "agent-b", agentEpoch: 1, incarnationId: "inc-b",
        transport: new QueueTransport([]), oci: new FakeOci(), storage, workspaceBase: base,
      });
      runner.registerCheckpointRestoreInstallHandler({ restorer: buildRestorer(storage, base) });
      const ownerRoot = rootOfWorkspace(base, "env-res002", 2, "owner-b");
      await mkdir(ownerRoot, { recursive: true });
      await writeFile(path.join(ownerRoot, "precious.txt"), "keep", "utf8");
      const descriptor = {
        contract_version: "0.4.0-chk001-r1",
        checkpoint_id: "checkpoint-fixture",
        tenant: "tenant-res002",
        env_id: "env-res002",
        checkpoint_revision: 1,
        workspace_contract_version: "0.4.0-workspace-r1",
        runtime: { revision_id: "runtime-res002", platform: "linux/amd64", manifest_digest: DIGEST },
        archive: { sha256: hash(Buffer.from("a")), size_bytes: 1, object_ref: { storage_key: "archive", version_id: null } },
        manifest: { sha256: hash(Buffer.from("m")), size_bytes: 1, entry_count: 1, object_ref: { storage_key: "manifest", version_id: null } },
        produced_by: { op_id: "op-1", owner_id: "owner-a", generation: 1, state_version: 0 },
        committed_at: "2026-10-05T00:00:00Z",
      };
      const command = restoreCommand({
        incarnation: "inc-b", envId: "env-res002", generation: 2, ownerId: "owner-b",
        descriptor, checkpointRevision: 1,
      });
      const refused = await runner.handleCheckpointRestoreInstall(command);
      expect(refused).toMatchObject({ status: "RESTORE_INSTALL_REFUSED", reason: expect.stringContaining("fresh") });
      expect(await readFile(path.join(ownerRoot, "precious.txt"), "utf8")).toBe("keep");
    } finally {
      await rm(base, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  posixIt("LIFE #6: the dockerfile resume prepare's materialized seed root is REPLACED by the pinned checkpoint tree on the same RESUME op (RES002 2.4->2.5)", async () => {
    const base = await mkdtemp(path.join(os.tmpdir(), "res002-s3-seed-"));
    try {
      const storage = new MemoryStorage();
      // The RT003 dockerfile context seed the ENV003 K6 prepare materializes
      // into the fresh generation-2 owner root (RES002 EXECUTION_CONTRACT
      // 2.4 - exact-revision materialization first).
      const seedTar = tar([
        { kind: "file", path: "Dockerfile", mode: 0o644, bytes: Buffer.from("FROM busybox@sha256:fixed\n", "utf8") },
        { kind: "file", path: "src/tool.sh", mode: 0o755, bytes: Buffer.from("#!/bin/sh\ntrue\n", "utf8") },
      ]);
      storage.objects.set("contexts/seed.tar", seedTar);
      const seedDigest = `sha256:${hash(seedTar)}`;
      // The pinned current checkpoint tree (2.5) that must REPLACE the seed.
      const manifest = {
        contract_version: "0.4.0-workspace-r1",
        root: "/workspace",
        entries: [
          { kind: "directory", path: "bin", mode: 0o755 },
          { kind: "file", path: "bin/tool", mode: 0o755, size_bytes: FILE_BYTES.byteLength, sha256: hash(FILE_BYTES) },
        ],
      };
      const manifestBytes = Buffer.from(JSON.stringify(manifest));
      const archive = tar([
        { kind: "directory", path: "bin", mode: 0o755 },
        { kind: "file", path: "bin/tool", mode: 0o755, bytes: FILE_BYTES },
      ]);
      storage.objects.set("checkpoints/s6/archive.pax", archive);
      storage.objects.set("checkpoints/s6/manifest.json", manifestBytes);
      const descriptor = {
        contract_version: "0.4.0-chk001-r1",
        checkpoint_id: "checkpoint-life6",
        tenant: "tenant-res002",
        env_id: "env-res002",
        checkpoint_revision: 1,
        workspace_contract_version: "0.4.0-workspace-r1",
        runtime: { revision_id: "runtime-res002", platform: "linux/amd64", manifest_digest: DIGEST },
        archive: { sha256: hash(archive), size_bytes: archive.byteLength, object_ref: { storage_key: "checkpoints/s6/archive.pax", version_id: null } },
        manifest: { sha256: hash(manifestBytes), size_bytes: manifestBytes.byteLength, entry_count: 2, object_ref: { storage_key: "checkpoints/s6/manifest.json", version_id: null } },
        produced_by: { op_id: "op-save-1", owner_id: "owner-a", generation: 1, state_version: 0 },
        committed_at: "2026-10-05T00:00:00Z",
      };
      // Step 1 - the resume prepare (dockerfile revision) for the SAME op as
      // the restore: materializes the seed into the gen-2 owner root.
      const transport = new QueueTransport([
        prepareCommand("inc-b", "env-res002", 2, "owner-b", { kind: "dockerfile", context_ref: "contexts/seed.tar", context_hash: seedDigest }),
      ]);
      const runner = new EnvironmentRunner({
        agentId: "agent-b", agentEpoch: 1, incarnationId: "inc-b",
        transport, oci: new FakeOci(), storage, workspaceBase: base,
      });
      await runner.runOnce();
      expect(transport.results[0]?.status).toBe("TERMINAL");
      const ownerRoot = rootOfWorkspace(base, "env-res002", 2, "owner-b");
      expect(await readFile(path.join(ownerRoot, "Dockerfile"), "utf8")).toContain("FROM busybox");
      expect(await readFile(path.join(ownerRoot, "src", "tool.sh"), "utf8")).toContain("true");
      // Step 2 - the restore-install for the SAME op: the proven own seed root
      // is cleared and the pinned checkpoint tree installs atomically.
      runner.registerCheckpointRestoreInstallHandler({ restorer: buildRestorer(storage, base) });
      const command = restoreCommand({
        incarnation: "inc-b", envId: "env-res002", generation: 2, ownerId: "owner-b",
        descriptor, checkpointRevision: 1, opId: "op-res002-owner-b",
      });
      const outcome = await runner.handleCheckpointRestoreInstall(command);
      expect(outcome).toMatchObject({ status: "INSTALLED", checkpoint_id: "checkpoint-life6" });
      expect(await readFile(path.join(ownerRoot, "bin", "tool"))).toEqual(FILE_BYTES);
      // Replacement, never a merge: the seed content is gone.
      await expect(access(path.join(ownerRoot, "Dockerfile"))).rejects.toMatchObject({ code: "ENOENT" });
      await expect(access(path.join(ownerRoot, "src"))).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await rm(base, { recursive: true, force: true }).catch(() => undefined);
    }
  });
});

// ---------------------------------------------------------------------------
// RES002-P2 — structural replacement tuple (Q6 boundary; gated real-Linux).
// ---------------------------------------------------------------------------

const runRealReplacementTuple =
  process.platform === "linux" &&
  process.env.RUNX_RES002_REAL_LINUX === "1" &&
  process.env.RUNX_RES002_REPLACEMENT_TUPLE === "1";
const replacementSuite = runRealReplacementTuple ? describe : describe.skip;

replacementSuite("RES002-P2 structural replacement tuple (two disjoint workers; storage-only object exchange)", () => {
  it("RES002-P2: worker A saves C2 (capture -> storage); worker B restores it through the createCheckpointRestorer chain into its own fresh root; READY facts proven on B", async () => {
    // Two DISJOINT worker identities: own agent id, own incarnation, own
    // workspace base. No filesystem path is shared between the two roots —
    // the ONLY channel for checkpoint objects is the storage backend.
    const workerABase = await mkdtemp(path.join(os.tmpdir(), "res002-p2-worker-a-"));
    const workerBBase = await mkdtemp(path.join(os.tmpdir(), "res002-p2-worker-b-"));
    try {
      expect(path.relative(workerABase, workerBBase).startsWith("..")).toBe(true);
      const sharedStorage = new MemoryStorage();
      const ENV_ID = "env-res002-p2";
      const OWNER_A = "owner-worker-a";
      const OWNER_B = "owner-worker-b";

      // --- Worker A: prepare (materialize workspace state A+B) then capture ---
      const seedArchive = tar([
        { kind: "directory", path: "state", mode: 0o755 },
      ]);
      sharedStorage.objects.set("contexts/res002-p2.tar", seedArchive);
      const ociA = new FakeOci();
      const runnerA = new EnvironmentRunner({
        agentId: "agent-worker-a", agentEpoch: 1, incarnationId: "inc-worker-a",
        transport: new QueueTransport([prepareCommand("inc-worker-a", ENV_ID, 1, OWNER_A, {
          kind: "dockerfile", context_ref: "contexts/res002-p2.tar", context_hash: `sha256:${hash(seedArchive)}`,
        })]),
        oci: ociA, storage: sharedStorage, workspaceBase: workerABase,
      });
      await runnerA.runOnce();
      const rootA = rootOfWorkspace(workerABase, ENV_ID, 1, OWNER_A);
      // workspace state A+B on worker A
      await writeFile(path.join(rootA, "state", "a.txt"), "state-A", "utf8");
      await writeFile(path.join(rootA, "state", "b.txt"), "state-B", "utf8");

      // Capture C2 on worker A through the CHK002 handler; the put authority
      // writes ONLY into the shared storage backend under the op prefix.
      const opPrefix = "checkpoints/tenants/tenant-res002/ops/op-resume-p2/checkpoint-p2/";
      runnerA.registerCheckpointSaveCaptureHandler({
        capture: createCheckpointCapture({ limits: LIMITS }),
        put: {
          putCheckpointObjects: async (input) => {
            const archiveKey = `${opPrefix}archive.pax`;
            const manifestKey = `${opPrefix}manifest.json`;
            await sharedStorage.put(archiveKey, input.archive_bytes);
            await sharedStorage.put(manifestKey, input.manifest_bytes);
            const storedArchive = await sharedStorage.getBytes(archiveKey);
            const storedManifest = await sharedStorage.getBytes(manifestKey);
            if (storedArchive === undefined || storedManifest === undefined) throw new Error("readback failed");
            return {
              archive_object_ref: { storage_key: archiveKey, version_id: null },
              manifest_object_ref: { storage_key: manifestKey, version_id: null },
              archive_key: archiveKey,
              manifest_key: manifestKey,
              backing: {
                object_present: true,
                put_completed: true,
                readback_completed: true,
                expected_archive_sha256: hash(input.archive_bytes),
                observed_archive_sha256: hash(storedArchive),
                expected_archive_size_bytes: input.archive_bytes.byteLength,
                observed_archive_size_bytes: storedArchive.byteLength,
                expected_manifest_sha256: hash(input.manifest_bytes),
                observed_manifest_sha256: hash(storedManifest),
                expected_manifest_size_bytes: input.manifest_bytes.byteLength,
                observed_manifest_size_bytes: storedManifest.byteLength,
              },
            };
          },
        } satisfies CheckpointPutAuthority,
      });
      const captureCommand = {
        command_kind: "checkpoint_save_capture" as const,
        command_id: "capture-p2",
        tenant: "tenant-res002",
        env_id: ENV_ID,
        generation: 1,
        owner_id: OWNER_A,
        agent_incarnation_id: "inc-worker-a",
        op_id: "op-resume-p2",
        operation_token: "env-token-p2",
        checkpoint_id: "checkpoint-p2",
        checkpoint_revision: 2,
        allocation: { kind: "fixed_pool" as const, allocation_id: "alloc-a" },
        storage: { op_prefix: opPrefix },
        limits: LIMITS,
      };
      const captured = await runnerA.handleCheckpointSaveCapture(captureCommand);
      expect(captured.disposition).toBe("CAPTURED");
      if (captured.disposition !== "CAPTURED") throw new Error("expected CAPTURED");

      // The CP assembles the pinned descriptor from the captured backing facts
      // (server-owned identities only) and mints the restore-install command
      // for worker B.
      const descriptor: CheckpointRestoreInstallCommand["descriptor"] = {
        contract_version: "0.4.0-chk001-r1",
        checkpoint_id: "checkpoint-p2",
        tenant: "tenant-res002",
        env_id: ENV_ID,
        checkpoint_revision: 2,
        workspace_contract_version: "0.4.0-workspace-r1",
        runtime: { revision_id: "runtime-res002", platform: "linux/amd64", manifest_digest: ManifestDigestSchema.parse(DIGEST) },
        archive: { sha256: captured.archive.sha256, size_bytes: captured.archive.size_bytes, object_ref: captured.archive_object_ref },
        manifest: {
          sha256: captured.manifest_object.sha256,
          size_bytes: captured.manifest_object.size_bytes,
          entry_count: captured.entry_count,
          object_ref: captured.manifest_object_ref,
        },
        produced_by: { op_id: "op-resume-p2", owner_id: OWNER_A, generation: 1, state_version: 0 },
        committed_at: new Date().toISOString(),
      };

      // --- Worker B: prepare its OWN fresh root, then restore C2 into it ---
      const ociB = new FakeOci();
      const runnerB = new EnvironmentRunner({
        agentId: "agent-worker-b", agentEpoch: 1, incarnationId: "inc-worker-b",
        transport: new QueueTransport([prepareCommand("inc-worker-b", ENV_ID, 2, OWNER_B, { kind: "prebuilt" })]),
        oci: ociB, storage: sharedStorage, workspaceBase: workerBBase,
      });
      await runnerB.runOnce();
      runnerB.registerCheckpointRestoreInstallHandler({ restorer: buildRestorer(sharedStorage, workerBBase) });
      const command = restoreCommand({
        incarnation: "inc-worker-b", envId: ENV_ID, generation: 2, ownerId: OWNER_B,
        descriptor, checkpointRevision: 2,
      });
      const outcome: CheckpointRestoreInstallOutcome = await runnerB.handleCheckpointRestoreInstall(command);
      expect(outcome).toMatchObject({ status: "INSTALLED", checkpoint_id: "checkpoint-p2" });
      if (outcome.status !== "INSTALLED") throw new Error("expected INSTALLED");
      // The restored root is worker B's OWN fresh owner root (different base,
      // different owner, generation 2) — restored from storage bytes only.
      expect(outcome.target_root).toBe(rootOfWorkspace(workerBBase, ENV_ID, 2, OWNER_B));
      expect(await readFile(path.join(outcome.target_root, "state", "a.txt"), "utf8")).toBe("state-A");
      expect(await readFile(path.join(outcome.target_root, "state", "b.txt"), "utf8")).toBe("state-B");
      // the saver worker's root is untouched; the roots share no path
      expect(await readFile(path.join(rootA, "state", "a.txt"), "utf8")).toBe("state-A");
      expect(outcome.target_root.startsWith(workerABase)).toBe(false);
      // storage was the only object channel (both objects live under the op prefix)
      for (const key of sharedStorage.objects.keys()) {
        expect(key.startsWith("checkpoints/") || key.startsWith("contexts/")).toBe(true);
      }
      // worker identities are disjoint on both sides of the exchange
      expect(runnerA.agentId).not.toBe(runnerB.agentId);
      expect(runnerA.incarnationId).not.toBe(runnerB.incarnationId);
    } finally {
      await rm(workerABase, { recursive: true, force: true }).catch(() => undefined);
      await rm(workerBBase, { recursive: true, force: true }).catch(() => undefined);
    }
  });
});
