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
 */
import { createHash } from "node:crypto";
import { chmod, lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile, statfs } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  EcfError,
  EnvironmentAgentCapabilitySchema,
  WORKSPACE_CONTRACT_VERSION,
  WorkspaceManifestLimitsSchema,
} from "@ecf/contracts";
import type { ImmutableObjectRef } from "@ecf/contracts";
import {
  CheckpointSaveCaptureCommandSchema,
  createCheckpointCapture,
  sanitizeOutcome,
} from "../src/checkpoint-capture.ts";
import type { CheckpointPutAuthority } from "../src/checkpoint-capture.ts";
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
      expect(entries.length).toBe(7);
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
      const backing = path.join(path.dirname(root), "runx-chk002-foreign-src");
      await mkdir(foreign, { recursive: true });
      await mkdir(backing, { recursive: true });
      await writeFile(path.join(backing, "secret.txt"), "foreign");
      const { execFileSync } = await import("node:child_process");
      execFileSync("mount", ["--bind", backing, foreign]);
      try {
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
      } finally {
        execFileSync("umount", [foreign]);
        await rm(backing, { recursive: true, force: true });
      }
    });
  });
});
