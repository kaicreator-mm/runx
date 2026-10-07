/**
 * CHK002 storage transport tests (dispatch v0.4-CHK002-B1, AC3/AC4).
 *
 * Op-scoped immutable checkpoint object transport over existing backends:
 * internally derived keys, completed put verified by head/readback size+SHA-256,
 * no delete/GC authority and no caller-chosen key. Each describe owns its
 * backend/temp space; no shared service is touched and no host networking.
 */
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EcfError } from "@ecf/contracts";
import type { StorageBackend } from "@ecf/contracts";
import { FsBackend, MemBackend, checkpointObjectPrefix, CheckpointObjectTransport } from "../src/index.ts";

const TENANT = "tenant-chk002";
const OP_ID = "env-op-save1";
const CHECKPOINT_ID = "chk-save1";

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function input(overrides: Partial<Parameters<CheckpointObjectTransport["putCheckpointObjects"]>[0]> = {}) {
  return {
    tenant: TENANT,
    op_id: OP_ID,
    checkpoint_id: CHECKPOINT_ID,
    archive_bytes: new TextEncoder().encode("archive-bytes-1"),
    manifest_bytes: new TextEncoder().encode("{\"contract_version\":\"canonical\"}"),
    ...overrides,
  };
}

describe("CHK002 checkpoint object prefix derivation", () => {
  it("derives the op-scoped tenant prefix from validated identities only", () => {
    expect(checkpointObjectPrefix(TENANT, OP_ID, CHECKPOINT_ID)).toBe(
      `checkpoints/tenants/${TENANT}/ops/${OP_ID}/${CHECKPOINT_ID}/`,
    );
  });

  it("rejects unbounded or unsafe identity components before any key exists", () => {
    expect(() => checkpointObjectPrefix("../escape", OP_ID, CHECKPOINT_ID)).toThrow(EcfError);
    expect(() => checkpointObjectPrefix(TENANT, "op with spaces", CHECKPOINT_ID)).toThrow(EcfError);
    expect(() => checkpointObjectPrefix(TENANT, OP_ID, "")).toThrow(EcfError);
  });
});

describe("CHK002 CheckpointObjectTransport", () => {
  let backend: MemBackend;

  beforeEach(() => {
    backend = new MemBackend();
  });

  it("puts archive+manifest under the derived op prefix and verifies readback facts", async () => {
    const transport = new CheckpointObjectTransport({ backend });
    const putInput = input();
    const verified = await transport.putCheckpointObjects(putInput);
    const prefix = checkpointObjectPrefix(TENANT, OP_ID, CHECKPOINT_ID);
    expect(verified.archive_key).toBe(`${prefix}archive.pax`);
    expect(verified.manifest_key).toBe(`${prefix}manifest.json`);
    expect(verified.archive_object_ref.storage_key).toBe(verified.archive_key);
    expect(verified.manifest_object_ref.storage_key).toBe(verified.manifest_key);
    expect(verified.backing).toEqual({
      object_present: true,
      put_completed: true,
      readback_completed: true,
      expected_archive_sha256: sha256(putInput.archive_bytes),
      observed_archive_sha256: sha256(putInput.archive_bytes),
      expected_archive_size_bytes: putInput.archive_bytes.byteLength,
      observed_archive_size_bytes: putInput.archive_bytes.byteLength,
      expected_manifest_sha256: sha256(putInput.manifest_bytes),
      observed_manifest_sha256: sha256(putInput.manifest_bytes),
      expected_manifest_size_bytes: putInput.manifest_bytes.byteLength,
      observed_manifest_size_bytes: putInput.manifest_bytes.byteLength,
    });
  });

  it("CHK002-DC-K6-put-return: a completed put without verified readback yields no backing proof", async () => {
    const flaky: StorageBackend = new MemBackend();
    const original = flaky.getBytes.bind(flaky);
    flaky.getBytes = async (key: string) => (key.endsWith("archive.pax") ? undefined : original(key));
    const transport = new CheckpointObjectTransport({ backend: flaky });
    await expect(transport.putCheckpointObjects(input())).rejects.toMatchObject({ code: "not_found" });
    // No partial proof escaped: the backend holds orphan bytes only.
    await expect(original(`${checkpointObjectPrefix(TENANT, OP_ID, CHECKPOINT_ID)}archive.pax`)).resolves.toBeDefined();
  });

  it("CHK002-DC-K6-put-return: readback content differing from the put is not durable backing", async () => {
    const corrupting: StorageBackend = new MemBackend();
    const original = corrupting.getBytes.bind(corrupting);
    corrupting.getBytes = async (key: string) =>
      key.endsWith("archive.pax")
        ? new TextEncoder().encode("tampered-bytes")
        : original(key);
    const transport = new CheckpointObjectTransport({ backend: corrupting });
    await expect(transport.putCheckpointObjects(input())).rejects.toMatchObject({ code: "conflict" });
  });

  it("CHK002-DC-K6-signed-url: signing is never consulted and no URL enters the facts", async () => {
    let signedCalls = 0;
    const signing: StorageBackend = new MemBackend();
    signing.getSignedUrl = async () => {
      signedCalls += 1;
      return "https://signed.example.test/obj";
    };
    const transport = new CheckpointObjectTransport({ backend: signing });
    const verified = await transport.putCheckpointObjects(input());
    expect(signedCalls).toBe(0);
    expect(JSON.stringify(verified)).not.toContain("https://");
  });

  it("exposes no delete/GC authority on the transport surface", () => {
    const transport = new CheckpointObjectTransport({ backend }) as unknown as Record<string, unknown>;
    const proto = Object.getPrototypeOf(transport) as Record<string, unknown>;
    for (const forbidden of ["delete", "remove", "gc", "collect", "purge", "list", "getSignedUrl"]) {
      expect(proto[forbidden]).toBeUndefined();
    }
  });

  it("CHK002-DC-MN-key: caller-supplied keys/prefixes are rejected, keys stay internally derived", async () => {
    expect(
      () => new CheckpointObjectTransport({ backend, keyPrefix: "arbitrary/" } as never),
    ).toThrow(EcfError);
    const transport = new CheckpointObjectTransport({ backend });
    await expect(
      transport.putCheckpointObjects(input({ storage_key: "arbitrary/key" } as never)),
    ).rejects.toThrow(EcfError);
  });
});

describe("CHK002 CheckpointObjectTransport over FsBackend", () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "runx-chk002-storage-"));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("verifies a completed put by head+readback on the development Fs backend", async () => {
    const transport = new CheckpointObjectTransport({ backend: new FsBackend(root) });
    const putInput = input({
      archive_bytes: new TextEncoder().encode("fs-archive-\u0000-bytes"),
      manifest_bytes: new TextEncoder().encode("{}"),
    });
    const verified = await transport.putCheckpointObjects(putInput);
    expect(verified.backing.expected_archive_sha256).toBe(verified.backing.observed_archive_sha256);
    expect(verified.backing.expected_manifest_size_bytes).toBe(verified.backing.observed_manifest_size_bytes);
    expect(verified.archive_key.startsWith(checkpointObjectPrefix(TENANT, OP_ID, CHECKPOINT_ID))).toBe(true);
  });
});
