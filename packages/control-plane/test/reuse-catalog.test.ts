/**
 * T-002 (#170) reuse catalog tests: additive/idempotent migration ownership,
 * fenced atomic publication, lifecycle transitions, scoped lookup authority,
 * durable-table isolation, eviction bookkeeping and bounded failure codes.
 * Oracle ids T002-* map 1:1 to the Execution Pack §1 minimum deterministic set.
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { RESOURCE_REUSE_CONTRACT_VERSION } from "@ecf/contracts";
import {
  REUSE_CATALOG_LIFECYCLE,
  REUSE_CATALOG_STATES,
  REUSE_CATALOG_TRANSITIONS,
  ReuseCatalogService,
} from "../src/reuse-catalog.ts";
import { SqliteStore } from "../src/store/sqlite.ts";
import { makeSpec } from "./fakes.ts";

const NOW = "2026-10-04T00:00:00Z";
const LATER = "2026-10-04T00:01:00Z";

// ---------------------------------------------------------------------------
// Fixtures and narrowing helpers
// ---------------------------------------------------------------------------

const CONTENT_DIGEST = "cd".repeat(32);

interface FixtureOverrides {
  [key: string]: unknown;
}

function ociBlobIdentity(overrides: FixtureOverrides = {}): Record<string, unknown> {
  return {
    contract_version: RESOURCE_REUSE_CONTRACT_VERSION,
    ecosystem: "oci",
    object_kind: "oci_blob",
    source_authority: {
      authority_id: "registry-1",
      canonical_origin: "https://registry.example.com",
      authorization_class: "public",
    },
    protocol_identity: { object_kind: "oci_blob", digest: `sha256:${"ab".repeat(32)}` },
    integrity: { algorithm: "sha256", value: CONTENT_DIGEST, evidence_kind: "digest" },
    sharing_scope: "shared_public",
    tenant_id: null,
    media_type: "application/vnd.oci.image.layer.v1.tar+gzip",
    size_bytes: 1024,
    ...overrides,
  };
}

function tenantPrivateIdentity(tenant: string, overrides: FixtureOverrides = {}): Record<string, unknown> {
  return ociBlobIdentity({
    source_authority: {
      authority_id: "registry-1",
      canonical_origin: "https://registry.example.com",
      authorization_class: "tenant_private",
    },
    sharing_scope: "tenant_private",
    tenant_id: tenant,
    ...overrides,
  });
}

function assertNotRejected<T extends { kind: string }>(outcome: T, what: string): void {
  if (outcome.kind === "rejected") {
    throw new Error(`fixture step ${what} failed: ${JSON.stringify(outcome)}`);
  }
}

function startedFingerprint(outcome: { kind: string; fingerprint?: string }): string {
  assertNotRejected(outcome, "beginPublication");
  if (outcome.fingerprint == null) throw new Error(`fixture beginPublication has no fingerprint: ${outcome.kind}`);
  return outcome.fingerprint;
}

function rejectionCode(outcome: { kind: string; code?: string }): string {
  expect(outcome.kind).toBe("rejected");
  return outcome.code as string;
}

function missCode(outcome: { kind: string; code?: string }): string {
  expect(outcome.kind).toBe("miss");
  return outcome.code as string;
}

/** Drive one identity through the full happy-path publication lifecycle. */
function publishAvailable(
  svc: ReuseCatalogService,
  identity: unknown,
  token: string,
): { fingerprint: string; bodyRef: string } {
  const fingerprint = startedFingerprint(svc.beginPublication({ identity, stagingToken: token, now: NOW }));
  assertNotRejected(svc.recordStaging({ fingerprint, stagingToken: token, now: NOW }), "recordStaging");
  assertNotRejected(
    svc.recordVerification({
      fingerprint,
      stagingToken: token,
      verification: { algorithm: "sha256", value: CONTENT_DIGEST, evidence_kind: "verified_body_hash" },
      now: NOW,
    }),
    "recordVerification",
  );
  const bodyRef = `reuse/oci/blobs/${fingerprint}`;
  assertNotRejected(
    svc.confirmPublication({ fingerprint, stagingToken: token, bodyRef, now: NOW }),
    "confirmPublication",
  );
  return { fingerprint, bodyRef };
}

function makeJobRow(jobId: string, idempotencyKey: string) {
  return {
    job_id: jobId,
    spec: makeSpec({ job: { idempotency_key: idempotencyKey, tenant: "default" } }),
    state: "Queued" as const,
    attempt: 1,
    lease_id: null,
    placement_id: null,
    cancel_requested: false,
    created_at: NOW,
    updated_at: NOW,
    queued_at: NOW,
    started_at: null,
    finished_at: null,
    result: null,
    last_error: null,
    not_before: null,
  };
}

function fileStore(): { path: string; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), "reuse-catalog-"));
  return { path: join(dir, "control-plane.sqlite3"), dir };
}

function rawTableDdl(dbPath: string): Map<string, string> {
  const db = new DatabaseSync(dbPath);
  try {
    const rows = db
      .prepare(`SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`)
      .all() as { name: string; sql: string }[];
    return new Map(rows.map((r) => [r.name, r.sql]));
  } finally {
    db.close();
  }
}

function rawProductTableDump(dbPath: string): string {
  const db = new DatabaseSync(dbPath);
  try {
    const tables = db
      .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`)
      .all() as { name: string }[];
    const dump: Record<string, unknown[]> = {};
    for (const { name } of tables) {
      if (name.startsWith("reuse_")) continue;
      dump[name] = db.prepare(`SELECT * FROM "${name}" ORDER BY 1`).all();
    }
    return JSON.stringify(dump);
  } finally {
    db.close();
  }
}

// ---------------------------------------------------------------------------
// Oracles
// ---------------------------------------------------------------------------

describe("reuse catalog (T-002 #170)", () => {
  let store: SqliteStore;
  let svc: ReuseCatalogService;
  let cleanupDirs: string[];

  beforeEach(() => {
    store = new SqliteStore(":memory:");
    svc = new ReuseCatalogService({ store });
    cleanupDirs = [];
  });
  afterEach(() => {
    store.close();
    for (const dir of cleanupDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it("T002-MIG-01: reuse catalog DDL applies idempotently; exactly one migration owner in store/schema.ts", () => {
    // Idempotency: reopening the same database re-runs the DDL without error.
    const { path, dir } = fileStore();
    cleanupDirs.push(dir);
    const first = new SqliteStore(path);
    first.close();
    const second = new SqliteStore(path);
    expect(second.getReuseCatalogRecord("f".repeat(64))).toBeUndefined();
    second.close();

    // Exactly ONE migration owner: the reuse DDL is defined only in
    // src/store/schema.ts and each CREATE TABLE appears exactly once there.
    const srcDir = fileURLToPath(new URL("../src", import.meta.url));
    const owners: string[] = [];
    for (const entry of readdirSync(srcDir, { recursive: true }) as string[]) {
      if (!entry.endsWith(".ts")) continue;
      const text = readFileSync(join(srcDir, entry), "utf8");
      if (text.includes("CREATE TABLE IF NOT EXISTS reuse_")) owners.push(entry);
    }
    expect(owners).toEqual([join("store", "schema.ts")]);
    const schemaText = readFileSync(join(srcDir, "store", "schema.ts"), "utf8");
    expect(schemaText.match(/CREATE TABLE IF NOT EXISTS reuse_catalog \(/g)).toHaveLength(1);
    expect(schemaText.match(/CREATE TABLE IF NOT EXISTS reuse_catalog_publications \(/g)).toHaveLength(1);
  });

  it("T002-MIG-02: upgrade path — a pre-v0.5 database without reuse tables opens additively and keeps existing rows", () => {
    const { path, dir } = fileStore();
    cleanupDirs.push(dir);
    const before = new SqliteStore(path);
    before.insertJob(makeJobRow("job-upgrade", "upgrade-key"));
    before.close();

    // Simulate the pre-v0.5 database: durable Product tables exist, reuse
    // tables do not (they postdate this database).
    const raw = new DatabaseSync(path);
    raw.exec("DROP TABLE reuse_catalog;");
    raw.exec("DROP TABLE reuse_catalog_publications;");
    const leftover = raw.prepare(`SELECT name FROM sqlite_master WHERE name LIKE 'reuse_%'`).all() as {
      name: string;
    }[];
    expect(leftover).toEqual([]);
    raw.close();

    // Reopening re-applies the additive DDL; the old row is untouched.
    const upgraded = new SqliteStore(path);
    const job = upgraded.getJob("job-upgrade");
    expect(job?.job_id).toBe("job-upgrade");
    expect(job?.state).toBe("Queued");
    expect(upgraded.listUnfinishedReuseCatalog()).toEqual([]);
    publishAvailable(new ReuseCatalogService({ store: upgraded }), ociBlobIdentity(), "tok-upgrade");
    expect(upgraded.getJob("job-upgrade")?.updated_at).toBe(NOW);
    upgraded.close();
  });

  it("T002-MIG-03: rollback/currentness — additive tables only; old readers ignore reuse rows; durable DDL byte-identical", () => {
    const { path, dir } = fileStore();
    cleanupDirs.push(dir);
    const store1 = new SqliteStore(path);
    store1.close(); // release the single-active exclusive lock before raw readers
    const beforeDdl = rawTableDdl(path);

    const store2 = new SqliteStore(path);
    publishAvailable(new ReuseCatalogService({ store: store2 }), ociBlobIdentity(), "tok-current");
    store2.close();
    const afterDdl = rawTableDdl(path);

    // No pre-existing table gained or changed a column; only new reuse tables
    // were added.
    for (const [name, sql] of beforeDdl) {
      expect(afterDdl.get(name), `table ${name} must be unchanged`).toBe(sql);
    }
    for (const name of afterDdl.keys()) {
      if (beforeDdl.has(name)) continue;
      expect(name.startsWith("reuse_"), `new table ${name} must be reuse-scoped`).toBe(true);
    }

    // An old reader (plain node:sqlite, no control-plane code) still reads its
    // tables harmlessly while reuse rows exist — additive, never breaking.
    const dump = rawProductTableDump(path);
    expect(dump).toContain("jobs");
  });

  it("T002-PUB-01: publication is atomic — AVAILABLE only after body-visibility confirm; FETCHING/STAGING never serve", () => {
    const identity = ociBlobIdentity();
    const fingerprint = startedFingerprint(svc.beginPublication({ identity, stagingToken: "tok-1", now: NOW }));

    // Not verified, not confirmed → bounded miss, never a serve-able record.
    expect(svc.lookup({ identity, requesterTenant: null })).toEqual({ kind: "miss", code: "not_available_yet" });

    assertNotRejected(svc.recordStaging({ fingerprint, stagingToken: "tok-1", now: NOW }), "recordStaging");
    expect(svc.lookup({ identity, requesterTenant: null })).toEqual({ kind: "miss", code: "not_available_yet" });

    // Confirm before verification fails closed (bounded, no state change).
    expect(
      svc.confirmPublication({ fingerprint, stagingToken: "tok-1", bodyRef: "reuse/oci/blobs/early", now: NOW }),
    ).toEqual({ kind: "rejected", code: "invalid_state_transition", reason: expect.any(String) });
    expect(svc.lookup({ identity, requesterTenant: null })).toEqual({ kind: "miss", code: "not_available_yet" });

    assertNotRejected(
      svc.recordVerification({
        fingerprint,
        stagingToken: "tok-1",
        verification: { algorithm: "sha256", value: CONTENT_DIGEST, evidence_kind: "verified_body_hash" },
        now: NOW,
      }),
      "recordVerification",
    );
    // Verified but body visibility not confirmed yet → still never served.
    expect(svc.lookup({ identity, requesterTenant: null })).toEqual({ kind: "miss", code: "not_available_yet" });

    assertNotRejected(
      svc.confirmPublication({
        fingerprint,
        stagingToken: "tok-1",
        bodyRef: "reuse/oci/blobs/confirmed",
        now: LATER,
      }),
      "confirmPublication",
    );

    const hit = svc.lookup({ identity, requesterTenant: null });
    expect(hit.kind).toBe("hit");
    if (hit.kind === "hit") {
      expect(hit.record.body_ref).toBe("reuse/oci/blobs/confirmed");
      expect(hit.record.publication_epoch).toBe(1);
      expect(hit.record.available_at).toBe(LATER);
    }
  });

  it("T002-PUB-02: concurrent publication of one identity — exactly one winner, loser bounded identity_conflict (fenced by epoch+token)", () => {
    const identity = ociBlobIdentity();
    const fingerprint = startedFingerprint(svc.beginPublication({ identity, stagingToken: "tok-A", now: NOW }));

    // A racing publisher for the same identity loses with a bounded conflict.
    expect(svc.beginPublication({ identity, stagingToken: "tok-B", now: NOW })).toEqual({
      kind: "rejected",
      code: "identity_conflict",
      reason: expect.any(String),
    });

    // The fence: exactly one publication row, the winner's epoch+token.
    const publications = store.listReuseCatalogPublications(fingerprint);
    expect(publications).toHaveLength(1);
    expect(publications[0]?.publication_epoch).toBe(1);
    expect(publications[0]?.staging_token).toBe("tok-A");
    expect(store.getReuseCatalogRecord(fingerprint)?.staging_token).toBe("tok-A");

    // Idempotent retry with the same token replays, it never forks a lifecycle.
    expect(svc.beginPublication({ identity, stagingToken: "tok-A", now: NOW }).kind).toBe("replay");
    expect(store.listReuseCatalogPublications(fingerprint)).toHaveLength(1);

    // After eviction the identity is re-admittable under a fresh monotonic
    // epoch — a different token can now win a NEW publication.
    publishAvailable(svc, identity, "tok-A");
    assertNotRejected(svc.beginEviction({ fingerprint, reason: "storage_pressure", now: NOW }), "beginEviction");
    assertNotRejected(
      svc.completeEviction({ fingerprint, reason: "storage_pressure", bytesFreed: 1024, now: NOW }),
      "completeEviction",
    );
    const readmit = svc.beginPublication({ identity, stagingToken: "tok-B", now: LATER });
    assertNotRejected(readmit, "readmission");
    if (readmit.kind === "rejected") throw new Error("unreachable: readmission rejected");
    expect(readmit.publication_epoch).toBe(2);
    expect(store.listReuseCatalogPublications(fingerprint)).toHaveLength(2);
  });

  it("T002-PUB-03: crash/reopen mid-lifecycle leaves no phantom AVAILABLE — stale staging surfaces as recoverable, never serve-able", () => {
    const { path, dir } = fileStore();
    cleanupDirs.push(dir);
    const identity = ociBlobIdentity();
    const crashed = new SqliteStore(path);
    const crashedSvc = new ReuseCatalogService({ store: crashed });
    const fingerprint = startedFingerprint(
      crashedSvc.beginPublication({ identity, stagingToken: "tok-crash", now: NOW }),
    );
    assertNotRejected(crashedSvc.recordStaging({ fingerprint, stagingToken: "tok-crash", now: NOW }), "recordStaging");
    crashed.close(); // "crash" mid-publication

    const reopened = new SqliteStore(path);
    const reopenedSvc = new ReuseCatalogService({ store: reopened });
    // No phantom AVAILABLE: stale staging is a bounded miss.
    expect(reopenedSvc.lookup({ identity, requesterTenant: null })).toEqual({
      kind: "miss",
      code: "not_available_yet",
    });
    // ...and it surfaces as recoverable state for the resuming writer.
    const recoverable = reopenedSvc.listRecoverablePublications();
    expect(recoverable).toHaveLength(1);
    expect(recoverable[0]?.fingerprint).toBe(fingerprint);
    expect(recoverable[0]?.state).toBe("STAGING");
    // Recovery: the original epoch+token fence still drives the lifecycle.
    assertNotRejected(
      reopenedSvc.recordVerification({
        fingerprint,
        stagingToken: "tok-crash",
        verification: { algorithm: "sha256", value: CONTENT_DIGEST, evidence_kind: "verified_body_hash" },
        now: LATER,
      }),
      "recovered recordVerification",
    );
    assertNotRejected(
      reopenedSvc.confirmPublication({
        fingerprint,
        stagingToken: "tok-crash",
        bodyRef: "reuse/recovered",
        now: LATER,
      }),
      "recovered confirmPublication",
    );
    expect(reopenedSvc.lookup({ identity, requesterTenant: null }).kind).toBe("hit");
    reopened.close();
  });

  it("T002-STATE-01: lifecycle enum is complete and illegal transitions are rejected with a bounded code", () => {
    expect([...REUSE_CATALOG_LIFECYCLE]).toEqual([
      "ABSENT",
      "FETCHING",
      "STAGING",
      "VERIFIED",
      "AVAILABLE",
      "REJECTED",
      "QUARANTINED",
      "EVICTING",
      "EVICTED",
    ]);
    expect([...REUSE_CATALOG_STATES]).not.toContain("ABSENT"); // ABSENT is the no-row miss
    // Minimum legal edges at this layer.
    expect(REUSE_CATALOG_TRANSITIONS.FETCHING).toContain("STAGING");
    expect(REUSE_CATALOG_TRANSITIONS.STAGING).toContain("VERIFIED");
    expect(REUSE_CATALOG_TRANSITIONS.VERIFIED).toContain("AVAILABLE");
    expect(REUSE_CATALOG_TRANSITIONS.AVAILABLE).toContain("EVICTING");
    expect(REUSE_CATALOG_TRANSITIONS.EVICTING).toContain("EVICTED");

    const identity = ociBlobIdentity();
    const fingerprint = startedFingerprint(svc.beginPublication({ identity, stagingToken: "tok-s", now: NOW }));

    // FETCHING → VERIFIED (skipping STAGING) is illegal.
    expect(
      svc.recordVerification({ fingerprint, stagingToken: "tok-s", verification: { ok: true }, now: NOW }),
    ).toEqual({ kind: "rejected", code: "invalid_state_transition", reason: expect.any(String) });
    expect(store.getReuseCatalogRecord(fingerprint)?.state).toBe("FETCHING");

    assertNotRejected(svc.recordStaging({ fingerprint, stagingToken: "tok-s", now: NOW }), "recordStaging");
    // STAGING → AVAILABLE (skipping VERIFIED) is illegal.
    expect(svc.confirmPublication({ fingerprint, stagingToken: "tok-s", bodyRef: "reuse/skip", now: NOW })).toEqual({
      kind: "rejected",
      code: "invalid_state_transition",
      reason: expect.any(String),
    });
    // STAGING → STAGING (self-transition) is illegal.
    expect(rejectionCode(svc.recordStaging({ fingerprint, stagingToken: "tok-s", now: NOW }))).toBe(
      "invalid_state_transition",
    );

    assertNotRejected(
      svc.recordVerification({ fingerprint, stagingToken: "tok-s", verification: { ok: true }, now: NOW }),
      "recordVerification",
    );
    // VERIFIED → back to STAGING is illegal; the lifecycle never rewinds.
    expect(rejectionCode(svc.recordStaging({ fingerprint, stagingToken: "tok-s", now: NOW }))).toBe(
      "invalid_state_transition",
    );

    // Terminal states accept no transitions at all.
    assertNotRejected(
      svc.rejectPublication({
        fingerprint,
        stagingToken: "tok-s",
        outcome: "QUARANTINED",
        reason: "integrity mismatch",
        now: NOW,
      }),
      "rejectPublication",
    );
    expect(store.getReuseCatalogRecord(fingerprint)?.state).toBe("QUARANTINED");
    expect(rejectionCode(svc.recordStaging({ fingerprint, stagingToken: "tok-s", now: NOW }))).toBe(
      "invalid_state_transition",
    );
    expect(rejectionCode(svc.beginEviction({ fingerprint, reason: "manual_policy", now: NOW }))).toBe(
      "invalid_state_transition",
    );
  });

  it("T002-STATE-01 (store fence): transitions reject wrong epoch/token with bounded store errors", () => {
    const identity = ociBlobIdentity();
    const fingerprint = startedFingerprint(svc.beginPublication({ identity, stagingToken: "tok-f", now: NOW }));
    expect(() =>
      store.transitionReuseCatalog({
        fingerprint,
        from: "FETCHING",
        to: "STAGING",
        publicationEpoch: 99,
        stagingToken: "tok-f",
        updatedAt: NOW,
      }),
    ).toThrowError(expect.objectContaining({ name: "ReuseCatalogStoreError" }));
    expect(() =>
      store.transitionReuseCatalog({
        fingerprint,
        from: "FETCHING",
        to: "STAGING",
        publicationEpoch: 1,
        stagingToken: "tok-other",
        updatedAt: NOW,
      }),
    ).toThrowError(expect.objectContaining({ name: "ReuseCatalogStoreError" }));
    expect(store.getReuseCatalogRecord(fingerprint)?.state).toBe("FETCHING");
  });

  it("T002-MISS-01: missing row is a bounded miss — no reconstruction from filename/digest shape", () => {
    expect(svc.lookup({ identity: ociBlobIdentity(), requesterTenant: null })).toEqual({
      kind: "miss",
      code: "catalog_absent",
    });
    // A digest-shaped near miss never reconstructs a record.
    const nearMiss = svc.lookup({
      identity: ociBlobIdentity({
        protocol_identity: { object_kind: "oci_blob", digest: `sha256:${"ff".repeat(32)}` },
      }),
      requesterTenant: null,
    });
    expect(nearMiss).toEqual({ kind: "miss", code: "catalog_absent" });
  });

  it("T002-SCOPE-01: tenant_private rows are invisible cross-tenant (rejected before reveal) and visible to the owning tenant", () => {
    const identityA = tenantPrivateIdentity("tenant-a");
    publishAvailable(svc, identityA, "tok-a");

    // Cross-tenant lookup is REJECTED (authorization before reveal) — the
    // bounded result carries no body reference or record detail.
    const crossTenant = svc.lookup({ identity: identityA, requesterTenant: "tenant-b" });
    expect(crossTenant).toEqual({ kind: "rejected", code: "scope_denied", reason: expect.any(String) });
    expect(JSON.stringify(crossTenant)).not.toContain("reuse/");

    // Public-scope requester (null tenant) is equally denied.
    expect(rejectionCode(svc.lookup({ identity: identityA, requesterTenant: null }))).toBe("scope_denied");

    // Owning tenant gets the hit.
    const owner = svc.lookup({ identity: identityA, requesterTenant: "tenant-a" });
    expect(owner.kind).toBe("hit");
    if (owner.kind === "hit") expect(owner.record.tenant_id).toBe("tenant-a");

    // A shared_public row is visible to any requester scope.
    const publicIdentity = ociBlobIdentity();
    publishAvailable(svc, publicIdentity, "tok-p");
    expect(svc.lookup({ identity: publicIdentity, requesterTenant: "tenant-b" }).kind).toBe("hit");
    expect(svc.lookup({ identity: publicIdentity, requesterTenant: null }).kind).toBe("hit");
  });

  it("T002-SCOPE-02: identical content digest under different typed identities does not alias — distinct rows, no entitlement transfer", () => {
    const identityA = tenantPrivateIdentity("tenant-a");
    const identityB = tenantPrivateIdentity("tenant-b"); // same content digest, different tenant binding
    const a = publishAvailable(svc, identityA, "tok-a");
    const b = publishAvailable(svc, identityB, "tok-b");
    expect(a.fingerprint).not.toBe(b.fingerprint); // full identity keys the row

    // Tenant A cannot pull B's row by digest equality (no entitlement transfer).
    expect(rejectionCode(svc.lookup({ identity: identityB, requesterTenant: "tenant-a" }))).toBe("scope_denied");
    expect(svc.lookup({ identity: identityA, requesterTenant: "tenant-a" }).kind).toBe("hit");
    expect(svc.lookup({ identity: identityB, requesterTenant: "tenant-b" }).kind).toBe("hit");

    // Fingerprint collision with a different canonical identity fails closed at
    // the database authority: same fingerprint + different canonical_json is a
    // bounded store conflict, never an alias.
    const collidedFingerprint = startedFingerprint(
      svc.beginPublication({ identity: ociBlobIdentity(), stagingToken: "tok-collision", now: NOW }),
    );
    const record = store.getReuseCatalogRecord(collidedFingerprint);
    expect(record).toBeDefined();
    expect(() =>
      store.claimReuseCatalogPublication({
        record: { ...record!, canonical_json: '{"different":true}', staging_token: "tok-drift" },
        stagingToken: "tok-drift",
        now: NOW,
      }),
    ).toThrowError(expect.objectContaining({ name: "ReuseCatalogStoreError" }));
  });

  it("T002-DURABLE-01: catalog operations touch ONLY reuse tables — durable Product tables byte-identical", () => {
    const { path, dir } = fileStore();
    cleanupDirs.push(dir);
    const seed = new SqliteStore(path);
    seed.insertJob(makeJobRow("job-durable", "durable-key"));
    seed.insertCatalog({ id: "snap-1", fetched_at: NOW, payload: { v: 1 } });
    seed.close(); // release the single-active exclusive lock before raw readers
    const before = rawProductTableDump(path);

    const product = new SqliteStore(path);
    const catalogSvc = new ReuseCatalogService({ store: product });
    const { fingerprint } = publishAvailable(catalogSvc, ociBlobIdentity(), "tok-d");
    assertNotRejected(catalogSvc.beginEviction({ fingerprint, reason: "ttl_expired", now: LATER }), "beginEviction");
    assertNotRejected(
      catalogSvc.completeEviction({ fingerprint, reason: "ttl_expired", bytesFreed: 1024, now: LATER }),
      "completeEviction",
    );
    expect(missCode(catalogSvc.lookup({ identity: ociBlobIdentity(), requesterTenant: null }))).toBe("evicted");
    product.close();

    const after = rawProductTableDump(path);
    expect(after).toBe(before);
  });

  it("T002-EVICT-01: eviction records bytes plus a bounded reason; the evicted row yields a miss afterwards", () => {
    const identity = ociBlobIdentity();
    const { fingerprint } = publishAvailable(svc, identity, "tok-e");

    // Eviction is only reachable from AVAILABLE: a still-STAGING row rejects.
    const stagingFingerprint = startedFingerprint(
      svc.beginPublication({
        identity: ociBlobIdentity({
          protocol_identity: { object_kind: "oci_blob", digest: `sha256:${"11".repeat(32)}` },
        }),
        stagingToken: "tok-e2",
        now: NOW,
      }),
    );
    assertNotRejected(
      svc.recordStaging({ fingerprint: stagingFingerprint, stagingToken: "tok-e2", now: NOW }),
      "recordStaging",
    );
    expect(svc.beginEviction({ fingerprint: stagingFingerprint, reason: "manual_policy", now: NOW })).toEqual({
      kind: "rejected",
      code: "invalid_state_transition",
      reason: expect.any(String),
    });

    assertNotRejected(svc.beginEviction({ fingerprint, reason: "storage_pressure", now: NOW }), "beginEviction");
    expect(store.getReuseCatalogRecord(fingerprint)?.state).toBe("EVICTING");
    // While EVICTING the row is no longer served.
    expect(missCode(svc.lookup({ identity, requesterTenant: null }))).toBe("not_available_yet");

    // Bounded reason vocabulary only; bytes must be a non-negative integer.
    expect(
      svc.completeEviction({ fingerprint, reason: "made_up_reason" as never, bytesFreed: 1, now: NOW }),
    ).toEqual({ kind: "rejected", code: "invalid_request", reason: expect.any(String) });
    expect(svc.completeEviction({ fingerprint, reason: "storage_pressure", bytesFreed: -1, now: NOW })).toEqual({
      kind: "rejected",
      code: "invalid_request",
      reason: expect.any(String),
    });

    assertNotRejected(
      svc.completeEviction({ fingerprint, reason: "storage_pressure", bytesFreed: 1024, now: LATER }),
      "completeEviction",
    );
    const row = store.getReuseCatalogRecord(fingerprint);
    expect(row?.state).toBe("EVICTED");
    expect(row?.evicted_bytes).toBe(1024);
    expect(row?.eviction_reason).toBe("storage_pressure");
    // Evicted rows surface as a bounded miss, never a serve.
    expect(svc.lookup({ identity, requesterTenant: null })).toEqual({ kind: "miss", code: "evicted" });
  });

  it("T002-FAIL-01: catalog ops return bounded codes — no thrown deep errors across the API boundary", () => {
    // Absent identity → miss.
    expect(svc.lookup({ identity: ociBlobIdentity(), requesterTenant: null }).kind).toBe("miss");
    // Structurally invalid identity → bounded invalid_identity.
    expect(svc.lookup({ identity: { nonsense: true }, requesterTenant: null })).toEqual({
      kind: "rejected",
      code: "invalid_identity",
      reason: expect.any(String),
    });
    // Unsupported scope for the shared catalog → bounded rejection.
    expect(
      svc.beginPublication({
        identity: ociBlobIdentity({ sharing_scope: "local_ephemeral" }),
        stagingToken: "tok-local",
        now: NOW,
      }),
    ).toEqual({ kind: "rejected", code: "scope_not_admittable", reason: expect.any(String) });
    // Malformed staging token → bounded rejection.
    expect(svc.beginPublication({ identity: ociBlobIdentity(), stagingToken: "", now: NOW })).toEqual({
      kind: "rejected",
      code: "invalid_request",
      reason: expect.any(String),
    });
    // Ownership conflict → bounded identity_conflict (never a thrown error).
    startedFingerprint(svc.beginPublication({ identity: ociBlobIdentity(), stagingToken: "tok-x", now: NOW }));
    expect(rejectionCode(svc.beginPublication({ identity: ociBlobIdentity(), stagingToken: "tok-y", now: NOW }))).toBe(
      "identity_conflict",
    );
    // Unknown fingerprint transitions → bounded, not thrown.
    expect(
      svc.recordStaging({ fingerprint: "e".repeat(64), stagingToken: "tok-none", now: NOW }),
    ).toEqual({ kind: "rejected", code: "invalid_state_transition", reason: expect.any(String) });
  });
});
