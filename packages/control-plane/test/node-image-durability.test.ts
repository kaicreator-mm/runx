/**
 * D002 (#35): durable NodeImage registry authority. SQLite is the mutable
 * runtime authority; config seeds an empty/uninitialized durable registry
 * exactly once. Restart/reopen, stale-config, identity-conflict and
 * corruption semantics run against a real file-backed temp SQLite DB —
 * `:memory:` cannot prove durability.
 */
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { EcfError } from "@ecf/contracts";
import type { NodeImageRevision } from "@ecf/contracts";
import { NodeImageRegistry } from "../src/config.ts";
import type { NodeImagePersistence } from "../src/config.ts";
import { SqliteStore } from "../src/store/sqlite.ts";
import { makeHarness, makeNodeImage, makeOffer, makeSpec } from "./fakes.ts";

const T0 = "2026-09-29T00:00:00Z";
const T1 = "2026-09-29T01:00:00Z";
const T2 = "2026-09-29T02:00:00Z";

const revA = makeNodeImage({ revision_id: "ni-a", created_at: "2026-09-01T00:00:00Z" });
const revB = makeNodeImage({
  revision_id: "ni-b",
  created_at: "2026-09-02T00:00:00Z",
  build_source: "bake:i-123",
  images: [{ provider: "aliyun", region: "cn-home", image_id: "m-baked" }],
});

/** Reverse key insertion order at every level: canonical comparison must not care. */
function reverseKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(reverseKeys);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).reverse().map(([k, v]) => [k, reverseKeys(v)] as const),
    );
  }
  return value;
}

const tempDirs: string[] = [];
function tempDbPath(): string {
  const dir = mkdtempSync(join(tmpdir(), "ecf-d002-"));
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

describe("D002 durable NodeImage store (file-backed)", () => {
  it("D002-T01: first start seeds config once, including the singleton initialization marker", () => {
    const db = tempDbPath();
    const store = new SqliteStore(db);
    expect(store.getNodeImageRegistrySnapshot()).toEqual({ initialized: false, revisions: [], activeRevisionId: null });

    const seeded = store.seedNodeImageRegistry([revA, revB], "ni-a", T0);
    expect(seeded.initialized).toBe(true);
    expect(seeded.activeRevisionId).toBe("ni-a");
    expect(seeded.revisions.map((r) => r.revision_id)).toEqual(["ni-b", "ni-a"]);

    // A later (changed) config must not rewrite initialized durable state.
    const reseeded = store.seedNodeImageRegistry([revB], "ni-b", T1);
    expect(reseeded.activeRevisionId).toBe("ni-a");
    expect(reseeded.revisions.map((r) => r.revision_id)).toEqual(["ni-b", "ni-a"]);
    store.close();
  });

  it("D002-T02: empty config still becomes initialized; later config cannot seed it", () => {
    const db = tempDbPath();
    const store = new SqliteStore(db);
    const seeded = store.seedNodeImageRegistry([], null, T0);
    expect(seeded).toEqual({ initialized: true, revisions: [], activeRevisionId: null });

    const later = store.seedNodeImageRegistry([revA], "ni-a", T1);
    expect(later.initialized).toBe(true);
    expect(later.revisions).toEqual([]);
    expect(later.activeRevisionId).toBeNull();
    store.close();

    // The initialized-empty marker is durable across reopen.
    const reopened = new SqliteStore(db);
    expect(reopened.getNodeImageRegistrySnapshot()).toEqual({
      initialized: true,
      revisions: [],
      activeRevisionId: null,
    });
    reopened.close();
  });

  it("D002-T03: register+activate survives close/reopen of the file-backed store", () => {
    const db = tempDbPath();
    const store = new SqliteStore(db);
    store.seedNodeImageRegistry([revA], "ni-a", T0);
    const after = store.registerNodeImageRevision(revB, true, T1);
    expect(after.activeRevisionId).toBe("ni-b");
    store.close();

    const reopened = new SqliteStore(db);
    const snap = reopened.getNodeImageRegistrySnapshot();
    expect(snap.initialized).toBe(true);
    expect(snap.revisions.map((r) => r.revision_id)).toEqual(["ni-b", "ni-a"]);
    expect(snap.activeRevisionId).toBe("ni-b");
    reopened.close();
  });

  it("D002-T04: stale config cannot roll back durable activation", () => {
    const db = tempDbPath();
    const store = new SqliteStore(db);
    store.seedNodeImageRegistry([revA], "ni-a", T0);
    store.registerNodeImageRevision(revB, true, T1);
    store.close();

    // Restart with the stale config still naming revA.
    const reopened = new SqliteStore(db);
    const stale = reopened.seedNodeImageRegistry([revA], "ni-a", T2);
    expect(stale.activeRevisionId).toBe("ni-b");
    expect(stale.revisions.map((r) => r.revision_id)).toEqual(["ni-b", "ni-a"]);
    reopened.close();
  });

  it("D002-T05: same id + same payload is idempotent and key-order independent; list stays stable", () => {
    const db = tempDbPath();
    const store = new SqliteStore(db);
    store.seedNodeImageRegistry([revA], "ni-a", T0);

    const shuffled = reverseKeys(revB) as NodeImageRevision;
    store.registerNodeImageRevision(shuffled, false, T1);
    const retry = store.registerNodeImageRevision(revB, true, T2); // retry + activate
    expect(retry.revisions).toHaveLength(2);
    expect(retry.activeRevisionId).toBe("ni-b");
    store.close();

    const reopened = new SqliteStore(db);
    expect(reopened.getNodeImageRegistrySnapshot().revisions).toHaveLength(2);
    reopened.close();
  });

  it("D002-T06: same id + different payload => conflict; no overwrite; active id unchanged", () => {
    const db = tempDbPath();
    const store = new SqliteStore(db);
    store.seedNodeImageRegistry([revA], "ni-a", T0);

    const conflicting = { ...revA, notes: "tampered" };
    expect(() => store.registerNodeImageRevision(conflicting, true, T1)).toThrowError(
      expect.objectContaining({ code: "conflict" }) as Error,
    );
    const snap = store.getNodeImageRegistrySnapshot();
    expect(snap.revisions).toHaveLength(1);
    expect(snap.revisions[0]?.notes).toBe("");
    expect(snap.activeRevisionId).toBe("ni-a");
    store.close();
  });

  it("D002-T07: activating a missing target fails closed; active id unchanged", () => {
    const db = tempDbPath();
    const store = new SqliteStore(db);
    store.seedNodeImageRegistry([revA], "ni-a", T0);

    expect(() => store.activateNodeImageRevision("ni-ghost", T1)).toThrowError(/ni-ghost/);
    expect(store.getNodeImageRegistrySnapshot().activeRevisionId).toBe("ni-a");
    store.close();
  });

  it("D002-T08: state row missing + revision rows present => corruption fails closed (incl. seed)", () => {
    const db = tempDbPath();
    const store = new SqliteStore(db);
    store.seedNodeImageRegistry([revA], "ni-a", T0);
    store.close();

    const raw = new DatabaseSync(db);
    raw.exec("DELETE FROM node_image_registry_state");
    raw.close();

    const reopened = new SqliteStore(db);
    expect(() => reopened.getNodeImageRegistrySnapshot()).toThrowError(/corrupt/);
    expect(() => reopened.seedNodeImageRegistry([revA], "ni-a", T1)).toThrowError(/corrupt/);
    reopened.close();
  });

  it("D002-T09: durable active id referencing a missing revision => corruption fails closed", () => {
    const db = tempDbPath();
    const store = new SqliteStore(db);
    store.seedNodeImageRegistry([revA, revB], "ni-a", T0);
    store.close();

    const raw = new DatabaseSync(db);
    raw.exec("UPDATE node_image_registry_state SET active_revision_id = 'ni-ghost'");
    raw.close();

    const reopened = new SqliteStore(db);
    expect(() => reopened.getNodeImageRegistrySnapshot()).toThrowError(/ni-ghost/);
    reopened.close();
  });

  it("failure matrix: seed with an invalid active reference rolls back transactionally", () => {
    const db = tempDbPath();
    const store = new SqliteStore(db);
    expect(() => store.seedNodeImageRegistry([revA], "ni-ghost", T0)).toThrowError(
      expect.objectContaining({ code: "validation" }) as Error,
    );
    // No half-seeded revision set, no dangling active identity.
    expect(store.getNodeImageRegistrySnapshot()).toEqual({ initialized: false, revisions: [], activeRevisionId: null });
    store.close();
  });

  it("failure matrix: runtime register before initialization fails closed", () => {
    const db = tempDbPath();
    const store = new SqliteStore(db);
    expect(() => store.registerNodeImageRevision(revA, false, T0)).toThrowError(/not initialized/);
    expect(store.getNodeImageRegistrySnapshot()).toEqual({ initialized: false, revisions: [], activeRevisionId: null });
    store.close();
  });

  it("failure matrix: config seed with conflicting duplicate ids fails closed transactionally", () => {
    const db = tempDbPath();
    const store = new SqliteStore(db);
    expect(() => store.seedNodeImageRegistry([revA, { ...revA, notes: "other" }], null, T0)).toThrowError(
      expect.objectContaining({ code: "conflict" }) as Error,
    );
    expect(store.getNodeImageRegistrySnapshot()).toEqual({ initialized: false, revisions: [], activeRevisionId: null });
    store.close();
  });

  it("migration: a pre-D002 database file opens deterministically, uninitialized and seedable once", () => {
    const db = tempDbPath();
    // Simulate a supported pre-D002 DB: an existing table the new DDL must not
    // disturb (pool_nodes has the v0.2 shape and carries no new index).
    const raw = new DatabaseSync(db);
    raw.exec("CREATE TABLE pool_nodes (node_id TEXT PRIMARY KEY, payload_json TEXT NOT NULL, updated_at TEXT NOT NULL)");
    raw.exec(
      `INSERT INTO pool_nodes (node_id, payload_json, updated_at) VALUES ('n-1', '{"node_id":"n-1"}', '${T0}')`,
    );
    raw.close();

    const store = new SqliteStore(db);
    expect(store.getNodeImageRegistrySnapshot()).toEqual({ initialized: false, revisions: [], activeRevisionId: null });
    const seeded = store.seedNodeImageRegistry([revA], "ni-a", T0);
    expect(seeded.initialized).toBe(true);
    expect(seeded.activeRevisionId).toBe("ni-a");
    // Pre-existing data untouched by the one-time seed.
    expect(store.getPoolNode("n-1")?.node_id).toBe("n-1");
    store.close();
  });
});

describe("D002 NodeImageRegistry durable semantics", () => {
  it("persistence runs before memory mutation; a durable failure leaves memory unchanged", () => {
    const failing: NodeImagePersistence = {
      register: () => {
        throw new EcfError("provider_error", "durability down");
      },
    };
    const reg = new NodeImageRegistry([revA], "ni-a", failing);
    expect(() => reg.register(revB, true)).toThrowError(EcfError);
    expect(reg.list().map((r) => r.revision_id)).toEqual(["ni-a"]);
    expect(reg.activeRevisionId()).toBe("ni-a");
  });

  it("same id + different payload conflicts before persistence is touched", () => {
    let persisted = 0;
    const reg = new NodeImageRegistry([revA], "ni-a", {
      register: () => {
        persisted += 1;
      },
    });
    expect(() => reg.register({ ...revA, notes: "tampered" }, false)).toThrowError(EcfError);
    expect(persisted).toBe(0);
    expect(reg.list()).toHaveLength(1);
    expect(reg.activeRevisionId()).toBe("ni-a");
  });

  it("idempotent same-id retry never duplicates the in-memory list; activate still applies", () => {
    const reg = new NodeImageRegistry([revA, revB], "ni-a", { register: () => undefined });
    reg.register(revB, false); // already present, identical payload
    expect(reg.list()).toHaveLength(2);
    reg.register(reverseKeys(revB) as NodeImageRevision, true); // key-order-shuffled retry + activate
    expect(reg.list()).toHaveLength(2);
    expect(reg.activeRevisionId()).toBe("ni-b");
  });

  it("constructor fails closed on an unknown explicit active id", () => {
    expect(() => new NodeImageRegistry([revA], "ni-ghost")).toThrowError(/ni-ghost/);
  });

  it("null active id keeps the historical newest-match behavior (D002 adds no mandatory pin)", () => {
    const reg = new NodeImageRegistry([revA, revB]);
    expect(reg.activeRevisionId()).toBeNull();
    expect(reg.refFor("aliyun", "cn-home")?.revision_id).toBe("ni-b"); // newest with a match
  });
});

describe("D002 control-plane reconstruction (file-backed reopen)", () => {
  it("D002-T10: API POST register persists; GET after CP reopen returns the same state", async () => {
    const db = tempDbPath();
    const h1 = makeHarness({ dbPath: db, nodeImages: [revA], activeNodeImageRevision: "ni-a" });
    const res = await h1.api.inject({
      method: "POST",
      url: "/v1/node-images/register",
      payload: { revision: revB, activate: true },
    });
    expect(res.statusCode).toBe(201);
    expect(res.json().active).toBe("ni-b");
    await h1.cp.close();

    // Restart with the stale config still pinning revA: durable state wins.
    const h2 = makeHarness({ dbPath: db, nodeImages: [revA], activeNodeImageRevision: "ni-a" });
    const get = await h2.api.inject({ method: "GET", url: "/v1/node-images" });
    expect(get.statusCode).toBe(200);
    expect(get.json().active).toBe("ni-b");
    expect(get.json().revisions.map((r: { revision_id: string }) => r.revision_id)).toEqual(["ni-b", "ni-a"]);
    await h2.cp.close();
  });

  it("API conflict on same id + different payload maps to 409 with the active id unchanged", async () => {
    const db = tempDbPath();
    const h1 = makeHarness({ dbPath: db, nodeImages: [revA], activeNodeImageRevision: "ni-a" });
    const res = await h1.api.inject({
      method: "POST",
      url: "/v1/node-images/register",
      payload: { revision: { ...revA, notes: "tampered" }, activate: true },
    });
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe("conflict");
    expect(h1.cp.nodeImages.activeRevisionId()).toBe("ni-a");
    await h1.cp.close();
  });

  it("the shared registry mutates durable state (one authority, not a cache)", async () => {
    const db = tempDbPath();
    const h1 = makeHarness({ dbPath: db, nodeImages: [revA] });
    h1.cp.nodeImages.register(revB, true);
    const snap = h1.store.getNodeImageRegistrySnapshot();
    expect(snap.revisions.map((r) => r.revision_id)).toContain("ni-b");
    expect(snap.activeRevisionId).toBe("ni-b");
    await h1.cp.close();

    const h2 = makeHarness({ dbPath: db, nodeImages: [] }); // stale empty config
    expect(h2.cp.nodeImages.activeRevisionId()).toBe("ni-b");
    expect(h2.cp.nodeImages.list().map((r) => r.revision_id)).toContain("ni-b");
    await h2.cp.close();
  });

  it("D002-T11: scheduler after reopen resolves the same active revision/provider image", async () => {
    const db = tempDbPath();
    const h1 = makeHarness({ dbPath: db, nodeImages: [revA] });
    h1.cp.nodeImages.register(revB, true);
    await h1.cp.close();

    const h2 = makeHarness({ dbPath: db, nodeImages: [revA], activeNodeImageRevision: "ni-a" }); // stale config
    h2.offerEngine.offers.push(makeOffer());
    const job = h2.jobs.submit(makeSpec()).job;
    const outcomes = await h2.scheduler.tick();
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]?.status).toBe("placed");

    const ev = h2.evidence.requireLatestForJob(job.job_id);
    expect(ev.decision.selected?.kind).toBe("elastic");
    expect(ev.decision.node_image_revision).toBe("ni-b");
    expect(h2.engine.callsOf("acquire")[0]?.spec?.node_image?.provider_image_id).toBe("m-baked");
    await h2.cp.close();
  });

  it("corrupt durable active id fails CP construction closed (no newest fallback)", async () => {
    const db = tempDbPath();
    const h1 = makeHarness({ dbPath: db, nodeImages: [revA] });
    h1.cp.nodeImages.register(revB, true);
    await h1.cp.close();

    const raw = new DatabaseSync(db);
    raw.exec("UPDATE node_image_registry_state SET active_revision_id = 'ni-ghost'");
    raw.close();

    expect(() => makeHarness({ dbPath: db, nodeImages: [revA] })).toThrowError(/ni-ghost/);
  });
});
