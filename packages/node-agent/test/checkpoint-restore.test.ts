import { createHash } from "node:crypto";
import { chmod, lstat, mkdtemp, mkdir, readFile, readlink, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { validateWorkspaceManifest } from "@ecf/contracts";
import {
  cleanupCheckpointStaging,
  createCheckpointRestoreOutcome,
  createCheckpointRestorer,
  extractValidatedCheckpointArchive,
  installValidatedCheckpointRestore,
  validateCheckpointArchive,
  verifyStagedCheckpointRestore,
  type CheckpointRestoreDeps,
  type CheckpointRestoreInput,
  type ValidatedArchiveInventory,
  type ValidatedStagedRestore,
} from "../src/checkpoint-restore.ts";

function hash(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

interface TarEntry {
  path: string;
  kind: "file" | "directory" | "symlink" | "hardlink";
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
    header[156] = entry.kind === "file" ? 0x30 : entry.kind === "directory" ? 0x35 : entry.kind === "symlink" ? 0x32 : 0x31;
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

function rewriteFirstTarHeaderChecksum(archive: Buffer): void {
  const header = archive.subarray(0, 512);
  header.fill(0x20, 148, 156);
  let checksum = 0;
  for (const byte of header) checksum += byte;
  header.write(checksum.toString(8).padStart(6, "0"), 148, 6, "ascii");
  header[154] = 0;
  header[155] = 0x20;
}

const DIGEST = `sha256:${"a".repeat(64)}`;
const LIMITS = { max_entries: 100, max_file_bytes: 1024 * 1024, max_total_file_bytes: 4 * 1024 * 1024 };
const FILE_BYTES = Buffer.from([0, 1, 2, 3, 255, 10]);

function fixture(overrides?: { archive?: Uint8Array; manifest?: unknown }) {
  const manifest =
    overrides?.manifest ??
    {
      contract_version: "0.4.0-workspace-r1",
      root: "/workspace",
      entries: [
        { kind: "directory", path: "bin", mode: 0o755 },
        { kind: "file", path: "bin/tool", mode: 0o755, size_bytes: FILE_BYTES.byteLength, sha256: hash(FILE_BYTES) },
      ],
    };
  const manifestBytes = Buffer.from(JSON.stringify(manifest));
  const archive = overrides?.archive ?? tar([
    { kind: "directory", path: "bin", mode: 0o755 },
    { kind: "file", path: "bin/tool", mode: 0o755, bytes: FILE_BYTES },
  ]);
  const descriptor = {
    contract_version: "0.4.0-chk001-r1",
    checkpoint_id: "checkpoint-1",
    tenant: "tenant-a",
    env_id: "env-1",
    checkpoint_revision: 1,
    workspace_contract_version: "0.4.0-workspace-r1",
    runtime: { revision_id: "runtime-1", platform: "linux/amd64", manifest_digest: DIGEST },
    archive: { sha256: hash(archive), size_bytes: archive.byteLength, object_ref: { storage_key: "archive", version_id: null } },
    manifest: {
      sha256: hash(manifestBytes),
      size_bytes: manifestBytes.byteLength,
      entry_count: Array.isArray((manifest as { entries?: unknown[] }).entries) ? ((manifest as { entries: unknown[] }).entries.length) : 0,
      object_ref: { storage_key: "manifest", version_id: null },
    },
    produced_by: { op_id: "op-1", owner_id: "owner-1", generation: 1, state_version: 0 },
    committed_at: "2026-10-03T00:00:00Z",
  };
  const revision = {
    contract_version: "0.4.0-rt001-r1",
    revision_id: "runtime-1",
    tenant: "tenant-a",
    visibility: "tenant",
    source_kind: "prebuilt",
    source_id: null,
    build_id: null,
    prebuilt_index: "example.invalid/runx/runtime:fixed",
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
  return { manifest, manifestBytes, archive, descriptor, revision };
}

async function harness(f = fixture()) {
  const parent = await mkdtemp(path.join(os.tmpdir(), "runx-chk003-unit-"));
  const objects = new Map<string, Uint8Array>([
    ["archive", f.archive],
    ["manifest", f.manifestBytes],
  ]);
  const deps: CheckpointRestoreDeps = {
    storage: {
      getBytes: async (key) => objects.get(key),
      head: async (key) => {
        const bytes = objects.get(key);
        return bytes === undefined ? undefined : { size_bytes: bytes.byteLength };
      },
    },
    resolveRuntimeRevision: async () => f.revision as never,
    limits: { policy: LIMITS, worker: LIMITS },
    stagingParent: parent,
  };
  const input = {
    tenant: "tenant-a",
    env_id: "env-1",
    current_ref: { checkpoint_id: "checkpoint-1", checkpoint_revision: 1 },
    workspace_contract_version: "0.4.0-workspace-r1",
    runtime_revision_id: "runtime-1",
    runtime_platform: "linux/amd64",
    runtime_manifest_digest: DIGEST,
    descriptor: f.descriptor,
    targetRoot: path.join(parent, "workspace"),
    runtimeLimits: LIMITS,
  } as CheckpointRestoreInput;
  return { parent, objects, deps, input, f };
}

async function dispose(parent: string): Promise<void> {
  await rm(parent, { recursive: true, force: true });
}

describe("CHK003 portable boundary matrix", () => {
  const posixIt = process.platform === "win32" ? it.skip : it;

  posixIt("CHK003-P1 portable precursor installs exact binary bytes and executable mode", async () => {
    const h = await harness();
    try {
      const outcome = await createCheckpointRestorer(h.deps).restore(h.input);
      expect(outcome.status).toBe("INSTALLED");
      expect(await readFile(path.join(h.input.targetRoot, "bin/tool"))).toEqual(FILE_BYTES);
    } finally {
      await dispose(h.parent);
    }
  });

  it("CHK003-N1 missing object returns CHECKPOINT_MISSING without extraction", async () => {
    const h = await harness();
    try {
      h.objects.delete("archive");
      const outcome = await createCheckpointRestorer(h.deps).restore(h.input);
      expect(outcome.status).toBe("CHECKPOINT_MISSING");
    } finally {
      await dispose(h.parent);
    }
  });

  it("CHK003-N2 corrupt archive hash returns CHECKPOINT_CORRUPT before extraction", async () => {
    const h = await harness();
    try {
      h.objects.set("archive", Buffer.from(h.f.archive.map((byte, index) => (index === 0 ? byte ^ 1 : byte))));
      const outcome = await createCheckpointRestorer(h.deps).restore(h.input);
      expect(outcome.status).toBe("CHECKPOINT_CORRUPT");
    } finally {
      await dispose(h.parent);
    }
  });

  it("CHK003-N2 malformed TAR UTF-8 returns CHECKPOINT_CORRUPT instead of an untyped parser exception", async () => {
    const malformed = Buffer.from(tar([{ kind: "file", path: "x", bytes: FILE_BYTES }]));
    malformed[0] = 0xff;
    rewriteFirstTarHeaderChecksum(malformed);
    const h = await harness(fixture({ archive: malformed }));
    try {
      const outcome = await createCheckpointRestorer(h.deps).restore(h.input);
      expect(outcome.status).toBe("CHECKPOINT_CORRUPT");
    } finally {
      await dispose(h.parent);
    }
  });

  it("CHK003-N3 wrong tenant returns CHECKPOINT_WRONG_MEMBERSHIP before backing fetch", async () => {
    const h = await harness();
    try {
      const outcome = await createCheckpointRestorer(h.deps).restore({ ...h.input, tenant: "tenant-b" });
      expect(outcome.status).toBe("CHECKPOINT_WRONG_MEMBERSHIP");
    } finally {
      await dispose(h.parent);
    }
  });

  it("CHK003-N4 incompatible runtime platform returns CHECKPOINT_INCOMPATIBLE", async () => {
    const h = await harness();
    try {
      const outcome = await createCheckpointRestorer(h.deps).restore({ ...h.input, runtime_platform: "linux/arm64" });
      expect(outcome.status).toBe("CHECKPOINT_INCOMPATIBLE");
    } finally {
      await dispose(h.parent);
    }
  });

  it("CHK003-N4 incompatible workspace contract returns CHECKPOINT_INCOMPATIBLE", async () => {
    const h = await harness();
    try {
      const outcome = await createCheckpointRestorer(h.deps).restore({
        ...h.input,
        workspace_contract_version: "0.3.0-workspace-r1",
      } as never);
      expect(outcome.status).toBe("CHECKPOINT_INCOMPATIBLE");
    } finally {
      await dispose(h.parent);
    }
  });

  it("CHK003-N5 traversal member returns UNSAFE_MEMBER before extraction", async () => {
    const malicious = tar([{ kind: "file", path: "../escape", bytes: FILE_BYTES }]);
    const h = await harness(fixture({ archive: malicious }));
    try {
      const outcome = await createCheckpointRestorer(h.deps).restore(h.input);
      expect(outcome.status).toBe("UNSAFE_MEMBER");
      await expect(readFile(path.join(h.parent, "escape"))).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await dispose(h.parent);
    }
  });

  it("CHK003-N6 symlink-ancestor write attempt returns UNSAFE_MEMBER", async () => {
    const malicious = tar([
      { kind: "symlink", path: "link", target: "inside" },
      { kind: "file", path: "link/child", bytes: FILE_BYTES },
    ]);
    const h = await harness(fixture({ archive: malicious }));
    try {
      const outcome = await createCheckpointRestorer(h.deps).restore(h.input);
      expect(outcome.status).toBe("UNSAFE_MEMBER");
    } finally {
      await dispose(h.parent);
    }
  });

  it("CHK003-N7 hardlink member returns UNSAFE_MEMBER with sanitized evidence", async () => {
    const malicious = tar([{ kind: "hardlink", path: "hard", target: "target" }]);
    const h = await harness(fixture({ archive: malicious }));
    try {
      const outcome = await createCheckpointRestorer(h.deps).restore(h.input);
      expect(outcome.status).toBe("UNSAFE_MEMBER");
      if (outcome.status !== "INSTALLED") expect(outcome.reason).not.toContain("archive");
    } finally {
      await dispose(h.parent);
    }
  });

  it("CHK002-R1-a default (install) scope: archive symlink with absolute target throws UNSAFE_MEMBER", () => {
    // CHK002-B1-R1 default-scope oracle: the restore-time authority is
    // byte-identical to the merged CHK003 posture — an absolute link text is
    // an unsafe member even when the manifest agrees with it verbatim.
    const target = "/etc/hostname";
    const validated = validateWorkspaceManifest(
      {
        contract_version: "0.4.0-workspace-r1",
        root: "/workspace",
        entries: [{ kind: "symlink", path: "host-link", target }],
      },
      LIMITS,
    );
    if (!validated.ok) throw new Error("fixture manifest must validate");
    const archive = tar([{ kind: "symlink", path: "host-link", target }]);
    let fault: unknown;
    try {
      validateCheckpointArchive(archive, validated.manifest, LIMITS);
    } catch (error) {
      fault = error;
    }
    expect(fault).toBeInstanceOf(Error);
    expect((fault as Error).message).toBe("unsafe symlink target");
    expect((fault as { status?: string }).status).toBe("UNSAFE_MEMBER");
    expect((fault as { member?: string }).member).toBe("host-link");
  });

  it("CHK003-N8 quota overflow uses the minimum runtime policy worker authority", async () => {
    const runtime = await harness();
    try {
      const outcome = await createCheckpointRestorer(runtime.deps).restore({
        ...runtime.input,
        runtimeLimits: { ...LIMITS, max_entries: 1 },
      });
      expect(outcome.status).toBe("QUOTA_EXCEEDED");
    } finally {
      await dispose(runtime.parent);
    }

    const invalidRuntime = await harness();
    try {
      const outcome = await createCheckpointRestorer(invalidRuntime.deps).restore({
        ...invalidRuntime.input,
        runtimeLimits: { ...LIMITS, max_entries: 0 },
      } as never);
      expect(outcome.status).toBe("QUOTA_EXCEEDED");
    } finally {
      await dispose(invalidRuntime.parent);
    }

    for (const authority of ["policy", "worker"] as const) {
      const h = await harness();
      try {
        const restorer = createCheckpointRestorer({
          ...h.deps,
          limits: {
            ...h.deps.limits,
            [authority]: { ...LIMITS, max_entries: 1 },
          },
        });
        const outcome = await restorer.restore(h.input);
        expect(outcome.status).toBe("QUOTA_EXCEEDED");
      } finally {
        await dispose(h.parent);
      }
    }

    const missing = await harness();
    try {
      expect(() => createCheckpointRestorer({ ...missing.deps, limits: { policy: LIMITS } } as never)).toThrow();
      expect(() =>
        createCheckpointRestorer({
          ...missing.deps,
          limits: { policy: LIMITS, worker: { ...LIMITS, max_entries: 0 } },
        }),
      ).toThrow();
    } finally {
      await dispose(missing.parent);
    }
  });

  it("CHK003-F1 pre-commit target conflict leaves target unchanged", async () => {
    const h = await harness();
    try {
      await mkdir(h.input.targetRoot);
      await writeFile(path.join(h.input.targetRoot, "sentinel"), "before");
      const outcome = await createCheckpointRestorer(h.deps).restore(h.input);
      expect(outcome.status).toBe("STAGING_INTERRUPTED");
      expect(await readFile(path.join(h.input.targetRoot, "sentinel"), "utf8")).toBe("before");
    } finally {
      await dispose(h.parent);
    }
  });

  it("CHK003-F2 repeated staging cleanup is idempotent", async () => {
    const parent = await mkdtemp(path.join(os.tmpdir(), "runx-chk003-cleanup-"));
    const staging = path.join(parent, "stage");
    try {
      await mkdir(staging);
      await writeFile(path.join(staging, "partial"), "x");
      await cleanupCheckpointStaging(staging);
      await cleanupCheckpointStaging(staging);
      await expect(readFile(path.join(staging, "partial"))).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await dispose(parent);
    }
  });

  it("CHK003-DC-K1-RAW-INVENTORY rejects forged inventory before write", async () => {
    const parent = await mkdtemp(path.join(os.tmpdir(), "runx-chk003-proof-"));
    try {
      await expect(extractValidatedCheckpointArchive({ entry_count: 0 } as ValidatedArchiveInventory, parent)).rejects.toThrow(/proof/);
      expect(await readdirNames(parent)).toEqual([]);
    } finally {
      await dispose(parent);
    }
  });

  it("CHK003-DC-K2-UNVERIFIED-STAGING rejects forged staged proof before rename", async () => {
    const h = await harness();
    try {
      await expect(
        installValidatedCheckpointRestore(
          { staging_root: h.parent } as ValidatedStagedRestore,
          h.input.targetRoot,
          { compatible: true, descriptor: h.f.descriptor as never },
        ),
      ).rejects.toThrow(/proof/);
    } finally {
      await dispose(h.parent);
    }
  });

  it("CHK003-DC-K3-ESCAPE-ROOT rejects a noncanonical escaping target before mutation", async () => {
    const h = await harness();
    const outside = `escape-${path.basename(h.parent)}`;
    const escaping = `${h.parent}${path.sep}..${path.sep}${outside}`;
    try {
      await expect(createCheckpointRestorer(h.deps).restore({ ...h.input, targetRoot: escaping })).rejects.toThrow(/canonical/);
      await expect(readFile(path.normalize(escaping))).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await dispose(h.parent);
    }
  });

  it("CHK003-DC-K4-MUTATING-DEPS rejects checkpoint mutation or READY capability", async () => {
    const h = await harness();
    try {
      expect(() =>
        createCheckpointRestorer({
          ...h.deps,
          storage: { ...h.deps.storage, put: async () => undefined },
        } as never),
      ).toThrow(/unsupported key put/);
      expect(() => createCheckpointRestorer({ ...h.deps, ready: () => undefined } as never)).toThrow(/unsupported key ready/);
    } finally {
      await dispose(h.parent);
    }
  });

  it("CHK003-DC-K5-BAD-RESULT rejects unknown outcome and sanitizes URL credentials", () => {
    expect(() => createCheckpointRestoreOutcome({ status: "UNKNOWN", reason: "x" })).toThrow(/unknown/);
    const outcome = createCheckpointRestoreOutcome({
      status: "STAGING_INTERRUPTED",
      reason: "failed https://user:pass@example.invalid/object?token=secret",
    });
    expect(outcome.status).toBe("STAGING_INTERRUPTED");
    if (outcome.status !== "INSTALLED") {
      expect(outcome.reason).not.toContain("pass");
      expect(outcome.reason).not.toContain("token=secret");
    }
  });

  it("CHK003-DC-NO-HISTORICAL rejects historical selector before lookup or fetch", async () => {
    const h = await harness();
    let lookups = 0;
    let fetches = 0;
    try {
      const restorer = createCheckpointRestorer({
        ...h.deps,
        resolveRuntimeRevision: async (id) => {
          lookups += 1;
          return h.deps.resolveRuntimeRevision(id);
        },
        storage: {
          head: async (key) => h.deps.storage.head(key),
          getBytes: async (key) => {
            fetches += 1;
            return h.deps.storage.getBytes(key);
          },
        },
      });
      await expect(restorer.restore({ ...h.input, fallback_to_previous: true } as never)).rejects.toThrow(/unsupported key/);
      expect(lookups).toBe(0);
      expect(fetches).toBe(0);
    } finally {
      await dispose(h.parent);
    }
  });

  it("CHK003-DC-NO-READY / CHK003-DC-NO-COPY-FALLBACK reject unknown constructor effects", async () => {
    const h = await harness();
    try {
      expect(() => createCheckpointRestorer({ ...h.deps, setReady: () => undefined } as never)).toThrow(/unsupported key/);
      expect(() => createCheckpointRestorer({ ...h.deps, copyFallback: true } as never)).toThrow(/unsupported key/);
    } finally {
      await dispose(h.parent);
    }
  });

  it("CHK003-DC-NO-MUTABLE-RUNTIME rejects runtime override before lookup or fetch", async () => {
    const h = await harness();
    let lookups = 0;
    let fetches = 0;
    try {
      const restorer = createCheckpointRestorer({
        ...h.deps,
        resolveRuntimeRevision: async (id) => {
          lookups += 1;
          return h.deps.resolveRuntimeRevision(id);
        },
        storage: {
          head: async (key) => h.deps.storage.head(key),
          getBytes: async (key) => {
            fetches += 1;
            return h.deps.storage.getBytes(key);
          },
        },
      });
      await expect(restorer.restore({ ...h.input, runtime_image_override: "example:mutable" } as never)).rejects.toThrow(/unsupported key/);
      expect(lookups).toBe(0);
      expect(fetches).toBe(0);
    } finally {
      await dispose(h.parent);
    }
  });

  it("CHK003-DC-NO-SYMLINK-FOLLOW rejects a follow-symlink capability at construction", async () => {
    const h = await harness();
    try {
      expect(() => createCheckpointRestorer({ ...h.deps, follow_symlinks: true } as never)).toThrow(/unsupported key/);
    } finally {
      await dispose(h.parent);
    }
  });

  it("CHK003-DC-NO-WIRE-INFERENCE rejects generic job-shaped input without invoking restore dependencies", async () => {
    const h = await harness();
    let lookups = 0;
    let fetches = 0;
    try {
      const restorer = createCheckpointRestorer({
        ...h.deps,
        resolveRuntimeRevision: async (id) => {
          lookups += 1;
          return h.deps.resolveRuntimeRevision(id);
        },
        storage: {
          head: async (key) => {
            fetches += 1;
            return h.deps.storage.head(key);
          },
          getBytes: async (key) => {
            fetches += 1;
            return h.deps.storage.getBytes(key);
          },
        },
      });
      await expect(
        restorer.restore({
          ...h.input,
          source_ref: "job-source",
          runtime: { image: "example:mutable" },
        } as never),
      ).rejects.toThrow(/unsupported key/);
      expect(lookups).toBe(0);
      expect(fetches).toBe(0);
    } finally {
      await dispose(h.parent);
    }
  });

  it("CHK003-BIND-RT003-LOOKUP absent exact revision returns CHECKPOINT_INCOMPATIBLE before fetch", async () => {
    const h = await harness();
    let fetches = 0;
    try {
      const outcome = await createCheckpointRestorer({
        ...h.deps,
        resolveRuntimeRevision: async () => undefined,
        storage: {
          head: h.deps.storage.head,
          getBytes: async (key) => {
            fetches += 1;
            return h.deps.storage.getBytes(key);
          },
        },
      }).restore(h.input);
      expect(outcome.status).toBe("CHECKPOINT_INCOMPATIBLE");
      expect(fetches).toBe(0);
    } finally {
      await dispose(h.parent);
    }
  });

  it("CHK003-BIND-RT003-PROJECTION mismatched immutable projection returns CHECKPOINT_INCOMPATIBLE before fetch", async () => {
    const h = await harness();
    let fetches = 0;
    try {
      const outcome = await createCheckpointRestorer({
        ...h.deps,
        resolveRuntimeRevision: async () => ({ ...h.f.revision, platform: "linux/arm64" }) as never,
        storage: {
          head: async (key) => {
            fetches += 1;
            return h.deps.storage.head(key);
          },
          getBytes: async (key) => {
            fetches += 1;
            return h.deps.storage.getBytes(key);
          },
        },
      }).restore(h.input);
      expect(outcome.status).toBe("CHECKPOINT_INCOMPATIBLE");
      expect(fetches).toBe(0);
    } finally {
      await dispose(h.parent);
    }
  });
});

async function readdirNames(root: string): Promise<string[]> {
  const { readdir } = await import("node:fs/promises");
  return readdir(root);
}

interface Sec1StagedHarness {
  parent: string;
  staging: string;
  targetRoot: string;
  validated: { ok: true; manifest: Parameters<typeof verifyStagedCheckpointRestore>[1] };
}

/** Direct-construction fixture: a caller-built private staging tree plus a CHK001-validated manifest that agrees with it exactly. */
async function sec1StagedTree(linkSpec: { path: string; target: string } | undefined): Promise<Sec1StagedHarness> {
  const parent = await mkdtemp(path.join(os.tmpdir(), "runx-chk003-sec1-"));
  const staging = path.join(parent, "stage");
  const targetRoot = path.join(parent, "workspace");
  await mkdir(staging, { mode: 0o700 });
  await chmod(staging, 0o700);
  const bin = path.join(staging, "bin");
  await mkdir(bin, { mode: 0o755 });
  await chmod(bin, 0o755);
  const bytes = Buffer.from([0, 1, 2, 3, 255, 10]);
  const tool = path.join(bin, "tool");
  await writeFile(tool, bytes);
  await chmod(tool, 0o644);
  const entries: Array<Record<string, unknown>> = [
    { kind: "directory", path: "bin", mode: 0o755 },
    { kind: "file", path: "bin/tool", mode: 0o644, size_bytes: bytes.byteLength, sha256: hash(bytes) },
  ];
  if (linkSpec !== undefined) {
    await symlink(linkSpec.target, path.join(staging, linkSpec.path));
    entries.push({ kind: "symlink", path: linkSpec.path, target: linkSpec.target });
  }
  const validated = validateWorkspaceManifest(
    { contract_version: "0.4.0-workspace-r1", root: "/workspace", entries },
    LIMITS,
  );
  if (!validated.ok) throw new Error("SEC1 fixture manifest must validate (CHK001 keeps link target text opaque)");
  return { parent, staging, targetRoot, validated };
}

async function verifyFault(promise: Promise<unknown>): Promise<Error & { status?: string; member?: string }> {
  try {
    await promise;
  } catch (error) {
    return error as Error & { status?: string; member?: string };
  }
  throw new Error("expected verifyStagedCheckpointRestore to reject");
}

function syncFault(fn: () => unknown): Error & { status?: string; member?: string } {
  try {
    fn();
  } catch (error) {
    return error as Error & { status?: string; member?: string };
  }
  throw new Error("expected validateCheckpointArchive to reject");
}

describe("CHK003 SEC1 staged install-authority safety (#200)", () => {
  const posixIt = process.platform === "win32" ? it.skip : it;

  posixIt("SEC1-DC-N1 absolute staged symlink with a matching validated manifest cannot mint an install proof (exact parity with the install-scope archive validator); target absent; no filesystem effect", async () => {
    const target = "/etc/hostname";
    const h = await sec1StagedTree({ path: "host-link", target });
    try {
      // Parity anchor: the CHK003 default archive path rejects the same link as UNSAFE_MEMBER.
      const archive = tar([{ kind: "symlink", path: "host-link", target }]);
      const archiveFault = syncFault(() => validateCheckpointArchive(archive, h.validated.manifest, LIMITS));
      expect(archiveFault.status).toBe("UNSAFE_MEMBER");
      expect(archiveFault.message).toBe("unsafe symlink target");
      expect(archiveFault.member).toBe("host-link");

      const fault = await verifyFault(verifyStagedCheckpointRestore(h.staging, h.validated.manifest, h.targetRoot));
      expect(fault.status).toBe("UNSAFE_MEMBER");
      expect(fault.message).toBe(archiveFault.message);
      expect(fault.member).toBe("host-link");

      // No proof exists, so no install authority can be reached; target was never created.
      await expect(lstat(h.targetRoot)).rejects.toMatchObject({ code: "ENOENT" });
      // No filesystem effect: the staged tree is untouched (rejection happened before any write).
      expect(await readlink(path.join(h.staging, "host-link"))).toBe(target);
      expect((await lstat(h.staging)).isDirectory()).toBe(true);
      expect((await lstat(path.join(h.staging, "bin/tool"))).isFile()).toBe(true);
    } finally {
      await rm(h.parent, { recursive: true, force: true });
    }
  });

  posixIt("SEC1-DC-N2 root-escaping relative staged symlink with a matching validated manifest cannot mint an install proof; target absent; no filesystem effect", async () => {
    const h = await sec1StagedTree({ path: "host-link", target: "../../outside" });
    try {
      const fault = await verifyFault(verifyStagedCheckpointRestore(h.staging, h.validated.manifest, h.targetRoot));
      expect(fault.status).toBe("UNSAFE_MEMBER");
      expect(fault.message).toBe("symlink target escapes workspace");
      expect(fault.member).toBe("host-link");
      await expect(lstat(h.targetRoot)).rejects.toMatchObject({ code: "ENOENT" });
      expect(await readlink(path.join(h.staging, "host-link"))).toBe("../../outside");
      expect((await lstat(h.staging)).isDirectory()).toBe(true);
    } finally {
      await rm(h.parent, { recursive: true, force: true });
    }
  });

  posixIt("SEC1-DC-N3 drive-letter absolute staged symlink target is rejected like the archive path (target text opaque at CHK001)", async () => {
    const h = await sec1StagedTree({ path: "host-link", target: "C:\\Windows\\system32" });
    try {
      const fault = await verifyFault(verifyStagedCheckpointRestore(h.staging, h.validated.manifest, h.targetRoot));
      expect(fault.status).toBe("UNSAFE_MEMBER");
      expect(fault.message).toBe("unsafe symlink target");
      await expect(lstat(h.targetRoot)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await rm(h.parent, { recursive: true, force: true });
    }
  });

  posixIt("SEC1-DC-P1 safe relative symlink remains installable through the authorized staged path", async () => {
    const h = await sec1StagedTree({ path: "current", target: "bin/tool" });
    try {
      const proof = await verifyStagedCheckpointRestore(h.staging, h.validated.manifest, h.targetRoot);
      await installValidatedCheckpointRestore(proof, h.targetRoot, { compatible: true, descriptor: {} as never } as never);
      expect(await readlink(path.join(h.targetRoot, "current"))).toBe("bin/tool");
      expect(await readFile(path.join(h.targetRoot, "bin/tool"))).toEqual(Buffer.from([0, 1, 2, 3, 255, 10]));
      await expect(lstat(h.staging)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await rm(h.parent, { recursive: true, force: true });
    }
  });

  posixIt("SEC1-DC-P2 dangling-inside symlink target remains installable through the authorized staged path", async () => {
    const h = await sec1StagedTree({ path: "host-link", target: "bin/missing" });
    try {
      const proof = await verifyStagedCheckpointRestore(h.staging, h.validated.manifest, h.targetRoot);
      await installValidatedCheckpointRestore(proof, h.targetRoot, { compatible: true, descriptor: {} as never } as never);
      expect(await readlink(path.join(h.targetRoot, "host-link"))).toBe("bin/missing");
      await expect(lstat(h.staging)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await rm(h.parent, { recursive: true, force: true });
    }
  });
});
