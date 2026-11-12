/**
 * M03 (#657) — resource-operation journal + NodeImageOperations service:
 * tenant+request_key claim with canonical input fingerprint (replay vs
 * conflict), guarded typed transitions incl. OUTCOME_UNKNOWN, restart
 * durability/replay with a fake baking provider (file-backed SQLite reopen),
 * the ATOMIC image READY publication (register + terminal transition in ONE
 * transaction, rollback on verification/conflict), the additive v5→v6
 * migration upgrade, bounded kinds, and the Agent capability launch gate.
 */
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { EcfError } from "@ecf/contracts";
import { NodeImageRegistry, assertNodeImageLaunchSupported } from "../src/config.ts";
import { NodeImageOperations, imageBuildFingerprint } from "../src/node-image-operations.ts";
import { STORE_MIGRATIONS, STORE_SCHEMA_VERSION_HEAD } from "../src/store/migrations.ts";
import { SqliteStore } from "../src/store/sqlite.ts";
import type { ResourceOperationRecord } from "../src/store/records.ts";
import { makeNodeImage } from "./fakes.ts";

const T0 = "2026-11-01T00:00:00Z";
const T1 = "2026-11-01T00:01:00Z";
const T2 = "2026-11-01T00:02:00Z";
const T3 = "2026-11-01T00:03:00Z";

const BUILD_INPUT = { provider: "aliyun", region: "cn-home", build_kind: "qualified_build" } as const;

function makeService(store: SqliteStore, registry?: NodeImageRegistry): { ops: NodeImageOperations; now: () => string } {
  let tick = 0;
  const times = [T0, T1, T2, T3, "2026-11-01T00:04:00Z", "2026-11-01T00:05:00Z", "2026-11-01T00:06:00Z"];
  const now = (): string => times[Math.min(tick++, times.length - 1)] as string;
  return {
    ops: new NodeImageOperations({ store, clock: now, ...(registry == null ? {} : { registry }) }),
    now,
  };
}

function claimImageBuild(
  ops: NodeImageOperations,
  overrides: Partial<{ opId: string; token: string; requestKey: string; input: unknown; createdAt: string }> = {},
): { kind: "created" | "replay"; operation: ResourceOperationRecord } {
  return ops.createImageBuild({
    tenant: "t-image",
    requestKey: overrides.requestKey ?? "build-1",
    input: overrides.input ?? BUILD_INPUT,
    opId: overrides.opId ?? "rop-1",
    operationToken: overrides.token ?? "tok-1",
    createdAt: overrides.createdAt ?? T0,
  });
}

/** Capture a thrown error (fail the test when nothing throws). */
function capture(fn: () => unknown): unknown {
  try {
    fn();
  } catch (error) {
    return error;
  }
  throw new Error("expected the call to throw, but it returned");
}

function ecfCode(error: unknown): string {
  expect(error).toBeInstanceOf(EcfError);
  return (error as EcfError).code;
}

/** Fake baking provider: scripted async imageStatus observations. */
function fakeImageBakingProvider(script: ("creating" | "available" | "failed" | "unknown")[]) {
  const observed: string[] = [];
  return {
    observed,
    createImageFromInstance: async (_input: { region: string; instanceId: string; name: string }): Promise<{ imageId: string }> => {
      observed.push("createImage");
      return { imageId: "m-built-1" };
    },
    imageStatus: async (_input: { region: string; imageId: string }): Promise<"creating" | "available" | "failed" | "unknown"> => {
      const status = script.shift() ?? "unknown";
      observed.push(`status:${status}`);
      return status;
    },
  };
}

const tempDirs: string[] = [];
function tempDbPath(): string {
  const dir = mkdtempSync(join(tmpdir(), "ecf-m03-"));
  tempDirs.push(dir);
  return join(dir, "ecf.sqlite");
}
afterEach(() => {
  while (tempDirs.length) {
    try {
      rmSync(tempDirs.pop() as string, { recursive: true, force: true });
    } catch {
      // Best effort: a leaked handle on Windows may hold the file briefly.
    }
  }
});

/** Build a v5 (pre-M03) database: migrations 1..5, then drop the v6 table. */
function writeV5Database(path: string, extraRawSql: string[] = []): void {
  const raw = new DatabaseSync(path);
  try {
    raw.exec("PRAGMA busy_timeout = 2000;");
    for (const migration of STORE_MIGRATIONS.filter((m) => m.version <= 5)) migration.up(raw);
    raw.exec("PRAGMA user_version = 5");
    // This binary's SCHEMA_SQL monolith already creates the v6 table on a
    // fresh file — drop it so migration 6 is the only thing that can recreate
    // it, modeling a database persisted by a real v5 binary.
    raw.exec("DROP TABLE resource_operations");
    for (const sql of extraRawSql) raw.exec(sql);
  } finally {
    raw.close();
  }
}

describe("M03 resource-operation journal: claim fingerprint + typed transitions", () => {
  it("M03-T01: claim creates PENDING, replays identical canonical fingerprint, conflicts on divergence", () => {
    const store = new SqliteStore();
    try {
      const { ops } = makeService(store);
      const first = claimImageBuild(ops);
      expect(first.kind).toBe("created");
      expect(first.operation.status).toBe("PENDING");
      expect(first.operation.operation_token).toBe("tok-1");

      // Same canonical input with reversed key insertion order replays.
      const replay = ops.createImageBuild({
        tenant: "t-image",
        requestKey: "build-1",
        input: { build_kind: "qualified_build", region: "cn-home", provider: "aliyun" },
      });
      expect(replay.kind).toBe("replay");
      expect(replay.operation.op_id).toBe(first.operation.op_id);

      // Same request key, different input → typed conflict, no overwrite.
      expect(
        ecfCode(
          capture(() =>
            ops.createImageBuild({
              tenant: "t-image",
              requestKey: "build-1",
              input: { provider: "aliyun", region: "cn-home", build_kind: "instance_capture" },
            }),
          ),
        ),
      ).toBe("conflict");

      // The original row is untouched by the rejected divergent claim.
      expect(ops.statusImageBuild({ tenant: "t-image", requestKey: "build-1" })?.op_id).toBe(first.operation.op_id);
    } finally {
      store.close();
    }
  });

  it("M03-T02: fingerprint is canonical (key-order independent) and input-strict", () => {
    expect(imageBuildFingerprint({ provider: "a", region: "b", build_kind: "qualified_build", note: "" })).toBe(
      imageBuildFingerprint({ note: "", build_kind: "qualified_build", region: "b", provider: "a" }),
    );
    expect(imageBuildFingerprint({ provider: "a", region: "b", build_kind: "qualified_build", note: "" })).not.toBe(
      imageBuildFingerprint({ provider: "a", region: "b", build_kind: "instance_capture", note: "" }),
    );
    expect(imageBuildFingerprint({
      provider: "a", region: "b", build_kind: "instance_capture",
    })).toBe(imageBuildFingerprint({
      provider: "a", region: "b", build_kind: "instance_capture", base_revision_id: null,
    }));
    expect(() => imageBuildFingerprint({ provider: "a", region: "b", build_kind: "bogus" } as never)).toThrow();
  });

  it("M03-T03: guarded transitions enforce the frozen legal set and token currency", () => {
    const store = new SqliteStore();
    try {
      const { ops } = makeService(store);
      const { operation } = claimImageBuild(ops);

      const started = ops.startImageBuild({ tenant: "t-image", opId: operation.op_id, operationToken: "tok-1", updatedAt: T1 });
      expect(started.status).toBe("RUNNING");

      const providerResult = ops.recordImageBuildProviderResult({
        tenant: "t-image", opId: operation.op_id, operationToken: "tok-1",
        imageId: "m-image-1", instanceId: "i-image-1", updatedAt: T2,
      });
      expect(providerResult.status).toBe("RUNNING");
      expect(providerResult.output).toMatchObject({ image_id: "m-image-1", instance_id: "i-image-1" });
      // Identical provider-result retries are idempotent; conflicting identities fail closed.
      expect(ops.recordImageBuildProviderResult({
        tenant: "t-image", opId: operation.op_id, operationToken: "tok-1",
        imageId: "m-image-1", updatedAt: T2,
      }).output).toMatchObject({ image_id: "m-image-1", instance_id: "i-image-1" });
      expect(ecfCode(capture(() => ops.recordImageBuildProviderResult({
        tenant: "t-image", opId: operation.op_id, operationToken: "tok-1",
        imageId: "m-other", updatedAt: T2,
      })))).toBe("conflict");

      // A forged token on the same move fails closed without mutating.
      expect(
        ecfCode(capture(() => ops.markImageBuildOutcomeUnknown({ tenant: "t-image", opId: operation.op_id, operationToken: "forged", reason: "x" }))),
      ).toBe("conflict");

      const unknown = ops.markImageBuildOutcomeUnknown({
        tenant: "t-image",
        opId: operation.op_id,
        operationToken: "tok-1",
        reason: "provider status channel ambiguous",
        updatedAt: T2,
      });
      expect(unknown.status).toBe("OUTCOME_UNKNOWN");
      expect(unknown.error).toBe("provider status channel ambiguous");

      // startImageBuild expects PENDING — against OUTCOME_UNKNOWN it is a stale-guard conflict.
      expect(ecfCode(capture(() => ops.startImageBuild({ tenant: "t-image", opId: operation.op_id, operationToken: "tok-1" })))).toBe("conflict");

      const failed = ops.failImageBuild({ tenant: "t-image", opId: operation.op_id, operationToken: "tok-1", reason: "resolution negative", updatedAt: T3 });
      expect(failed.status).toBe("FAILED");

      // Terminal rows refuse every further transition (typed no-op rejection).
      expect(ecfCode(capture(() => ops.failImageBuild({ tenant: "t-image", opId: operation.op_id, operationToken: "tok-1", reason: "again" })))).toBe("validation");
    } finally {
      store.close();
    }
  });

  it("M03-R3: pre-effect PENDING failure CAS rejects forged token and RUNNING winner", () => {
    const store = new SqliteStore();
    try {
      const { ops } = makeService(store);
      const { operation } = claimImageBuild(ops);
      const input = { tenant: "t-image", opId: operation.op_id, operationToken: "tok-1", reason: "qualification unavailable" };
      expect(ecfCode(capture(() => ops.failPendingImageBuild({ ...input, operationToken: "forged" })))).toBe("conflict");
      expect(ops.statusImageBuild({ tenant: "t-image", opId: operation.op_id })?.status).toBe("PENDING");
      ops.startImageBuild({ tenant: "t-image", opId: operation.op_id, operationToken: "tok-1" });
      expect(ecfCode(capture(() => ops.failPendingImageBuild(input)))).toBe("conflict");
      expect(ops.statusImageBuild({ tenant: "t-image", opId: operation.op_id })?.status).toBe("RUNNING");
    } finally {
      store.close();
    }
  });

  it("M03-R3: pre-effect PENDING failure CAS accepts only unclaimed operation", () => {
    const store = new SqliteStore();
    try {
      const { ops } = makeService(store);
      const { operation } = claimImageBuild(ops);
      const rejected = ops.failPendingImageBuild({
        tenant: "t-image", opId: operation.op_id, operationToken: "tok-1", reason: "qualification unavailable",
      });
      expect(rejected.status).toBe("FAILED");
      expect(rejected.error).toBe("qualification unavailable");
      expect(ecfCode(capture(() => ops.startImageBuild({ tenant: "t-image", opId: operation.op_id, operationToken: "tok-1" })))).toBe("conflict");
    } finally {
      store.close();
    }
  });

  it("M03-T04: generic transition can never set terminal SUCCEEDED (atomic publication owns it)", () => {
    const store = new SqliteStore();
    try {
      const { ops } = makeService(store);
      const { operation } = claimImageBuild(ops);
      ops.startImageBuild({ tenant: "t-image", opId: operation.op_id, operationToken: "tok-1" });
      expect(
        ecfCode(
          capture(() =>
            store.transitionResourceOperation({
              opId: operation.op_id,
              tenant: "t-image",
              inputFingerprint: operation.input_fingerprint,
              operationToken: "tok-1",
              from: "RUNNING",
              to: "SUCCEEDED",
              updatedAt: T3,
            }),
          ),
        ),
      ).toBe("validation");
    } finally {
      store.close();
    }
  });

  it("M03-T05: cross-tenant probes are existence-hiding; listing is bounded and newest-first", () => {
    const store = new SqliteStore();
    try {
      const { ops } = makeService(store);
      const { operation } = claimImageBuild(ops, { requestKey: "a-1" });
      claimImageBuild(ops, { opId: "rop-2", token: "tok-2", requestKey: "a-2" });
      claimImageBuild(ops, { opId: "rop-3", token: "tok-3", requestKey: "a-3", createdAt: T1 });

      expect(ops.statusImageBuild({ tenant: "t-other", opId: operation.op_id })).toBeUndefined();
      expect(ecfCode(capture(() => ops.startImageBuild({ tenant: "t-other", opId: operation.op_id, operationToken: "tok-1" })))).toBe("not_found");

      const bounded = ops.listImageBuilds({ tenant: "t-image", limit: 2 });
      expect(bounded).toHaveLength(2);
      // Newest first (created_at DESC), op_id ASC as the stable tie-break.
      expect(bounded.map((o) => o.request_key)).toEqual(["a-3", "a-1"]);
      expect(ops.listImageBuilds({ tenant: "t-image" })).toHaveLength(3);
    } finally {
      store.close();
    }
  });
});


describe("M03 in-process NodeImage registry projection", () => {
  it("adopts atomic READY publication without activating the new revision", () => {
    const store = new SqliteStore();
    try {
      const base = makeNodeImage({ revision_id: "base-image" });
      const seeded = store.seedNodeImageRegistry([base], null, T0);
      const registry = new NodeImageRegistry(seeded.revisions, seeded.activeRevisionId, {
        register: (revision, activate) => store.registerNodeImageRevision(revision, activate, T1),
      });
      const { ops } = makeService(store, registry);
      const { operation } = claimImageBuild(ops, {
        input: { provider: "aliyun", region: "cn-home", build_kind: "instance_capture" },
      });
      ops.startImageBuild({ tenant: "t-image", opId: operation.op_id, operationToken: "tok-1", updatedAt: T1 });
      const revision = makeNodeImage({
        revision_id: "mcp-captured-image",
        build_source: "mcp:instance_capture:lease-1",
        images: [{ provider: "aliyun", region: "cn-home", image_id: "img-captured" }],
      });
      const result = ops.publishImageReady({
        tenant: "t-image", opId: operation.op_id, operationToken: "tok-1",
        revision, activate: false, updatedAt: T2,
      });
      expect(result.operation.status).toBe("SUCCEEDED");
      expect(registry.revision("mcp-captured-image")).toEqual(revision);
      expect(registry.activeRevisionId()).toBeNull();
      expect(store.getNodeImageRegistrySnapshot().revisions.some((item) =>
        item.revision_id === "mcp-captured-image",
      )).toBe(true);
    } finally {
      store.close();
    }
  });
});

describe("M03 fake-provider restart durability + replay", () => {
  it("M03-T06: restart readback, idempotent replay and outcome-unknown resolution", async () => {
    const path = tempDbPath();
    const provider = fakeImageBakingProvider(["creating", "unknown"]);

    // Session 1: claim, start, drive the fake provider into an ambiguous status.
    let opId = "";
    {
      const store = new SqliteStore(path);
      try {
        store.seedNodeImageRegistry([makeNodeImage()], null, T0);
        const { ops } = makeService(store);
        const { operation } = claimImageBuild(ops);
        opId = operation.op_id;
        ops.startImageBuild({ tenant: "t-image", opId, operationToken: "tok-1", updatedAt: T1 });
        await provider.createImageFromInstance({ region: "cn-home", instanceId: "i-1", name: "ni-built-1" });
        ops.recordImageBuildProviderResult({
          tenant: "t-image", opId, operationToken: "tok-1",
          imageId: "m-built-1", instanceId: "i-1", updatedAt: T1,
        });
        expect(await provider.imageStatus({ region: "cn-home", imageId: "m-built-1" })).toBe("creating");
        const status = await provider.imageStatus({ region: "cn-home", imageId: "m-built-1" });
        if (status === "available") throw new Error("fake provider script misconfigured");
        const unknown = ops.markImageBuildOutcomeUnknown({ tenant: "t-image", opId, operationToken: "tok-1", reason: "status channel ambiguous", updatedAt: T2 });
        expect(unknown.status).toBe("OUTCOME_UNKNOWN");
      } finally {
        store.close();
      }
    }

    // Session 2 (process restart): readback survives, replay returns the SAME
    // operation (no re-dispatch), the fake provider resolves the outcome.
    {
      const store = new SqliteStore(path);
      try {
        const { ops } = makeService(store);
        const readback = ops.statusImageBuild({ tenant: "t-image", opId });
        expect(readback?.status).toBe("OUTCOME_UNKNOWN");
        expect(readback?.operation_token).toBe("tok-1");
        expect(readback?.output).toMatchObject({ image_id: "m-built-1", instance_id: "i-1" });

        const replay = claimImageBuild(ops);
        expect(replay.kind).toBe("replay");
        expect(replay.operation.op_id).toBe(opId);
        expect(ops.recoverableImageBuilds().map((o) => o.op_id)).toContain(opId);

        // Negative replay: same key with divergent canonical input stays a conflict after restart.
        expect(
          ecfCode(
            capture(() =>
              ops.createImageBuild({
                tenant: "t-image",
                requestKey: "build-1",
                input: { provider: "aliyun", region: "cn-home", build_kind: "instance_capture" },
              }),
            ),
          ),
        ).toBe("conflict");

        // Stale capability proof from a previous incarnation fails closed.
        expect(ecfCode(capture(() => ops.startImageBuild({ tenant: "t-image", opId, operationToken: "forged" })))).toBe("conflict");

        // Resolution: the provider now reports availability → atomic READY publication.
        const resolvingProvider = fakeImageBakingProvider(["available"]);
        expect(await resolvingProvider.imageStatus({ region: "cn-home", imageId: "m-built-1" })).toBe("available");
        const revision = makeNodeImage({
          revision_id: "ni-built-1",
          build_source: "qualified_build",
          images: [{ provider: "aliyun", region: "cn-home", image_id: "m-built-1" }],
        });
        const published = ops.publishImageReady({ tenant: "t-image", opId, operationToken: "tok-1", revision, activate: true, updatedAt: T3 });
        expect(published.operation.status).toBe("SUCCEEDED");
        expect(published.activated).toBe(true);
        const snapshot = store.getNodeImageRegistrySnapshot();
        expect(snapshot.activeRevisionId).toBe("ni-built-1");
        expect(ops.recoverableImageBuilds()).toHaveLength(0);
      } finally {
        store.close();
      }
    }
  });

  it("M03-T07: failed fake-provider build is terminal; replay never re-dispatches", async () => {
    const path = tempDbPath();
    const provider = fakeImageBakingProvider(["failed"]);
    let opId = "";
    {
      const store = new SqliteStore(path);
      try {
        store.seedNodeImageRegistry([makeNodeImage()], null, T0);
        const { ops } = makeService(store);
        const { operation } = claimImageBuild(ops);
        opId = operation.op_id;
        ops.startImageBuild({ tenant: "t-image", opId, operationToken: "tok-1", updatedAt: T1 });
        const status = await provider.imageStatus({ region: "cn-home", imageId: "m-built-1" });
        expect(status).toBe("failed");
        const failed = ops.failImageBuild({ tenant: "t-image", opId, operationToken: "tok-1", reason: "cloud-side build failed", updatedAt: T2 });
        expect(failed.status).toBe("FAILED");
      } finally {
        store.close();
      }
    }
    {
      const store = new SqliteStore(path);
      try {
        const { ops } = makeService(store);
        const replay = claimImageBuild(ops);
        expect(replay.kind).toBe("replay");
        expect(replay.operation.status).toBe("FAILED");
        expect(ops.recoverableImageBuilds()).toHaveLength(0);
        expect(ecfCode(capture(() => ops.startImageBuild({ tenant: "t-image", opId, operationToken: "tok-1" })))).toBe("conflict");
      } finally {
        store.close();
      }
    }
  });
});

describe("M03 atomic image READY publication", () => {
  it("M03-T08: publication is atomic — register + terminal transition in ONE transaction", () => {
    const store = new SqliteStore();
    try {
      store.seedNodeImageRegistry([makeNodeImage()], null, T0);
      const { ops } = makeService(store);
      const { operation } = claimImageBuild(ops);
      ops.startImageBuild({ tenant: "t-image", opId: operation.op_id, operationToken: "tok-1", updatedAt: T1 });

      const revision = makeNodeImage({
        revision_id: "ni-pub-1",
        build_source: "qualified_build",
        images: [{ provider: "aliyun", region: "cn-home", image_id: "m-pub-1" }],
      });
      const result = ops.publishImageReady({ tenant: "t-image", opId: operation.op_id, operationToken: "tok-1", revision, activate: true, updatedAt: T2 });
      expect(result.operation.status).toBe("SUCCEEDED");
      expect(result.operation.output).toMatchObject({ kind: "image_ready_publication", revision_id: "ni-pub-1", activated: true });
      const snapshot = store.getNodeImageRegistrySnapshot();
      expect(snapshot.activeRevisionId).toBe("ni-pub-1");
      expect(snapshot.revisions.map((r) => r.revision_id)).toContain("ni-pub-1");

      // Idempotent republication of the same content replays the terminal row.
      const again = ops.publishImageReady({ tenant: "t-image", opId: operation.op_id, operationToken: "tok-1", revision, activate: true, updatedAt: T3 });
      expect(again.operation.status).toBe("SUCCEEDED");
      // A DIFFERENT revision under the same operation is a typed conflict.
      expect(
        ecfCode(
          capture(() =>
            ops.publishImageReady({
              tenant: "t-image",
              opId: operation.op_id,
              operationToken: "tok-1",
              revision: makeNodeImage({ revision_id: "ni-other" }),
              activate: false,
            }),
          ),
        ),
      ).toBe("conflict");
    } finally {
      store.close();
    }
  });

  it("M03-T09: conflicting revision content rolls the WHOLE publication back (journal stays non-terminal)", () => {
    const store = new SqliteStore();
    try {
      store.seedNodeImageRegistry([makeNodeImage({ revision_id: "ni-clash" })], "ni-clash", T0);
      const { ops } = makeService(store);
      const { operation } = claimImageBuild(ops);
      ops.startImageBuild({ tenant: "t-image", opId: operation.op_id, operationToken: "tok-1", updatedAt: T1 });

      const clashing = makeNodeImage({ revision_id: "ni-clash", kernel: "6.99-clash" });
      expect(
        ecfCode(capture(() => ops.publishImageReady({ tenant: "t-image", opId: operation.op_id, operationToken: "tok-1", revision: clashing, activate: true, updatedAt: T2 }))),
      ).toBe("conflict");

      expect(ops.statusImageBuild({ tenant: "t-image", opId: operation.op_id })?.status).toBe("RUNNING");
      expect(store.getNodeImageRegistrySnapshot().activeRevisionId).toBe("ni-clash");
    } finally {
      store.close();
    }
  });

  it("M03-T10: publication verification rejects unusable revisions, journal stays non-terminal", () => {
    const store = new SqliteStore();
    try {
      store.seedNodeImageRegistry([makeNodeImage()], null, T0);
      const { ops } = makeService(store);
      const { operation } = claimImageBuild(ops);

      // PENDING rows cannot publish (must be RUNNING/OUTCOME_UNKNOWN first).
      expect(ecfCode(capture(() => ops.publishImageReady({ tenant: "t-image", opId: operation.op_id, operationToken: "tok-1", revision: makeNodeImage({ revision_id: "ni-pub-2" }), activate: false })))).toBe("validation");

      ops.startImageBuild({ tenant: "t-image", opId: operation.op_id, operationToken: "tok-1", updatedAt: T1 });

      // No provider image entry at all.
      expect(ecfCode(capture(() => ops.publishImageReady({ tenant: "t-image", opId: operation.op_id, operationToken: "tok-1", revision: makeNodeImage({ revision_id: "ni-pub-3", images: [] }), activate: false })))).toBe("validation");

      // An image entry without a usable identity (empty region).
      expect(ecfCode(capture(() => ops.publishImageReady({ tenant: "t-image", opId: operation.op_id, operationToken: "tok-1", revision: makeNodeImage({ revision_id: "ni-pub-4", images: [{ provider: "aliyun", region: "", image_id: "m-x" }] }), activate: false })))).toBe("validation");

      expect(ops.statusImageBuild({ tenant: "t-image", opId: operation.op_id })?.status).toBe("RUNNING");
      expect(store.getNodeImageRegistrySnapshot().revisions.map((r) => r.revision_id)).not.toContain("ni-pub-3");
    } finally {
      store.close();
    }
  });

  it("M03-T11: an uninitialized registry refuses publication fail-closed", () => {
    const store = new SqliteStore();
    try {
      const { ops } = makeService(store);
      const { operation } = claimImageBuild(ops);
      ops.startImageBuild({ tenant: "t-image", opId: operation.op_id, operationToken: "tok-1" });
      expect(
        ecfCode(capture(() => ops.publishImageReady({ tenant: "t-image", opId: operation.op_id, operationToken: "tok-1", revision: makeNodeImage({ revision_id: "ni-x" }), activate: false }))),
      ).toBe("internal");
      expect(ops.statusImageBuild({ tenant: "t-image", opId: operation.op_id })?.status).toBe("RUNNING");
    } finally {
      store.close();
    }
  });
});

describe("M03 additive v6 migration (after B02 v5)", () => {
  it("M03-T12: a v5 database upgrades additively to the current schema head with existing data intact", () => {
    const path = tempDbPath();
    const legacyRevision = makeNodeImage({ revision_id: "ni-old" });
    const legacyJson = JSON.stringify(legacyRevision).replaceAll("'", "''");
    writeV5Database(path, [
      `INSERT INTO node_image_registry_state (singleton, active_revision_id, initialized_at, updated_at) VALUES (1,'ni-old','${T0}','${T0}')`,
      `INSERT INTO node_image_revisions (revision_id, payload_json, created_at) VALUES ('ni-old', '${legacyJson}', '${T0}')`,
    ]);

    const store = new SqliteStore(path);
    try {
      const { ops } = makeService(store);
      const snapshot = store.getNodeImageRegistrySnapshot();
      expect(snapshot.initialized).toBe(true);
      expect(snapshot.revisions.map((r) => r.revision_id)).toEqual(["ni-old"]);
      expect(snapshot.activeRevisionId).toBe("ni-old");

      // The journal is live on the upgraded database.
      const { operation } = claimImageBuild(ops);
      ops.startImageBuild({ tenant: "t-image", opId: operation.op_id, operationToken: "tok-1", updatedAt: T1 });
      const published = ops.publishImageReady({
        tenant: "t-image",
        opId: operation.op_id,
        operationToken: "tok-1",
        revision: makeNodeImage({ revision_id: "ni-new", images: [{ provider: "aliyun", region: "cn-home", image_id: "m-new" }] }),
        activate: true,
        updatedAt: T2,
      });
      expect(published.operation.status).toBe("SUCCEEDED");
      expect(store.getNodeImageRegistrySnapshot().activeRevisionId).toBe("ni-new");
    } finally {
      store.close();
    }
    // The upgrade persisted: a raw reopen sees schema version 6.
    {
      const raw = new DatabaseSync(path);
      try {
        const version = raw.prepare("PRAGMA user_version").get() as { user_version: number };
        expect(version.user_version).toBe(STORE_SCHEMA_VERSION_HEAD);
      } finally {
        raw.close();
      }
    }
  });
});

describe("M03 journal bounded kinds + no Cloud acquisition authority", () => {
  it("M03-T13: exactly two kinds are admitted; the journal carries no lease/allocation columns", () => {
    const path = tempDbPath();
    {
      const store = new SqliteStore(path);
      try {
        store.claimResourceOperation({
          opId: "rop-agent-1",
          tenant: "t-image",
          requestKey: "agent-1",
          kind: "agent_task",
          inputFingerprint: "f".repeat(64),
          operationToken: "tok-a",
          input: { placeholder: true },
          createdAt: T0,
        });
        // The image-build service surface never emits agent_task rows.
        const svc = new NodeImageOperations({ store, clock: () => T0 });
        expect(svc.listImageBuilds({})).toHaveLength(0);
        expect(svc.recoverableImageBuilds()).toHaveLength(0);
      } finally {
        store.close();
      }
    }
    {
      const raw = new DatabaseSync(path);
      try {
        // The CHECK constraint is the last line of defense for a third kind.
        expect(() =>
          raw.exec(
            `INSERT INTO resource_operations (op_id, tenant, request_key, kind, input_fingerprint, operation_token, status, input_json, created_at, updated_at) VALUES ('rop-x','t','k','lease_op','f','tok','PENDING','{}','${T0}','${T0}')`,
          ),
        ).toThrow();
        const columns = (raw.prepare("PRAGMA table_info(resource_operations)").all() as { name: string }[]).map((c) => c.name);
        expect(columns).not.toContain("lease_id");
        expect(columns).not.toContain("allocation_id");
      } finally {
        raw.close();
      }
    }
  });
});

describe("M03 Agent capability launch gate (config.ts)", () => {
  it("M03-T14: legacy revisions launch; declared-but-unsupported capabilities fail closed", () => {
    const legacy = makeNodeImage({ revision_id: "ni-legacy" });
    expect(() => assertNodeImageLaunchSupported(legacy)).not.toThrow();
    const capable = makeNodeImage({ revision_id: "ni-capable", agent_capabilities: { features: ["agent_task_journal"] } });
    expect(ecfCode(capture(() => assertNodeImageLaunchSupported(capable)))).toBe("validation");

    const registry = new NodeImageRegistry([legacy, capable], "ni-capable");
    expect(() => registry.refFor("aliyun", "cn-home")).toThrow(/unsupported agent capabilities/);
    expect(new NodeImageRegistry([legacy], null).refFor("aliyun", "cn-home")).toEqual({
      revision_id: "ni-legacy",
      provider_image_id: "m-test-image",
    });
  });

  it("M03-T15: an unknown capability vocabulary in a durable payload fails closed at read", () => {
    const path = tempDbPath();
    const futurePayload = {
      revision_id: "ni-future",
      created_at: T0,
      build_source: "future-binary",
      images: [{ provider: "aliyun", region: "cn-home", image_id: "m-future" }],
      agent_capabilities: { features: ["not_in_this_binary"] },
    };
    const futureJson = JSON.stringify(futurePayload).replaceAll("'", "''");
    writeV5Database(path, [
      `INSERT INTO node_image_registry_state (singleton, active_revision_id, initialized_at, updated_at) VALUES (1,'ni-future','${T0}','${T0}')`,
      `INSERT INTO node_image_revisions (revision_id, payload_json, created_at) VALUES ('ni-future', '${futureJson}', '${T0}')`,
    ]);
    const store = new SqliteStore(path);
    try {
      expect(() => store.getNodeImageRegistrySnapshot()).toThrow();
    } finally {
      store.close();
    }
  });
});
