import { createHash } from "node:crypto";
import { chmod, lstat, mkdir, mkdtemp, readFile, readlink, rename, rm, stat, statfs, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  cleanupCheckpointStaging,
  createCheckpointRestorer,
  installValidatedCheckpointRestore,
  verifyStagedCheckpointRestore,
  type CheckpointRestoreInput,
  type ValidatedStagedRestore,
} from "../src/checkpoint-restore.ts";

const runRealLinux = process.platform === "linux" && process.env.RUNX_CHK003_REAL_LINUX === "1";
const suite = runRealLinux ? describe : describe.skip;
const DIGEST = `sha256:${"b".repeat(64)}`;
const LIMITS = { max_entries: 100, max_file_bytes: 1024 * 1024, max_total_file_bytes: 4 * 1024 * 1024 };
const EXT4_SUPER_MAGIC = 0xef53;

function sha(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function field(block: Buffer, offset: number, length: number, value: string): void {
  block.fill(0, offset, offset + length);
  block.write(value, offset, Math.min(length, Buffer.byteLength(value)), "utf8");
}

function octal(block: Buffer, offset: number, length: number, value: number): void {
  field(block, offset, length, `${value.toString(8).padStart(length - 1, "0").slice(-(length - 1))}\0`);
}

function archive(entries: Array<{ path: string; kind: "directory" | "file" | "symlink"; mode?: number; bytes?: Uint8Array; target?: string }>): Uint8Array {
  const chunks: Buffer[] = [];
  for (const entry of entries) {
    const bytes = Buffer.from(entry.bytes ?? []);
    const header = Buffer.alloc(512);
    field(header, 0, 100, entry.path + (entry.kind === "directory" ? "/" : ""));
    octal(header, 100, 8, entry.mode ?? (entry.kind === "directory" ? 0o755 : 0o644));
    octal(header, 108, 8, 0);
    octal(header, 116, 8, 0);
    octal(header, 124, 12, entry.kind === "file" ? bytes.length : 0);
    octal(header, 136, 12, 0);
    header.fill(0x20, 148, 156);
    header[156] = entry.kind === "file" ? 0x30 : entry.kind === "directory" ? 0x35 : 0x32;
    if (entry.target) field(header, 157, 100, entry.target);
    field(header, 257, 6, "ustar");
    field(header, 263, 2, "00");
    let checksum = 0;
    for (const byte of header) checksum += byte;
    header.write(checksum.toString(8).padStart(6, "0"), 148, 6, "ascii");
    header[154] = 0;
    header[155] = 0x20;
    chunks.push(header, bytes);
    const padding = (512 - (bytes.length % 512)) % 512;
    if (padding) chunks.push(Buffer.alloc(padding));
  }
  chunks.push(Buffer.alloc(1024));
  return Buffer.concat(chunks);
}

interface StaleProofHarness {
  parent: string;
  staging: string;
  target: string;
  tool: string;
  link: string | undefined;
  proof: ValidatedStagedRestore;
}

async function staleProofHarness(withSymlink = false): Promise<StaleProofHarness> {
  const parent = await mkdtemp(path.join(os.tmpdir(), "runx-chk003-stale-proof-"));
  const staging = path.join(parent, "stage");
  const target = path.join(parent, "workspace");
  await mkdir(staging, { mode: 0o700 });
  await chmod(staging, 0o700);
  const bin = path.join(staging, "bin");
  await mkdir(bin, { mode: 0o755 });
  await chmod(bin, 0o755);
  const tool = path.join(bin, "tool");
  const bytes = Buffer.from([0, 1, 2, 3, 255, 10]);
  await writeFile(tool, bytes);
  await chmod(tool, 0o755);
  const link = withSymlink ? path.join(staging, "current") : undefined;
  if (link !== undefined) await symlink("bin/tool", link);
  const entries: Array<Record<string, unknown>> = [
    { kind: "directory", path: "bin", mode: 0o755 },
    { kind: "file", path: "bin/tool", mode: 0o755, size_bytes: bytes.byteLength, sha256: sha(bytes) },
  ];
  if (link !== undefined) entries.push({ kind: "symlink", path: "current", target: "bin/tool" });
  const manifest = { contract_version: "0.4.0-workspace-r1", root: "/workspace", entries };
  const manifestDigest = sha(Buffer.from(JSON.stringify(manifest)));
  const proof = await verifyStagedCheckpointRestore(staging, manifest as never, target, manifestDigest);
  return { parent, staging, target, tool, link, proof };
}

async function expectStaleProofRefusal(
  mutate: (harness: StaleProofHarness) => Promise<readonly string[] | void>,
  withSymlink = false,
): Promise<void> {
  const h = await staleProofHarness(withSymlink);
  const extras: string[] = [];
  try {
    const returned = await mutate(h);
    if (returned !== undefined) extras.push(...returned);
    await expect(
      installValidatedCheckpointRestore(h.proof, h.target, { compatible: true, descriptor: {} as never } as never),
    ).rejects.toThrow();
    await expect(lstat(h.target)).rejects.toMatchObject({ code: "ENOENT" });
    await cleanupCheckpointStaging(h.staging);
    await cleanupCheckpointStaging(h.staging);
    await expect(lstat(h.staging)).rejects.toMatchObject({ code: "ENOENT" });
    for (const extra of extras) {
      await rm(extra, { recursive: true, force: true });
    }
  } finally {
    await rm(h.parent, { recursive: true, force: true });
  }
}

suite("CHK003 real Linux tuple", () => {
  it("CHK003-P1 / CHK003-P2 restores bytes mode directories symlink and leaves outside sentinel untouched", async () => {
    const parent = await mkdtemp(path.join(os.tmpdir(), "runx-chk003-linux-"));
    try {
      const [kernelRelease, osRelease, filesystem] = await Promise.all([
        readFile("/proc/sys/kernel/osrelease", "utf8"),
        readFile("/etc/os-release", "utf8"),
        statfs(parent),
      ]);
      expect(kernelRelease.toLowerCase()).toContain("microsoft");
      expect(osRelease).toMatch(/^ID=ubuntu$/m);
      expect(filesystem.type).toBe(EXT4_SUPER_MAGIC);
      const parentDevice = (await stat(parent)).dev;

      const fileBytes = Buffer.from([0, 255, 13, 10, 1, 2, 3]);
      const tarBytes = archive([
        { path: "bin", kind: "directory", mode: 0o755 },
        { path: "bin/tool", kind: "file", mode: 0o755, bytes: fileBytes },
        { path: "current", kind: "symlink", target: "bin/tool" },
      ]);
      const manifest = {
        contract_version: "0.4.0-workspace-r1",
        root: "/workspace",
        entries: [
          { kind: "directory", path: "bin", mode: 0o755 },
          { kind: "file", path: "bin/tool", mode: 0o755, size_bytes: fileBytes.length, sha256: sha(fileBytes) },
          { kind: "symlink", path: "current", target: "bin/tool" },
        ],
      };
      const manifestBytes = Buffer.from(JSON.stringify(manifest));
      const descriptor = {
        contract_version: "0.4.0-chk001-r1",
        checkpoint_id: "checkpoint-linux",
        tenant: "tenant-a",
        env_id: "env-linux",
        checkpoint_revision: 7,
        workspace_contract_version: "0.4.0-workspace-r1",
        runtime: { revision_id: "runtime-linux", platform: "linux/amd64", manifest_digest: DIGEST },
        archive: { sha256: sha(tarBytes), size_bytes: tarBytes.byteLength, object_ref: { storage_key: "archive", version_id: null } },
        manifest: { sha256: sha(manifestBytes), size_bytes: manifestBytes.byteLength, entry_count: 3, object_ref: { storage_key: "manifest", version_id: null } },
        produced_by: { op_id: "op-linux", owner_id: "owner-linux", generation: 1, state_version: 0 },
        committed_at: "2026-10-03T00:00:00Z",
      };
      const revision = {
        contract_version: "0.4.0-rt001-r1",
        revision_id: "runtime-linux",
        tenant: "tenant-a",
        visibility: "tenant",
        source_kind: "prebuilt",
        source_id: null,
        build_id: null,
        prebuilt_index: "example.invalid/runx/runtime:linux",
        platform: "linux/amd64",
        repository: "example.invalid/runx/runtime",
        manifest_digest: DIGEST,
        manifest_media_type: "application/vnd.oci.image.manifest.v1+json",
        config_image_id: null,
        requirements: { kernel_min: null, libc: null },
        provenance_ref: null,
        evidence_ref: null,
        created_at: "2026-10-03T00:00:00Z",
        state: "READY",
        publication: { complete: true, platform_verified: true, verified_at: "2026-10-03T00:00:00Z" },
        build_token: "build-token",
        input_fingerprint: "input-fingerprint",
        error: null,
      };
      const objects = new Map<string, Uint8Array>([["archive", tarBytes], ["manifest", manifestBytes]]);
      const sentinel = path.join(parent, "outside-sentinel");
      await writeFile(sentinel, "untouched");
      const targetRoot = path.join(parent, "workspace");
      const restorer = createCheckpointRestorer({
        storage: {
          getBytes: async (key) => objects.get(key),
          head: async (key) => {
            const bytes = objects.get(key);
            return bytes === undefined ? undefined : { size_bytes: bytes.byteLength };
          },
        },
        resolveRuntimeRevision: async () => revision as never,
        limits: { policy: LIMITS, worker: LIMITS },
        stagingParent: parent,
      });
      const input = {
        tenant: "tenant-a",
        env_id: "env-linux",
        current_ref: { checkpoint_id: "checkpoint-linux", checkpoint_revision: 7 },
        workspace_contract_version: "0.4.0-workspace-r1",
        runtime_revision_id: "runtime-linux",
        runtime_platform: "linux/amd64",
        runtime_manifest_digest: DIGEST,
        descriptor,
        targetRoot,
        runtimeLimits: LIMITS,
      } as CheckpointRestoreInput;
      const beforeSentinel = sha(await readFile(sentinel));
      const outcome = await restorer.restore(input);
      expect(outcome.status).toBe("INSTALLED");
      expect((await stat(targetRoot)).dev).toBe(parentDevice);
      expect(await readFile(path.join(targetRoot, "bin/tool"))).toEqual(fileBytes);
      expect((await lstat(path.join(targetRoot, "bin/tool"))).mode & 0o777).toBe(0o755);
      expect(await readlink(path.join(targetRoot, "current"))).toBe("bin/tool");
      expect(sha(await readFile(sentinel))).toBe(beforeSentinel);
      expect(await readFile(objects.has("archive") ? sentinel : "never")).toEqual(Buffer.from("untouched"));
    } finally {
      await rm(parent, { recursive: true, force: true });
    }
  });

  it("CHK003-DC-K2-STALE-PROOF-SIZE-HASH refuses a different-size file overwrite before rename", async () => {
    await expectStaleProofRefusal(async (h) => {
      await writeFile(h.tool, Buffer.from("different-size"));
    });
  });

  it("CHK003-DC-K2-STALE-PROOF-SAME-SIZE-BYTES refuses same-size different bytes before rename", async () => {
    await expectStaleProofRefusal(async (h) => {
      await writeFile(h.tool, Buffer.from([9, 8, 7, 6, 5, 4]));
    });
  });

  it("CHK003-DC-K2-STALE-PROOF-EXTRA-MEMBER refuses an added member before rename", async () => {
    await expectStaleProofRefusal(async (h) => {
      await writeFile(path.join(h.staging, "extra"), "x");
    });
  });

  it("CHK003-DC-K2-STALE-PROOF-MODE refuses chmod after validation before rename", async () => {
    await expectStaleProofRefusal(async (h) => {
      await chmod(h.tool, 0o600);
    });
  });

  it("CHK003-DC-K2-STALE-PROOF-SYMLINK-TARGET refuses a retargeted symlink before rename", async () => {
    await expectStaleProofRefusal(async (h) => {
      if (h.link === undefined) throw new Error("symlink fixture missing");
      await rm(h.link);
      await symlink("bin", h.link);
    }, true);
  });

  it("CHK003-SEC1-STALE-PROOF-SYMLINK-RETARGET-ABSOLUTE refuses an absolute retarget minted-safe then swapped before rename", async () => {
    await expectStaleProofRefusal(async (h) => {
      if (h.link === undefined) throw new Error("symlink fixture missing");
      await rm(h.link);
      await symlink("/etc/hostname", h.link);
    }, true);
  });

  it("CHK003-DC-K2-STALE-PROOF-KIND refuses file replacement with a directory before rename", async () => {
    await expectStaleProofRefusal(async (h) => {
      await rm(h.tool);
      await mkdir(h.tool);
    });
  });

  it("CHK003-DC-K2-STALE-PROOF-MEMBER-INODE refuses same bytes/mode on a different inode", async () => {
    await expectStaleProofRefusal(async (h) => {
      const backup = path.join(h.parent, "old-tool-inode");
      await rename(h.tool, backup);
      await writeFile(h.tool, Buffer.from([0, 1, 2, 3, 255, 10]));
      await chmod(h.tool, 0o755);
      return [backup];
    });
  });

  it("CHK003-DC-K2-STALE-PROOF-ROOT-INODE refuses a staging-root swap at the same path", async () => {
    await expectStaleProofRefusal(async (h) => {
      const oldRoot = `${h.staging}-old`;
      await rename(h.staging, oldRoot);
      await mkdir(h.staging, { mode: 0o700 });
      await chmod(h.staging, 0o700);
      await mkdir(path.join(h.staging, "bin"), { mode: 0o755 });
      await chmod(path.join(h.staging, "bin"), 0o755);
      await writeFile(path.join(h.staging, "bin/tool"), Buffer.from([0, 1, 2, 3, 255, 10]));
      await chmod(path.join(h.staging, "bin/tool"), 0o755);
      return [oldRoot];
    });
  });
});
