/**
 * CHK002 node capture codec + runner seam tests (dispatch v0.4-CHK002-B1).
 *
 * Windows-safe unit coverage runs everywhere; the real-Linux describe
 * (RUNX_CHK002_REAL_LINUX=1) owns the codec fidelity oracles P1/P2/N1/N2/N3
 * and the K4/K5 direct-construction cases, including root-only device and
 * foreign-mount fixtures generated and removed by that describe under
 * RUNX_CHK002_WSL_ROOT=1. Every describe owns its workspace/temp tree; no
 * shared service is touched and no host networking is used. The put authority
 * here is a test-local real-fs backend; the production CheckpointObjectTransport
 * composition is WIR001 scope and the storage package carries its own tests.
 * The CHK002-R1 describe validates the Q7 capture-scope archive self-check by
 * direct archive construction on any host OS. The CHK002-R2 describes close
 * review #197 P1-01 (scope-bound proof: extraction refuses capture-scope
 * proofs before any filesystem effect) and P1-02 (a regular file on a foreign
 * device is excluded and never read).
 */
import { createHash } from "node:crypto";
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile, statfs } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  EcfError,
  EnvironmentAgentCapabilitySchema,
  WORKSPACE_CONTRACT_VERSION,
  WORKSPACE_ROOT,
  WorkspaceManifestLimitsSchema,
  validateWorkspaceManifest,
} from "@ecf/contracts";
import type { ImmutableObjectRef, ValidatedWorkspaceManifest } from "@ecf/contracts";
import {
  CheckpointSaveCaptureCommandSchema,
  createCheckpointCapture,
  encodeCheckpointArchiveWithFiles,
  sanitizeOutcome,
} from "../src/checkpoint-capture.ts";
import type { CheckpointPutAuthority } from "../src/checkpoint-capture.ts";
import { validateCheckpointArchive, extractValidatedCheckpointArchive } from "../src/checkpoint-restore.ts";
import { EnvironmentRunner } from "../src/environment-runner.ts";
import { ownerWorkspacePath } from "../src/environment-runner.ts";

const LIMITS = WorkspaceManifestLimitsSchema.parse({
  max_entries: 100,
  max_file_bytes: 1024 * 1024,
  max_total_file_bytes: 4 * 1024 * 1024,
});

const runRealLinux = process.platform === "linux" && process.env.RUNX_CHK002_REAL_LINUX === "1";
const runWslRoot = runRealLinux && process.env.RUNX_CHK002_WSL_ROOT === "1";
const linuxSuite = runRealLinux ? describe : describe.skip;
const rootSuite = runWslRoot ? describe : describe.skip;
const EXT4_SUPER_MAGIC = 0xef53;

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

async function withRoot(fn: (root: string) => Promise<void>, prefix = "runx-chk002-"): Promise<void> {
  const root = await mkdtemp(path.join(tmpdir(), prefix));
  try {
    await fn(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

/** Describe-owned real-fs put authority (development durability only). */
function fsPutAuthority(baseDir: string): CheckpointPutAuthority & { objects: Map<string, Uint8Array> } {
  const objects = new Map<string, Uint8Array>();
  return {
    objects,
    async putCheckpointObjects(input) {
      const prefix = `checkpoints/tenants/${input.tenant}/ops/${input.op_id}/${input.checkpoint_id}/`;
      const archiveKey = `${prefix}archive.pax`;
      const manifestKey = `${prefix}manifest.json`;
      objects.set(archiveKey, input.archive_bytes);
      objects.set(manifestKey, input.manifest_bytes);
      const verify = (bytes: Uint8Array | undefined, what: string): { sha256: string; size_bytes: number } => {
        if (bytes == null) throw new Error(`${what} readback unavailable`);
        return { sha256: sha256(bytes), size_bytes: bytes.byteLength };
      };
      const archive = verify(objects.get(archiveKey), "archive");
      const manifest = verify(objects.get(manifestKey), "manifest");
      const ref = (key: string): ImmutableObjectRef => ({ storage_key: key });
      return {
        archive_object_ref: ref(archiveKey),
        manifest_object_ref: ref(manifestKey),
        archive_key: archiveKey,
        manifest_key: manifestKey,
        backing: {
          object_present: true,
          put_completed: true,
          readback_completed: true,
          expected_archive_sha256: sha256(input.archive_bytes),
          observed_archive_sha256: archive.sha256,
          expected_archive_size_bytes: input.archive_bytes.byteLength,
          observed_archive_size_bytes: archive.size_bytes,
          expected_manifest_sha256: sha256(input.manifest_bytes),
          observed_manifest_sha256: manifest.sha256,
          expected_manifest_size_bytes: input.manifest_bytes.byteLength,
          observed_manifest_size_bytes: manifest.size_bytes,
        },
      };
    },
  };
}

function captureCommand(overrides: Partial<Record<string, unknown>> = {}) {
  return CheckpointSaveCaptureCommandSchema.parse({
    command_kind: "checkpoint_save_capture",
    command_id: "envcmd-save-test-1",
    tenant: "tenant-chk002",
    env_id: "env-chk002",
    generation: 1,
    owner_id: "own-chk002",
    agent_incarnation_id: "inc-chk002",
    op_id: "env-op-chk002",
    operation_token: "env-token-chk002",
    checkpoint_id: "chk-chk002",
    checkpoint_revision: 1,
    allocation: { kind: "fixed_pool", allocation_id: "pool-chk002" },
    storage: { op_prefix: "checkpoints/tenants/tenant-chk002/ops/env-op-chk002/chk-chk002/" },
    limits: LIMITS,
    ...overrides,
  });
}

function testRunner(
  workspaceBase: string,
  incarnationId = "inc-chk002",
  poll: () => Promise<unknown> = async () => null,
  oci: unknown = {} as ConstructorParameters<typeof EnvironmentRunner>[0]["oci"],
  result: () => Promise<unknown> = async () => ({ ack: true, disposition: "accepted", reason: null }),
): EnvironmentRunner {
  return new EnvironmentRunner({
    agentId: "agent-chk002",
    agentEpoch: 1,
    incarnationId,
    transport: { async poll() { return await poll(); }, async result() { return await result(); } } as never,
    oci: oci as ConstructorParameters<typeof EnvironmentRunner>[0]["oci"],
    storage: { scheme: "mem" as const, put: async () => ({ size_bytes: 0 }), getBytes: async () => undefined, head: async () => undefined, delete: async () => undefined, list: async () => [], getSignedUrl: async () => undefined },
    workspaceBase,
    capability: EnvironmentAgentCapabilitySchema.parse({
      capability_id: "envcap-chk002",
      protocol: "runx-environment",
      protocol_version: "1",
      workspace_contract_version: WORKSPACE_CONTRACT_VERSION,
      checkpoint_contract_version: "0.4.0-chk001-r1",
      tuples: [{ platform: "linux/amd64", network_enforcer: "n001-netns-nft", oci_runtime: "net001-gated-oci" }],
    }),
  });
}

/**
 * A genuine ENV003 prepare command for the given owner triple (prebuilt
 * revision; the fixture's capability tuple satisfies the runner default).
 * Used by the Lifecycle-Convergence #5 quiescence tests to place a real
 * owner command in flight on the owner poll loop.
 */
function blockingPrepareCommand(owner: { env_id: string; generation: number; owner_id: string }) {
  return {
    command_kind: "prepare" as const,
    command_id: `envcmd-prep-${owner.env_id}`,
    env_id: owner.env_id,
    generation: owner.generation,
    owner_id: owner.owner_id,
    allocation: { kind: "fixed_pool" as const, allocation_id: `pool-${owner.env_id}` },
    agent_incarnation_id: "inc-chk002",
    op_id: `op-create-${owner.env_id}`,
    execution_id: `execution-prep-${owner.env_id}`,
    required_capability: {
      protocol: "runx-environment",
      protocol_version: "1",
      workspace_contract_version: WORKSPACE_CONTRACT_VERSION,
      checkpoint_contract_version: "0.4.0-chk001-r1",
      platform: "linux/amd64",
      network_enforcer: "n001-netns-nft",
      oci_runtime: "net001-gated-oci",
    },
    revision: {
      revision_id: "revision-chk002",
      repository: "registry.example.test/chk002",
      manifest_digest: `sha256:${"b".repeat(64)}`,
      platform: "linux/amd64",
      source: { kind: "prebuilt" as const },
    },
    network: {},
    gate: {
      topology: {
        seq: 11,
        resolverIps: ["10.0.0.2"],
        proxyEndpoints: [],
        internalCidrs: [],
        metadataEndpoints: [],
      },
      enforcer: {
        enforcerId: "chk002-enforcer",
        enforcerRevision: "n001-r1",
        heartbeatTimeoutMs: 3000,
      },
    },
    node_id: "node-chk002",
    enforcer_id: "chk002-enforcer",
  };
}

// ---------------------------------------------------------------------------
// Exported-surface unit coverage (any host OS).
// ---------------------------------------------------------------------------

describe("CHK002 capture codec exported surface", () => {
  it("strict constructor rejects capability keys and caller-chosen roots", () => {
    const spy = vi.fn();
    expect(() => createCheckpointCapture({ restore: spy } as never)).toThrow(EcfError);
    expect(() => createCheckpointCapture({ release: spy } as never)).toThrow(EcfError);
    expect(() => createCheckpointCapture({ gc: spy } as never)).toThrow(EcfError);
    expect(() => createCheckpointCapture({ workspaceRoot: "/etc" } as never)).toThrow(EcfError);
    expect(() => createCheckpointCapture({ shell: spy } as never)).toThrow(EcfError);
    expect(spy).not.toHaveBeenCalled();
  });

  it("captures an empty workspace as a valid zero-entry canonical manifest", async () => {
    await withRoot(async (root) => {
      const capture = createCheckpointCapture({ limits: LIMITS });
      const result = await capture.capture(root, LIMITS);
      expect(result.kind).toBe("CAPTURED");
      if (result.kind !== "CAPTURED") return;
      expect(result.facts.manifest.entries).toEqual([]);
      expect(result.facts.manifest.contract_version).toBe(WORKSPACE_CONTRACT_VERSION);
      expect(result.facts.entry_count).toBe(0);
      expect(result.facts.manifest_object.sha256).toBe(sha256(Buffer.from(result.facts.canonical_json, "utf8")));
    });
  });

  it("CHK002-P2 (host-safe): identical nested trees produce identical canonical manifests, identities and archives", async () => {
    const capture = createCheckpointCapture({ limits: LIMITS });
    const build = async (root: string): Promise<void> => {
      await mkdir(path.join(root, "src", "inner"), { recursive: true });
      await writeFile(path.join(root, "src", "app.txt"), Buffer.from("hello-chk002", "utf8"));
      await writeFile(path.join(root, "src", "inner", "blob.bin"), Buffer.from([0, 1, 2, 255, 10, 13]));
    };
    await withRoot(async (a) => {
      await withRoot(async (b) => {
        await build(a);
        await build(b);
        const ra = await capture.capture(a, LIMITS);
        const rb = await capture.capture(b, LIMITS);
        expect(ra.kind).toBe("CAPTURED");
        expect(rb.kind).toBe("CAPTURED");
        if (ra.kind !== "CAPTURED" || rb.kind !== "CAPTURED") return;
        expect(ra.facts.canonical_json).toBe(rb.facts.canonical_json);
        expect(ra.facts.identity_sha256).toBe(rb.facts.identity_sha256);
        expect(Buffer.from(ra.facts.archive.bytes).equals(Buffer.from(rb.facts.archive.bytes))).toBe(true);
        expect(ra.facts.entry_count).toBe(4);
      });
    });
  });

  it("CHK002-N3 (host-safe): entry-count quota overflow fails the whole capture", async () => {
    await withRoot(async (root) => {
      for (let i = 0; i < 4; i += 1) await writeFile(path.join(root, `f${i}.txt`), Buffer.from("x"));
      const capture = createCheckpointCapture({
        limits: WorkspaceManifestLimitsSchema.parse({ max_entries: 2, max_file_bytes: 1024, max_total_file_bytes: 4096 }),
      });
      const result = await capture.capture(root);
      expect(result.kind).toBe("QUOTA_EXCEEDED");
    });
  });

  it("CHK002-N3 (host-safe): single-file quota overflow fails the whole capture", async () => {
    await withRoot(async (root) => {
      await writeFile(path.join(root, "big.bin"), Buffer.alloc(4096, 7));
      const capture = createCheckpointCapture({
        limits: WorkspaceManifestLimitsSchema.parse({ max_entries: 100, max_file_bytes: 1024, max_total_file_bytes: 4096 }),
      });
      const result = await capture.capture(root);
      expect(result.kind).toBe("QUOTA_EXCEEDED");
      if (result.kind !== "QUOTA_EXCEEDED") return;
      expect(result.path).toBe("big.bin");
    });
  });

  it("CHK002-DC-K4-unknown: an unlisted capture-result kind can never yield a success proof", () => {
    const outcome = sanitizeOutcome({ kind: "fifo" } as never);
    expect(outcome.disposition).not.toBe("CAPTURED");
  });
});

// ---------------------------------------------------------------------------
// Runner seam (any host OS): fence, quiescence gate, prefix binding, strict deps.
// ---------------------------------------------------------------------------

describe("CHK002 runner Save-capture seam", () => {
  it("strict registration rejects release/restore/GC capability keys", async () => {
    await withRoot(async (root) => {
      const runner = testRunner(root);
      const put = fsPutAuthority(root);
      const spy = vi.fn();
      expect(() => runner.registerCheckpointSaveCaptureHandler({ put, release: spy } as never)).toThrow(EcfError);
      expect(() => runner.registerCheckpointSaveCaptureHandler({ put, restore: spy } as never)).toThrow(EcfError);
      expect(() => runner.registerCheckpointSaveCaptureHandler({ put, gc: spy } as never)).toThrow(EcfError);
      expect(spy).not.toHaveBeenCalled();
      runner.registerCheckpointSaveCaptureHandler({ put });
      expect(() => runner.registerCheckpointSaveCaptureHandler({ put })).toThrow(EcfError);
    });
  });

  it("handleCheckpointSaveCapture captures the internally resolved owner root and binds the op prefix", async () => {
    await withRoot(async (root) => {
      const workspace = ownerWorkspacePath(root, { env_id: "env-chk002", generation: 1, owner_id: "own-chk002" });
      await mkdir(workspace, { recursive: true });
      await mkdir(path.join(workspace, "data"), { recursive: true });
      await writeFile(path.join(workspace, "data", "state.txt"), Buffer.from("durable-state", "utf8"));
      const runner = testRunner(root);
      const put = fsPutAuthority(root);
      runner.registerCheckpointSaveCaptureHandler({ put });
      const outcome = await runner.handleCheckpointSaveCapture(captureCommand());
      expect(outcome.disposition).toBe("CAPTURED");
      if (outcome.disposition !== "CAPTURED") return;
      expect(outcome.checkpoint_id).toBe("chk-chk002");
      expect(outcome.entry_count).toBe(2);
      expect(outcome.archive_object_ref.storage_key.startsWith(captureCommand().storage.op_prefix)).toBe(true);
      expect(outcome.backing.expected_archive_sha256).toBe(outcome.backing.observed_archive_sha256);
      expect(outcome.manifest_identity_sha256).toMatch(/^[0-9a-f]{64}$/);
    });
  });

  it("CHK002-DC-K5-caller-root: the command can never carry an alternate workspace root", () => {
    expect(CheckpointSaveCaptureCommandSchema.safeParse({ ...captureCommand(), workspace_root: "/etc" }).success).toBe(false);
    expect(CheckpointSaveCaptureCommandSchema.safeParse({ ...captureCommand(), root: "/etc" }).success).toBe(false);
  });

  it("CHK002-STALE-FENCE: a command bound to another incarnation is refused", async () => {
    await withRoot(async (root) => {
      const workspace = ownerWorkspacePath(root, { env_id: "env-chk002", generation: 1, owner_id: "own-chk002" });
      await mkdir(workspace, { recursive: true });
      const runner = testRunner(root, "inc-other");
      runner.registerCheckpointSaveCaptureHandler({ put: fsPutAuthority(root) });
      const outcome = await runner.handleCheckpointSaveCapture(captureCommand());
      expect(outcome).toMatchObject({ disposition: "STALE_FENCE" });
    });
  });

  it("a put escaping the server-owned op prefix is a stale fence, not a completion", async () => {
    await withRoot(async (root) => {
      const workspace = ownerWorkspacePath(root, { env_id: "env-chk002", generation: 1, owner_id: "own-chk002" });
      await mkdir(workspace, { recursive: true });
      await writeFile(path.join(workspace, "f.txt"), Buffer.from("x"));
      const runner = testRunner(root);
      const escaping = fsPutAuthority(root);
      const real = escaping.putCheckpointObjects.bind(escaping);
      escaping.putCheckpointObjects = async (input) => {
        const verified = await real(input);
        return { ...verified, archive_key: "elsewhere/archive.pax", manifest_key: "elsewhere/manifest.json" };
      };
      runner.registerCheckpointSaveCaptureHandler({ put: escaping });
      const outcome = await runner.handleCheckpointSaveCapture(captureCommand());
      expect(outcome).toMatchObject({ disposition: "STALE_FENCE" });
    });
  });

  it("CHK002-NOT-QUIESCENT (LIFE #5 rescope): capture is refused while the SAME environment's owner command executes", async () => {
    await withRoot(async (root) => {
      let release: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      // Lifecycle-Convergence #5 (#230) rescope: NOT_QUIESCENT is scoped to
      // the TARGET owner (CHK002 §1.3 "closes command admission for that
      // owner"). A genuine same-owner prepare command is mid-execution on the
      // owner poll loop — it created the fresh owner root and is blocked
      // inside oci.prepare, so the owned execution is in flight.
      const oci = {
        capabilityDescriptor: () => ({ workspace_contract_version: "1", tuples: [{ platform: "linux/amd64" }] }),
        supports: () => ({ supported: true }),
        async prepare() { await gate; return { owner: null, imageId: "sha256:image" } as never; },
        async teardown() { return { workloadAbsent: true, holderAbsent: true, gate: { verified: true }, verified: true } as never; },
      };
      const runner = testRunner(
        root,
        "inc-chk002",
        async () => blockingPrepareCommand({ env_id: "env-chk002", generation: 1, owner_id: "own-chk002" }),
        oci as never,
      );
      runner.registerCheckpointSaveCaptureHandler({ put: fsPutAuthority(root) });
      const inFlight = runner.runOnce();
      await new Promise((resolve) => setTimeout(resolve, 25));
      const outcome = await runner.handleCheckpointSaveCapture(captureCommand());
      expect(outcome).toMatchObject({ disposition: "NOT_QUIESCENT" });
      release();
      await inFlight;
      // Quiescent again: the same command now captures (the prepare's fresh
      // owner root is the capture target — an empty root is a valid capture).
      const captured = await runner.handleCheckpointSaveCapture(captureCommand());
      expect(captured.disposition).toBe("CAPTURED");
    });
  });

  it("LIFE #5 cross-env: a DIFFERENT environment's owner command in flight leaves this owner's quiescence provable (capture converges)", async () => {
    await withRoot(async (root) => {
      const workspace = ownerWorkspacePath(root, { env_id: "env-chk002", generation: 1, owner_id: "own-chk002" });
      await mkdir(workspace, { recursive: true });
      await writeFile(path.join(workspace, "f.txt"), Buffer.from("x"));
      let release: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      // Another environment's prepare is mid-execution on the same runner —
      // CHK002 §1.3 closes command admission "for that owner" only, so the
      // target owner's quiescence stays provable and the capture converges
      // (the R3 defect-#5 surface: runner-wide busy refused cross-env captures).
      const oci = {
        capabilityDescriptor: () => ({ workspace_contract_version: "1", tuples: [{ platform: "linux/amd64" }] }),
        supports: () => ({ supported: true }),
        async prepare() { await gate; throw new Error("blocked cross-env prepare"); },
      };
      const runner = testRunner(
        root,
        "inc-chk002",
        async () => blockingPrepareCommand({ env_id: "env-chk003", generation: 1, owner_id: "own-chk003" }),
        oci as never,
      );
      runner.registerCheckpointSaveCaptureHandler({ put: fsPutAuthority(root) });
      const inFlight = runner.runOnce();
      await new Promise((resolve) => setTimeout(resolve, 25));
      const captured = await runner.handleCheckpointSaveCapture(captureCommand());
      expect(captured.disposition).toBe("CAPTURED");
      release();
      await inFlight;
    });
  });

  it("LIFE #5 teardown convergence: after the same environment's execute terminalized locally (true idle proven), a capture converges while the result POST is still in flight", async () => {
    await withRoot(async (root) => {
      let release: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      // The owned command finished (prepare terminalized with the true-idle
      // proof; the fresh owner root exists on disk); only the RESULT
      // SUBMISSION (pure transport) is still in flight — the old runner-wide
      // flag refused the sequential capture in exactly this window (the R3
      // same-env execute-teardown -> capture race).
      const oci = {
        capabilityDescriptor: () => ({ workspace_contract_version: "1", tuples: [{ platform: "linux/amd64" }] }),
        supports: () => ({ supported: true }),
        async prepare() { return { owner: null, imageId: "sha256:image" } as never; },
        async teardown() { return { workloadAbsent: true, holderAbsent: true, gate: { verified: true }, verified: true } as never; },
      };
      const runner = testRunner(
        root,
        "inc-chk002",
        async () => blockingPrepareCommand({ env_id: "env-chk002", generation: 1, owner_id: "own-chk002" }),
        oci as never,
        async () => { await gate; return { ack: true, disposition: "accepted", reason: null }; },
      );
      runner.registerCheckpointSaveCaptureHandler({ put: fsPutAuthority(root) });
      const inFlight = runner.runOnce();
      await new Promise((resolve) => setTimeout(resolve, 25));
      const captured = await runner.handleCheckpointSaveCapture(captureCommand());
      expect(captured.disposition).toBe("CAPTURED");
      release();
      await inFlight;
    });
  });

  it("unregistered runners refuse capture", async () => {
    await withRoot(async (root) => {
      const runner = testRunner(root);
      await expect(runner.handleCheckpointSaveCapture(captureCommand())).rejects.toThrow(EcfError);
    });
  });
});

// ---------------------------------------------------------------------------
// CHK002-R1 capture-scope validator self-check (CONTROLLER_ADJUDICATION Q7).
// Archives are built by direct byte-level TAR construction — the same raw
// writer style the CHK003 validator tests use, extended with a FIFO member
// kind — never through a production-encoder shortcut. Default ("install")
// scope behavior is covered in checkpoint-restore.test.ts (CHK002-R1-a).
// ---------------------------------------------------------------------------

interface RawTarEntry {
  path: string;
  kind: "file" | "directory" | "symlink" | "fifo";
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
  writeAscii(block, offset, length, `${raw}\0`);
}

function rawTar(entries: RawTarEntry[]): Uint8Array {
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
    header[156] =
      entry.kind === "file" ? 0x30 : entry.kind === "directory" ? 0x35 : entry.kind === "symlink" ? 0x32 : 0x36;
    if (entry.target) writeAscii(header, 157, 100, entry.target);
    writeAscii(header, 257, 6, "ustar");
    writeAscii(header, 263, 2, "00");
    let checksum = 0;
    for (const byte of header) checksum += byte;
    const checksumText = checksum.toString(8).padStart(6, "0");
    header.write(checksumText, 148, 6, "ascii");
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

function validatedManifest(entries: unknown[]): ValidatedWorkspaceManifest {
  const validation = validateWorkspaceManifest(
    { contract_version: WORKSPACE_CONTRACT_VERSION, root: WORKSPACE_ROOT, entries },
    LIMITS,
  );
  if (!validation.ok) throw new Error(`fixture manifest must validate: ${validation.code}`);
  return validation.manifest;
}

function validatorFault(run: () => unknown): { status: string; message: string; member: string | undefined } {
  try {
    run();
  } catch (error) {
    return {
      status: String((error as { status?: unknown }).status ?? ""),
      message: (error as Error).message,
      member: (error as { member?: unknown }).member as string | undefined,
    };
  }
  throw new Error("expected the checkpoint archive validator to reject");
}

describe("CHK002-R1 capture-scope validator self-check (Q7)", () => {
  it("R1-b (capture scope): absolute/root-escaping/dangling symlink targets matching the manifest validate and keep the text verbatim", () => {
    const links = [
      { kind: "symlink", path: "abs-link", target: "/etc/hostname" },
      { kind: "symlink", path: "escape-link", target: "../../../../etc/hostname" },
      { kind: "symlink", path: "dangling-link", target: "var/missing.target" },
    ];
    const manifest = validatedManifest(links);
    const archive = rawTar(links.map((link) => ({ kind: "symlink", path: link.path, target: link.target })));
    const proof = validateCheckpointArchive(archive, manifest, LIMITS, "capture");
    expect(proof.entry_count).toBe(3);
    // Manifest agreement with these verbatim targets IS the verbatim
    // preservation oracle: any normalization of the archive link text would
    // trip CHECKPOINT_CORRUPT "symlink target differs from manifest".
  });

  it("R1-c (capture scope): symlink target text differing from the manifest is CHECKPOINT_CORRUPT", () => {
    const manifest = validatedManifest([{ kind: "symlink", path: "host-link", target: "/etc/hostname" }]);
    const archive = rawTar([{ kind: "symlink", path: "host-link", target: "/different/target" }]);
    const fault = validatorFault(() => validateCheckpointArchive(archive, manifest, LIMITS, "capture"));
    expect(fault.status).toBe("CHECKPOINT_CORRUPT");
    expect(fault.message).toBe("symlink target differs from manifest");
    expect(fault.member).toBe("host-link");
  });

  it("R1-d (capture scope): absolute member path / duplicate member / FIFO member are still UNSAFE_MEMBER", () => {
    const emptyManifest = validatedManifest([]);
    const absolute = validatorFault(() =>
      validateCheckpointArchive(rawTar([{ kind: "file", path: "/etc/passwd", bytes: Buffer.from("x") }]), emptyManifest, LIMITS, "capture"),
    );
    expect(absolute.status).toBe("UNSAFE_MEMBER");
    expect(absolute.message).toBe("absolute member path");

    const fileBytes = Buffer.from("dup");
    const oneFileManifest = validatedManifest([
      { kind: "file", path: "dup.bin", mode: 0o644, size_bytes: fileBytes.byteLength, sha256: sha256(fileBytes) },
    ]);
    const duplicate = validatorFault(() =>
      validateCheckpointArchive(
        rawTar([
          { kind: "file", path: "dup.bin", bytes: fileBytes },
          { kind: "file", path: "dup.bin", bytes: fileBytes },
        ]),
        oneFileManifest,
        LIMITS,
        "capture",
      ),
    );
    expect(duplicate.status).toBe("UNSAFE_MEMBER");
    expect(duplicate.message).toBe("duplicate archive member");

    const fifo = validatorFault(() =>
      validateCheckpointArchive(rawTar([{ kind: "fifo", path: "pipe" }]), emptyManifest, LIMITS, "capture"),
    );
    expect(fifo.status).toBe("UNSAFE_MEMBER");
    expect(fifo.message).toBe("unsupported member kind");
  });
});

// ---------------------------------------------------------------------------
// CHK002-R2 scope-bound proof (review #197 P1-01, dispatch v0.4-CHK002-R2-P1).
// The capture self-check scope is bound into the validator proof's private
// state; extraction (the only proof-consuming filesystem-effect entry) is
// install-authority exclusive and refuses non-install proofs before any
// filesystem effect. Host-safe by direct archive construction.
// ---------------------------------------------------------------------------

describe("CHK002-R2 scope-bound proof (P1-01)", () => {
  it("R2-a/b (scope-bound proof): a capture-scope proof of an absolute/escaping-symlink archive is refused by the install extraction authority before any filesystem effect", async () => {
    // (a) capture-scope validation of an absolute + escaping-symlink archive
    // PASSES (Q7: link text is opaque at capture time).
    const links = [
      { kind: "symlink" as const, path: "host-link", target: "/etc/hostname" },
      { kind: "symlink" as const, path: "escape-link", target: "../../../../etc/hostname" },
    ];
    const manifest = validatedManifest(links);
    const archive = rawTar(links.map((link) => ({ kind: "symlink", path: link.path, target: link.target })));
    const captureProof = validateCheckpointArchive(archive, manifest, LIMITS, "capture");
    expect(captureProof.entry_count).toBe(2);
    // The same archive is refused outright in the default install scope.
    expect(() => validateCheckpointArchive(archive, manifest, LIMITS)).toThrowError(/unsafe symlink target/);

    // (b) that capture proof is not an install authority: extraction refuses it
    // BEFORE any filesystem effect. Against a real private staging root the
    // refusal leaves zero entries; against a nonexistent staging root the scope
    // rejection still fires (it precedes the canonical-directory probe).
    const parent = await mkdtemp(path.join(tmpdir(), "runx-chk002-r2-proof-"));
    try {
      const staging = path.join(parent, "stage");
      await mkdir(staging, { mode: 0o700 });
      await expect(extractValidatedCheckpointArchive(captureProof, staging)).rejects.toThrow(TypeError);
      await expect(extractValidatedCheckpointArchive(captureProof, staging)).rejects.toThrow(/proof is not install-authorized/);
      expect(await readdir(staging)).toEqual([]);
      await expect(extractValidatedCheckpointArchive(captureProof, path.join(parent, "missing-root"))).rejects.toThrow(
        /proof is not install-authorized/,
      );
      expect(await readdir(parent)).toEqual(["stage"]);
    } finally {
      await rm(parent, { recursive: true, force: true });
    }
  });

  it("R2-c (scope-bound proof regression): an install-scope proof still flows through extraction unchanged", async () => {
    const fileBytes = Buffer.from("benign-install-authority", "utf8");
    const manifest = validatedManifest([
      { kind: "directory", path: "data", mode: 0o755 },
      { kind: "file", path: "data/state.bin", mode: 0o644, size_bytes: fileBytes.byteLength, sha256: sha256(fileBytes) },
    ]);
    const archive = rawTar([
      { kind: "directory", path: "data" },
      { kind: "file", path: "data/state.bin", bytes: fileBytes },
    ]);
    const installProof = validateCheckpointArchive(archive, manifest, LIMITS);
    const parent = await mkdtemp(path.join(tmpdir(), "runx-chk002-r2-install-"));
    try {
      const staging = path.join(parent, "stage");
      await mkdir(staging, { mode: 0o700 });
      await extractValidatedCheckpointArchive(installProof, staging);
      expect(await readFile(path.join(staging, "data", "state.bin"))).toEqual(fileBytes);
      expect(await readdir(staging)).toEqual(["data"]);
    } finally {
      await rm(parent, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// CHK002-UTF8 byte-correct PAX/USTAR encoding (#199, dispatch
// v0.4-CHK002-UTF8). Host-safe: the codec is exercised through the exported
// encoder and capture surfaces, and produced archives are decoded back to
// raw bytes. USTAR field fit must be judged in UTF-8 bytes (never JS code
// units), PAX records must carry the authoritative multibyte text verbatim,
// and a PAX-backed member's USTAR header must hold a fixed ASCII placeholder
// that always fits its field.
// ---------------------------------------------------------------------------

interface DecodedMember {
  type: string;
  /** Authoritative member path bytes (PAX `path` when present, else header). */
  pathBytes: Buffer;
  /** Authoritative symlink target bytes (PAX `linkpath` when present, else header). */
  targetBytes?: Buffer;
  headerName: string;
  headerPrefix: string;
  viaPaxPath: boolean;
  viaPaxLinkpath: boolean;
}

function nulField(bytes: Buffer): Buffer {
  const zero = bytes.indexOf(0);
  return Buffer.from(bytes.subarray(0, zero >= 0 ? zero : bytes.length));
}

function decodePaxRecords(payload: Buffer): Map<string, Buffer> {
  const attributes = new Map<string, Buffer>();
  let offset = 0;
  while (offset < payload.length) {
    let space = offset;
    while (space < payload.length && payload[space] !== 0x20) space += 1;
    const length = Number(payload.subarray(offset, space).toString("ascii"));
    if (!Number.isSafeInteger(length) || length <= 0 || offset + length > payload.length) {
      throw new Error("test decoder: malformed PAX record length");
    }
    const record = payload.subarray(space + 1, offset + length);
    if (record[record.length - 1] !== 0x0a) throw new Error("test decoder: PAX record is not newline terminated");
    const body = record.subarray(0, record.length - 1);
    const equals = body.indexOf(0x3d);
    if (equals <= 0) throw new Error("test decoder: malformed PAX record");
    attributes.set(body.subarray(0, equals).toString("ascii"), Buffer.from(body.subarray(equals + 1)));
    offset += length;
  }
  return attributes;
}

/** Byte-level inverse of the encoder: yields authoritative path/target bytes per member. */
function decodeArchiveMembers(archive: Uint8Array): DecodedMember[] {
  const view = Buffer.from(archive);
  if (view.length === 0 || view.length % 512 !== 0) throw new Error("test decoder: archive is not block aligned");
  const members: DecodedMember[] = [];
  let pending = new Map<string, Buffer>();
  let offset = 0;
  while (offset + 512 <= view.length) {
    const header = view.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    const size = Number.parseInt(nulField(header.subarray(124, 136)).toString("ascii").trim() || "0", 8);
    const type = String.fromCharCode(header[156] ?? 0);
    const dataStart = offset + 512;
    if (type === "x" || type === "g") {
      pending = decodePaxRecords(view.subarray(dataStart, dataStart + size));
      offset = dataStart + Math.ceil(size / 512) * 512;
      continue;
    }
    const headerName = nulField(header.subarray(0, 100)).toString("utf8");
    const headerPrefix = nulField(header.subarray(345, 500)).toString("utf8");
    const attributes = pending;
    pending = new Map();
    const pathBytes =
      attributes.get("path") ??
      (headerPrefix === "" ? Buffer.from(headerName, "utf8") : Buffer.from(`${headerPrefix}/${headerName}`, "utf8"));
    // Mirror the validator's canonicalization: directories carry a trailing
    // slash in the archive that is not part of the manifest path.
    const canonicalPath =
      type === "5" && pathBytes[pathBytes.length - 1] === 0x2f ? pathBytes.subarray(0, pathBytes.length - 1) : pathBytes;
    const targetBytes = type === "2" ? (attributes.get("linkpath") ?? nulField(header.subarray(157, 257))) : undefined;
    members.push({
      type,
      pathBytes: Buffer.from(canonicalPath),
      targetBytes,
      headerName,
      headerPrefix,
      viaPaxPath: attributes.has("path"),
      viaPaxLinkpath: attributes.has("linkpath"),
    });
    offset = dataStart + Math.ceil(size / 512) * 512;
  }
  if (pending.size !== 0) throw new Error("test decoder: dangling PAX records without a member");
  return members;
}

function fileEntry(path: string, bytes: Buffer) {
  return { kind: "file" as const, path, mode: 0o644, size_bytes: bytes.byteLength, sha256: sha256(bytes) };
}

/** Exactly one decoded member, or the test fixture is wrong. */
function soleMember(members: DecodedMember[]): DecodedMember {
  const member = members.at(0);
  if (member === undefined || members.length !== 1) {
    throw new Error(`test decoder: expected exactly one member, got ${members.length}`);
  }
  return member;
}

describe("CHK002-UTF8 byte-correct PAX/USTAR encoding (#199)", () => {
  it("UTF8-1: a multibyte filename over 100 UTF-8 bytes (code units far below 100) is PAX-encoded verbatim, not code-unit sliced", () => {
    // The issue's host-safe counterexample: 64 JS code units but 124 UTF-8
    // bytes. The pre-fix code-unit slice overflowed the 100-byte USTAR name
    // field with "tar field overflow"; the PAX record now carries the text.
    const name = `${"é".repeat(60)}.txt`;
    expect(name.length).toBe(64);
    expect(Buffer.byteLength(name, "utf8")).toBe(124);
    const bytes = Buffer.from("abc");
    const manifest = validatedManifest([fileEntry(name, bytes)]);
    const archive = encodeCheckpointArchiveWithFiles(manifest.entries, new Map([[name, bytes]]));
    const members = decodeArchiveMembers(archive);
    const member = soleMember(members);
    expect(member.viaPaxPath).toBe(true);
    expect(member.pathBytes.equals(Buffer.from(name, "utf8"))).toBe(true);
    expect(member.headerName).toBe("runx-path");
    // Capture-scope self-check: archive agrees with the manifest verbatim.
    expect(validateCheckpointArchive(archive, manifest, LIMITS, "capture").entry_count).toBe(1);
  });

  it("UTF8-2: a multibyte nested path that fits USTAR stays USTAR-only with a byte-correct prefix/name split", () => {
    const prefix = "é".repeat(40); // 80 bytes
    const name = `${"é".repeat(9)}.txt`; // 22 bytes
    const entryPath = `${prefix}/${name}`; // 103 bytes total: above the 100-byte single-field limit
    expect(Buffer.byteLength(entryPath, "utf8")).toBe(103);
    const bytes = Buffer.from("data");
    const manifest = validatedManifest([fileEntry(entryPath, bytes)]);
    const archive = encodeCheckpointArchiveWithFiles(manifest.entries, new Map([[entryPath, bytes]]));
    const members = decodeArchiveMembers(archive);
    const member = soleMember(members);
    expect(member.viaPaxPath).toBe(false);
    expect(member.headerPrefix).toBe(prefix);
    expect(member.headerName).toBe(name);
    // Split never damaged a code point: decoded path is the manifest text, byte for byte.
    expect(member.pathBytes.equals(Buffer.from(entryPath, "utf8"))).toBe(true);
    expect(validateCheckpointArchive(archive, manifest, LIMITS, "capture").entry_count).toBe(1);
  });

  it("UTF8-3: a multibyte path with no byte-correct USTAR split is PAX-encoded, with a directory placeholder keeping the canonical trailing slash", () => {
    const bytes = Buffer.from("x");
    // The only "/" cut leaves a 124-byte name — over the field — so PAX is required.
    const filePath = `d/${"é".repeat(60)}.txt`;
    expect(Buffer.byteLength(filePath, "utf8")).toBe(126);
    const dirPath = "é".repeat(60); // 120 bytes, no split possible
    const manifest = validatedManifest([
      { kind: "directory", path: dirPath, mode: 0o755 },
      fileEntry(filePath, bytes),
    ]);
    const archive = encodeCheckpointArchiveWithFiles(manifest.entries, new Map([[filePath, bytes]]));
    const members = decodeArchiveMembers(archive);
    expect(members).toHaveLength(2);
    const fileMember = members.find((member) => member.type === "0");
    const dirMember = members.find((member) => member.type === "5");
    expect(fileMember?.viaPaxPath).toBe(true);
    expect(fileMember?.pathBytes.equals(Buffer.from(filePath, "utf8"))).toBe(true);
    expect(fileMember?.headerName).toBe("runx-path");
    expect(dirMember?.viaPaxPath).toBe(true);
    // The raw PAX value keeps the canonical directory trailing slash...
    expect(
      Buffer.from(archive).indexOf(Buffer.from(` path=${dirPath}/\n`, "utf8"), 0, "utf8"),
    ).toBeGreaterThan(-1);
    // ...and the authoritative decoded path canonicalizes to the manifest text.
    expect(dirMember?.pathBytes.equals(Buffer.from(dirPath, "utf8"))).toBe(true);
    expect(dirMember?.headerName).toBe("runx-path/");
    expect(validateCheckpointArchive(archive, manifest, LIMITS, "capture").entry_count).toBe(2);
  });

  it("UTF8-4: a symlink target over 100 UTF-8 bytes is PAX linkpath-encoded verbatim on a runx-link placeholder", () => {
    const target = `${"é".repeat(60)}/tgt`; // 124 bytes, opaque link text
    expect(Buffer.byteLength(target, "utf8")).toBeGreaterThan(100);
    const manifest = validatedManifest([{ kind: "symlink", path: "multibyte-link", target }]);
    const archive = encodeCheckpointArchiveWithFiles(manifest.entries, new Map());
    const members = decodeArchiveMembers(archive);
    const member = soleMember(members);
    expect(member.type).toBe("2");
    expect(member.viaPaxLinkpath).toBe(true);
    expect(member.targetBytes?.equals(Buffer.from(target, "utf8"))).toBe(true);
    expect(member.headerName).toBe("multibyte-link"); // path fits: header keeps the real name...
    expect(member.viaPaxPath).toBe(false);
    // ...but the linkname field holds the fixed ASCII placeholder, never a
    // slice. The member header follows the "x" header plus its padded payload
    // block, so locate the typeflag-'2' block directly.
    const view = Buffer.from(archive);
    const linkHeaderOffset = (() => {
      for (let offset = 0; offset + 512 <= view.length; offset += 512) {
        if (view[offset + 156] === 0x32) return offset;
      }
      throw new Error("test: no symlink member header found");
    })();
    expect(nulField(view.subarray(linkHeaderOffset + 157, linkHeaderOffset + 257)).toString("utf8")).toBe("runx-link");
    // Q7 capture scope: target text stays opaque and must match the manifest.
    expect(validateCheckpointArchive(archive, manifest, LIMITS, "capture").entry_count).toBe(1);
  });

  it("UTF8-5: field-fit boundaries are byte-based — 100 UTF-8 bytes stays USTAR-only, 101 goes PAX, and a 256-byte split stays USTAR", () => {
    const fits = "a".repeat(100);
    const over = "a".repeat(101);
    const bytes = Buffer.from("b");
    const boundaryManifest = validatedManifest([fileEntry(fits, bytes)]);
    const boundaryArchive = encodeCheckpointArchiveWithFiles(boundaryManifest.entries, new Map([[fits, bytes]]));
    const boundaryMembers = decodeArchiveMembers(boundaryArchive);
    const boundaryMember = soleMember(boundaryMembers);
    expect(boundaryMember.viaPaxPath).toBe(false);
    expect(boundaryMember.headerName).toBe(fits);
    expect(validateCheckpointArchive(boundaryArchive, boundaryManifest, LIMITS, "capture").entry_count).toBe(1);

    const overManifest = validatedManifest([fileEntry(over, bytes)]);
    const overArchive = encodeCheckpointArchiveWithFiles(overManifest.entries, new Map([[over, bytes]]));
    const overMember = soleMember(decodeArchiveMembers(overArchive));
    expect(overMember.viaPaxPath).toBe(true);
    expect(overMember.pathBytes.equals(Buffer.from(over, "utf8"))).toBe(true);

    // Maximum USTAR split: 155-byte prefix + "/" + 100-byte multibyte name = 256 bytes.
    const maxPrefix = "a".repeat(155);
    const maxName = "é".repeat(50); // exactly 100 bytes
    const maxPath = `${maxPrefix}/${maxName}`;
    expect(Buffer.byteLength(maxPath, "utf8")).toBe(256);
    const maxManifest = validatedManifest([fileEntry(maxPath, bytes)]);
    const maxArchive = encodeCheckpointArchiveWithFiles(maxManifest.entries, new Map([[maxPath, bytes]]));
    const maxMember = soleMember(decodeArchiveMembers(maxArchive));
    expect(maxMember.viaPaxPath).toBe(false);
    expect(maxMember.headerPrefix).toBe(maxPrefix);
    expect(maxMember.headerName).toBe(maxName);
    expect(maxMember.pathBytes.equals(Buffer.from(maxPath, "utf8"))).toBe(true);
  });

  it("UTF8-7 (v0.4-CHK002-UTF8-R2): directory USTAR fit counts the re-appended slash — a 99-byte dir name stays USTAR with the canonical slash, while an exactly-100-byte dir name and the 155/1/100 max-split dir fall back to PAX", () => {
    // Control (c): a 99-byte directory name fits USTAR — the name field holds
    // exactly 100 bytes (name + canonical slash) and no PAX record appears.
    const ustarDir = "a".repeat(99);
    expect(Buffer.byteLength(ustarDir, "utf8")).toBe(99);
    const ustarManifest = validatedManifest([{ kind: "directory", path: ustarDir, mode: 0o755 }]);
    const ustarArchive = encodeCheckpointArchiveWithFiles(ustarManifest.entries, new Map());
    const ustarMember = soleMember(decodeArchiveMembers(ustarArchive));
    expect(ustarMember.type).toBe("5");
    expect(ustarMember.viaPaxPath).toBe(false);
    expect(ustarMember.headerName).toBe(`${ustarDir}/`);
    expect(Buffer.byteLength(ustarMember.headerName, "utf8")).toBe(100);
    expect(ustarMember.pathBytes.equals(Buffer.from(ustarDir, "utf8"))).toBe(true);
    expect(validateCheckpointArchive(ustarArchive, ustarManifest, LIMITS, "capture").entry_count).toBe(1);

    // Reviewer counterexample (a): a directory path of exactly 100 bytes. The
    // name plus the re-appended slash would be 101 bytes — an overflow of the
    // 100-byte field that used to throw "tar field overflow" — so the entry
    // takes the PAX path fallback with the directory placeholder.
    const paxDir = "a".repeat(100);
    expect(Buffer.byteLength(paxDir, "utf8")).toBe(100);
    const paxManifest = validatedManifest([{ kind: "directory", path: paxDir, mode: 0o755 }]);
    const paxArchive = encodeCheckpointArchiveWithFiles(paxManifest.entries, new Map());
    const paxMember = soleMember(decodeArchiveMembers(paxArchive));
    expect(paxMember.type).toBe("5");
    expect(paxMember.viaPaxPath).toBe(true);
    expect(paxMember.headerName).toBe("runx-path/");
    expect(paxMember.pathBytes.equals(Buffer.from(paxDir, "utf8"))).toBe(true);
    expect(validateCheckpointArchive(paxArchive, paxManifest, LIMITS, "capture").entry_count).toBe(1);

    // Max-split boundary (b): 155 + "/" + 100 = 256-byte directory path. The
    // final component fits splitUstarName but not the field together with the
    // slash, so the whole entry goes PAX.
    const maxPrefix = "a".repeat(155);
    const maxSplitDir = `${maxPrefix}/${"a".repeat(100)}`;
    expect(Buffer.byteLength(maxSplitDir, "utf8")).toBe(256);
    const maxSplitManifest = validatedManifest([{ kind: "directory", path: maxSplitDir, mode: 0o755 }]);
    const maxSplitArchive = encodeCheckpointArchiveWithFiles(maxSplitManifest.entries, new Map());
    const maxSplitMember = soleMember(decodeArchiveMembers(maxSplitArchive));
    expect(maxSplitMember.viaPaxPath).toBe(true);
    expect(maxSplitMember.headerName).toBe("runx-path/");
    expect(maxSplitMember.pathBytes.equals(Buffer.from(maxSplitDir, "utf8"))).toBe(true);
    expect(validateCheckpointArchive(maxSplitArchive, maxSplitManifest, LIMITS, "capture").entry_count).toBe(1);

    // 155/1/99 dir-split control: still USTAR with a byte-correct prefix and
    // the slashed 100-byte name field — unchanged by the R2 correction.
    const splitDir = `${maxPrefix}/${"a".repeat(99)}`;
    expect(Buffer.byteLength(splitDir, "utf8")).toBe(255);
    const splitManifest = validatedManifest([{ kind: "directory", path: splitDir, mode: 0o755 }]);
    const splitArchive = encodeCheckpointArchiveWithFiles(splitManifest.entries, new Map());
    const splitMember = soleMember(decodeArchiveMembers(splitArchive));
    expect(splitMember.viaPaxPath).toBe(false);
    expect(splitMember.headerPrefix).toBe(maxPrefix);
    expect(splitMember.headerName).toBe(`${"a".repeat(99)}/`);
    expect(splitMember.pathBytes.equals(Buffer.from(splitDir, "utf8"))).toBe(true);
    expect(validateCheckpointArchive(splitArchive, splitManifest, LIMITS, "capture").entry_count).toBe(1);
  });

  it("UTF8-8 (v0.4-CHK002-UTF8-R2): multibyte directory names at the corrected 99/100/101-byte boundary pick the right branch and never split a code point", () => {
    const dir99 = `${"é".repeat(49)}a`; // 99 UTF-8 bytes
    const dir100 = "é".repeat(50); // exactly 100 UTF-8 bytes
    const dir101 = `${"é".repeat(50)}a`; // 101 UTF-8 bytes
    expect(Buffer.byteLength(dir99, "utf8")).toBe(99);
    expect(Buffer.byteLength(dir100, "utf8")).toBe(100);
    expect(Buffer.byteLength(dir101, "utf8")).toBe(101);

    const encodeDir = (dirPath: string) => {
      const manifest = validatedManifest([{ kind: "directory", path: dirPath, mode: 0o755 }]);
      const archive = encodeCheckpointArchiveWithFiles(manifest.entries, new Map());
      return { manifest, archive, member: soleMember(decodeArchiveMembers(archive)) };
    };

    // 99 bytes: USTAR with the slash — the field holds exactly 100 bytes.
    const fits = encodeDir(dir99);
    expect(fits.member.type).toBe("5");
    expect(fits.member.viaPaxPath).toBe(false);
    expect(fits.member.headerName).toBe(`${dir99}/`);
    expect(fits.member.pathBytes.equals(Buffer.from(dir99, "utf8"))).toBe(true);
    expect(validateCheckpointArchive(fits.archive, fits.manifest, LIMITS, "capture").entry_count).toBe(1);

    // 100 bytes: name + slash = 101 > 100, so PAX fallback — pre-R2 this
    // threw "tar field overflow" on legal multibyte input.
    const boundary = encodeDir(dir100);
    expect(boundary.member.viaPaxPath).toBe(true);
    expect(boundary.member.headerName).toBe("runx-path/");
    expect(boundary.member.pathBytes.equals(Buffer.from(dir100, "utf8"))).toBe(true);
    expect(validateCheckpointArchive(boundary.archive, boundary.manifest, LIMITS, "capture").entry_count).toBe(1);

    // 101 bytes: no byte-correct USTAR fit at all → PAX, as before.
    const over = encodeDir(dir101);
    expect(over.member.viaPaxPath).toBe(true);
    expect(over.member.headerName).toBe("runx-path/");
    expect(over.member.pathBytes.equals(Buffer.from(dir101, "utf8"))).toBe(true);
    expect(validateCheckpointArchive(over.archive, over.manifest, LIMITS, "capture").entry_count).toBe(1);

    // Multibyte max-split: 155-byte prefix + "/" + exactly-100-byte multibyte
    // name = 256 bytes → PAX (was a field overflow pre-R2); the 155/1/99
    // variant stays USTAR with the slashed name field at exactly 100 bytes.
    const prefix155 = "a".repeat(155);
    const maxName100 = "é".repeat(50);
    const maxSplitDir = `${prefix155}/${maxName100}`;
    const maxSplit = encodeDir(maxSplitDir);
    expect(Buffer.byteLength(maxSplitDir, "utf8")).toBe(256);
    expect(maxSplit.member.viaPaxPath).toBe(true);
    expect(maxSplit.member.pathBytes.equals(Buffer.from(maxSplitDir, "utf8"))).toBe(true);
    expect(validateCheckpointArchive(maxSplit.archive, maxSplit.manifest, LIMITS, "capture").entry_count).toBe(1);

    const underSplitDir = `${prefix155}/${dir99}`;
    const underSplit = encodeDir(underSplitDir);
    expect(Buffer.byteLength(underSplitDir, "utf8")).toBe(255);
    expect(underSplit.member.viaPaxPath).toBe(false);
    expect(underSplit.member.headerPrefix).toBe(prefix155);
    expect(underSplit.member.headerName).toBe(`${dir99}/`);
    expect(underSplit.member.pathBytes.equals(Buffer.from(underSplitDir, "utf8"))).toBe(true);
    expect(validateCheckpointArchive(underSplit.archive, underSplit.manifest, LIMITS, "capture").entry_count).toBe(1);
  });

  it("UTF8-6: capture() of a multibyte workspace is CAPTURED and the decoded archive matches the manifest byte-for-byte (self-check PASS)", async () => {
    await withRoot(async (root) => {
      const longName = `${"é".repeat(60)}.txt`; // the issue's counterexample
      const nestedFile = `é${"ä".repeat(30)}/ö${"ü".repeat(30)}/файл.txt`; // multibyte nested path
      await mkdir(path.join(root, path.dirname(nestedFile)), { recursive: true });
      await writeFile(path.join(root, longName), "long");
      await writeFile(path.join(root, nestedFile), "nested");
      const capture = createCheckpointCapture({ limits: LIMITS });
      const result = await capture.capture(root, LIMITS);
      if (result.kind !== "CAPTURED") throw new Error(`capture must succeed: ${result.kind} ${result.detail}`);
      // CAPTURED already proves the in-capture CHK003 self-check passed.
      const byPath = new Map(result.facts.manifest.entries.map((entry) => [entry.path, entry] as const));
      expect(byPath.has(longName)).toBe(true);
      expect(byPath.has(nestedFile)).toBe(true);
      const members = decodeArchiveMembers(result.facts.archive.bytes);
      expect(members.map((member) => member.pathBytes.toString("utf8")).sort()).toEqual(
        [...byPath.keys()].sort(),
      );
      // Explicit byte-for-byte identity: decoded archive path bytes === manifest text UTF-8 bytes.
      for (const [manifestPath, entry] of byPath) {
        const member = members.find((candidate) => candidate.pathBytes.toString("utf8") === manifestPath);
        expect(member?.pathBytes.equals(Buffer.from(manifestPath, "utf8"))).toBe(true);
        if (entry.kind === "file") expect(member?.type).toBe("0");
        if (entry.kind === "directory") expect(member?.type).toBe("5");
      }
    });
  });

  it("UTF8-9 (v0.4-CHK002-UTF8-R2): capture() of a workspace whose directory name is exactly 100 bytes is CAPTURED via the PAX fallback (review #203 P1 regression)", async () => {
    await withRoot(async (root) => {
      const dir100 = "a".repeat(100); // exactly 100-byte directory path
      await mkdir(path.join(root, dir100), { recursive: true });
      await writeFile(path.join(root, "f.txt"), "seed");
      const capture = createCheckpointCapture({ limits: LIMITS });
      const result = await capture.capture(root, LIMITS);
      if (result.kind !== "CAPTURED") throw new Error(`capture must succeed: ${result.kind} ${result.detail}`);
      // CAPTURED already proves the in-capture CHK003 self-check passed; the
      // directory entry must have taken the PAX path placeholder branch.
      const byPath = new Map(result.facts.manifest.entries.map((entry) => [entry.path, entry] as const));
      expect(byPath.get(dir100)?.kind).toBe("directory");
      const members = decodeArchiveMembers(result.facts.archive.bytes);
      const dirMember = members.find((member) => member.type === "5");
      expect(dirMember?.viaPaxPath).toBe(true);
      expect(dirMember?.headerName).toBe("runx-path/");
      expect(dirMember?.pathBytes.equals(Buffer.from(dir100, "utf8"))).toBe(true);
    });
  });
});



linuxSuite("CHK002 real-Linux codec fidelity", () => {
  it("CHK002-P1: nested dirs, text/binary bytes, executable mode, relative/absolute/dangling symlinks", async () => {
    await withRoot(async (root) => {
      await mkdir(path.join(root, "bin"), { recursive: true });
      await mkdir(path.join(root, "var", "data"), { recursive: true });
      await writeFile(path.join(root, "bin", "tool"), Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x00, 0xff]));
      await chmod(path.join(root, "bin", "tool"), 0o755);
      await writeFile(path.join(root, "var", "data", "notes.txt"), Buffer.from("utf8-text\n", "utf8"));
      await symlink("bin/tool", path.join(root, "relative-link"));
      await symlink(path.join(root, "var", "data", "notes.txt"), path.join(root, "absolute-link"));
      await symlink("var/missing.target", path.join(root, "dangling-link"));
      const capture = createCheckpointCapture({ limits: LIMITS });
      const result = await capture.capture(root, LIMITS);
      expect(result.kind).toBe("CAPTURED");
      if (result.kind !== "CAPTURED") return;
      const entries = result.facts.manifest.entries;
      const byPath = new Map(entries.map((entry) => [entry.path, entry]));
      // 3 dirs (bin, var, var/data) + 2 files (bin/tool, var/data/notes.txt)
      // + 3 symlinks. This assertion was unreachable before B1-R1 (the Q7
      // conflict aborted the capture first), so the original 7 was a latent
      // fixture miscount fixed in the repair round.
      expect(entries.length).toBe(8);
      const tool = byPath.get("bin/tool");
      expect(tool).toMatchObject({ kind: "file", size_bytes: 6, mode: 0o755, sha256: sha256(Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x00, 0xff])) });
      expect(byPath.get("relative-link")).toMatchObject({ kind: "symlink", target: "bin/tool" });
      expect(byPath.get("absolute-link")).toMatchObject({ kind: "symlink", target: path.join(root, "var", "data", "notes.txt") });
      expect(byPath.get("dangling-link")).toMatchObject({ kind: "symlink", target: "var/missing.target" });
      expect(byPath.get("bin")).toMatchObject({ kind: "directory", mode: 0o755 });
      // The archive self-check passed inside capture; entry order is canonical.
      const paths = entries.map((entry) => entry.path);
      expect([...paths].sort((a, b) => (a < b ? -1 : 1))).toEqual(paths);
    });
  });

  it("CHK002-P2: identical trees captured twice are byte-identical (manifest, identity, archive)", async () => {
    const capture = createCheckpointCapture({ limits: LIMITS });
    const build = async (root: string): Promise<void> => {
      await mkdir(path.join(root, "etc"), { recursive: true });
      await writeFile(path.join(root, "etc", "conf"), Buffer.from("key=value\n", "utf8"));
      await symlink("etc/conf", path.join(root, "current"));
    };
    await withRoot(async (a) => {
      await withRoot(async (b) => {
        await build(a);
        await build(b);
        const ra = await capture.capture(a, LIMITS);
        const rb = await capture.capture(b, LIMITS);
        if (ra.kind !== "CAPTURED" || rb.kind !== "CAPTURED") throw new Error("captures must succeed");
        expect(ra.facts.identity_sha256).toBe(rb.facts.identity_sha256);
        expect(Buffer.from(ra.facts.archive.bytes).equals(Buffer.from(rb.facts.archive.bytes))).toBe(true);
      });
    });
  });

  it("CHK002-N1: a FIFO fails the whole capture with sanitized relative evidence", async () => {
    await withRoot(async (root) => {
      await mkdir(path.join(root, "srv"), { recursive: true });
      const fifo = path.join(root, "srv", "pipe");
      const { execFileSync } = await import("node:child_process");
      execFileSync("mkfifo", [fifo]);
      const outside = path.join(path.dirname(root), "chk002-n1-sentinel.txt");
      await writeFile(outside, "sentinel");
      const capture = createCheckpointCapture({ limits: LIMITS });
      const result = await capture.capture(root, LIMITS);
      expect(result).toMatchObject({ kind: "UNSUPPORTED_ENTRY", path: "srv/pipe" });
      expect(JSON.stringify(result)).not.toContain(root);
      await rm(outside, { force: true });
    });
  });

  it("CHK002-N1/DC-K4-socket: a unix socket member fails the whole capture", async () => {
    await withRoot(async (root) => {
      const net = await import("node:net");
      const server = net.createServer();
      const socketPath = path.join(root, "agent.sock");
      await new Promise<void>((resolve) => server.listen(socketPath, () => resolve()));
      try {
        const capture = createCheckpointCapture({ limits: LIMITS });
        const result = await capture.capture(root, LIMITS);
        expect(result).toMatchObject({ kind: "UNSUPPORTED_ENTRY", path: "agent.sock" });
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });
  });

  it("CHK002-N2: an outside-root sentinel is never captured or modified", async () => {
    await withRoot(async (root) => {
      const outsideDir = await mkdtemp(path.join(path.dirname(root), "runx-chk002-outside-"));
      const sentinel = path.join(outsideDir, "sentinel.txt");
      await writeFile(sentinel, "unchanged");
      await symlink(path.join(outsideDir, "sentinel.txt"), path.join(root, "escape-link"));
      const capture = createCheckpointCapture({ limits: LIMITS });
      const result = await capture.capture(root, LIMITS);
      expect(result.kind).toBe("CAPTURED");
      if (result.kind !== "CAPTURED") return;
      const link = result.facts.manifest.entries.find((entry) => entry.path === "escape-link");
      expect(link).toMatchObject({ kind: "symlink" });
      expect(await readFile(sentinel, "utf8")).toBe("unchanged");
      const capturedOutside = result.facts.manifest.entries.filter((entry) => entry.path.includes("sentinel"));
      expect(capturedOutside).toEqual([]);
      await rm(outsideDir, { recursive: true, force: true });
    });
  });

  it("CHK002-DC-K5-symlink-escape: dangling/escaping link text is recorded and the target is never read", async () => {
    await withRoot(async (root) => {
      await symlink("../../../../etc/hostname", path.join(root, "host-link"));
      const capture = createCheckpointCapture({ limits: LIMITS });
      const result = await capture.capture(root, LIMITS);
      expect(result.kind).toBe("CAPTURED");
      if (result.kind !== "CAPTURED") return;
      expect(result.facts.manifest.entries).toHaveLength(1);
      expect(result.facts.manifest.entries[0]).toMatchObject({ kind: "symlink", target: "../../../../etc/hostname" });
    });
  });

  it("CHK002-N3: total-byte and entry quotas fail whole on real Linux", async () => {
    await withRoot(async (root) => {
      await writeFile(path.join(root, "a.bin"), Buffer.alloc(600, 1));
      await writeFile(path.join(root, "b.bin"), Buffer.alloc(600, 2));
      const capture = createCheckpointCapture({
        limits: WorkspaceManifestLimitsSchema.parse({ max_entries: 100, max_file_bytes: 1024, max_total_file_bytes: 1000 }),
      });
      expect((await capture.capture(root)).kind).toBe("QUOTA_EXCEEDED");
    });
  });

  it("CHK002-EXT4: when the ext4 gate is set, the private TMPDIR is really ext4", async () => {
    if (process.env.RUNX_CHK002_EXT4 !== "1") return;
    const probe = await statfs(tmpdir());
    expect(Number(probe.type)).toBe(EXT4_SUPER_MAGIC);
  });
});

// Root-only privileged fixtures: each describe owns and removes its own
// device/mount fixtures; they never touch shared services or host networking.
rootSuite("CHK002 privileged root-only fixtures (WSL root)", () => {
  it("CHK002-N1/DC-K4-device: a character device fails the whole capture", async () => {
    await withRoot(async (root) => {
      // /dev/null-shaped character device: S_IFCHR (0o020000), major 1, minor 3.
      const { execFileSync } = await import("node:child_process");
      execFileSync("mknod", [path.join(root, "zero-node"), "c", "1", "3"]);
      const capture = createCheckpointCapture({ limits: LIMITS });
      const result = await capture.capture(root, LIMITS);
      expect(result).toMatchObject({ kind: "UNSUPPORTED_ENTRY", path: "zero-node" });
    });
  });

  it("CHK002-N2/DC-K5-foreign-device: a foreign mount is excluded and never traversed", async () => {
    await withRoot(async (root) => {
      const foreign = path.join(root, "foreign");
      await mkdir(foreign, { recursive: true });
      const { execFileSync } = await import("node:child_process");
      // True different-device mount: tmpfs carries its own st_dev. A same-fs
      // bind mount shares st_dev with the root and proves nothing (the b1r1
      // fixture defect this test repairs).
      execFileSync("mount", ["-t", "tmpfs", "tmpfs", foreign]);
      try {
        await writeFile(path.join(foreign, "secret.txt"), "foreign");
        const rootDev = Number((await lstat(root)).dev);
        const foreignDev = Number((await lstat(foreign)).dev);
        expect(foreignDev).not.toBe(rootDev);
        await writeFile(path.join(root, "local.txt"), "local");
        const capture = createCheckpointCapture({ limits: LIMITS });
        const result = await capture.capture(root, LIMITS);
        expect(result.kind).toBe("CAPTURED");
        if (result.kind !== "CAPTURED") return;
        const paths = result.facts.manifest.entries.map((entry) => entry.path);
        expect(paths).toContain("local.txt");
        expect(paths.some((entry) => entry.startsWith("foreign"))).toBe(false);
        expect(result.facts.excluded_foreign_paths).toEqual(["foreign"]);
        // The foreign subtree was never read or modified.
        expect(await readFile(path.join(foreign, "secret.txt"), "utf8")).toBe("foreign");
      } finally {
        execFileSync("umount", [foreign]);
      }
    });
  });

  it("CHK002-R2/DC-K5-foreign-file: a regular FILE on a foreign device is excluded and never read (R2 P1-02)", async () => {
    await withRoot(async (root) => {
      const { execFileSync } = await import("node:child_process");
      const foreignDir = path.join(root, "foreign-fs");
      await mkdir(foreignDir, { recursive: true });
      // True different-device tmpfs backing for the foreign file.
      execFileSync("mount", ["-t", "tmpfs", "tmpfs", foreignDir]);
      const secret = "foreign-file-secret-bytes";
      const sourceFile = path.join(foreignDir, "secret.txt");
      await writeFile(sourceFile, secret);
      // Bind-mount the tmpfs FILE as a plain regular file directly inside the
      // workspace's root directory: lstat then reports the tmpfs st_dev, so the
      // walker must exclude it exactly like a foreign mount — before any
      // open/read (K5: every traversed directory/file st_dev).
      const mountedFile = path.join(root, "foreign-file.txt");
      execFileSync("touch", [mountedFile]);
      execFileSync("mount", ["--bind", sourceFile, mountedFile]);
      try {
        const rootDev = Number((await lstat(root)).dev);
        const fileDev = Number((await lstat(mountedFile)).dev);
        expect(fileDev).not.toBe(rootDev); // oracle: the file really is foreign-device
        await writeFile(path.join(root, "local.txt"), "local");
        const capture = createCheckpointCapture({ limits: LIMITS });
        const result = await capture.capture(root, LIMITS);
        expect(result.kind).toBe("CAPTURED");
        if (result.kind !== "CAPTURED") return;
        const paths = result.facts.manifest.entries.map((entry) => entry.path);
        expect(paths).toContain("local.txt");
        expect(paths).not.toContain("foreign-file.txt");
        // Both fences fired: the bind-mounted FILE by the foreign-device file
        // fence, and its tmpfs backing directory by the foreign-directory fence.
        expect(result.facts.excluded_foreign_paths).toEqual(["foreign-file.txt", "foreign-fs"]);
        // Zero bytes of the foreign file exist anywhere in the archive.
        expect(Buffer.from(result.facts.archive.bytes).toString("latin1").includes(secret)).toBe(false);
        // The foreign file was never read or modified.
        expect(await readFile(mountedFile, "utf8")).toBe(secret);
      } finally {
        execFileSync("umount", [mountedFile]);
        execFileSync("umount", [foreignDir]);
      }
    });
  });
});
