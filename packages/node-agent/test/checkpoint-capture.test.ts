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
  poll: () => Promise<null> = async () => null,
): EnvironmentRunner {
  return new EnvironmentRunner({
    agentId: "agent-chk002",
    agentEpoch: 1,
    incarnationId,
    transport: { async poll() { return poll(); }, async result() { return { ack: true, disposition: "accepted", reason: null }; } },
    oci: {} as ConstructorParameters<typeof EnvironmentRunner>[0]["oci"],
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

  it("CHK002-NOT-QUIESCENT: capture is unreachable while an owner poll is in flight", async () => {
    await withRoot(async (root) => {
      const workspace = ownerWorkspacePath(root, { env_id: "env-chk002", generation: 1, owner_id: "own-chk002" });
      await mkdir(workspace, { recursive: true });
      await writeFile(path.join(workspace, "f.txt"), Buffer.from("x"));
      let release: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const runner = testRunner(root, "inc-chk002", async () => {
        await gate;
        return null;
      });
      runner.registerCheckpointSaveCaptureHandler({ put: fsPutAuthority(root) });
      const inFlight = runner.runOnce();
      await new Promise((resolve) => setTimeout(resolve, 25));
      const outcome = await runner.handleCheckpointSaveCapture(captureCommand());
      expect(outcome).toMatchObject({ disposition: "NOT_QUIESCENT" });
      release();
      await inFlight;
      // Quiescent again: the same command now captures.
      const captured = await runner.handleCheckpointSaveCapture(captureCommand());
      expect(captured.disposition).toBe("CAPTURED");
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
// Real-Linux codec fidelity tuple (RUNX_CHK002_REAL_LINUX=1).
// ---------------------------------------------------------------------------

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
