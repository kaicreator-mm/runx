/**
 * Issue #237 cross-version oracle — PHASE 2 (main @ d0e4dc6 opens a real v0.4.0
 * database) and PHASE 3 (fresh main database mixes v0.4 rows with v0.5 reuse
 * rows across a close/reopen).
 *
 * Phase 2 is gated by I237_DB (the database file built by the v0.4.0-tagged
 * phase-1 script) and I237_SNAPSHOT (the phase-1 snapshot JSON). Oracle:
 *   - every non-reuse table in the v0.4.0 database is byte-identical after
 *     main opens it, migrates nothing (user_version stays 2), and after main
 *     creates/publishes/read/evicts v0.5 reuse-catalog rows in the same DB
 *     and closes/reopens it;
 *   - no durable row is lost or overwritten, no schema downgrade happens;
 *   - v0.4 API reads (environment/owner/checkpoint/allocation/rejection)
 *     return the exact seeded rows.
 * Phase 3 (always-on, temp dirs): a fresh main-created store carries both row
 * families across close/reopen with user_version 2.
 */
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { RESOURCE_REUSE_CONTRACT_VERSION } from "@ecf/contracts";
import { ReuseCatalogService } from "../src/reuse-catalog.ts";
import { SqliteStore } from "../src/store/sqlite.ts";
import { makeSpec } from "./fakes.ts";

const DB = process.env.I237_DB;
const SNAPSHOT = process.env.I237_SNAPSHOT;
const NOW = "2026-10-09T09:00:00Z";
const LATER = "2026-10-09T09:05:00Z";
const CONTENT_DIGEST = "cd".repeat(32);

function ociBlobIdentity(): Record<string, unknown> {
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
  };
}

function tenantPrivateIdentity(tenant: string): Record<string, unknown> {
  return {
    ...ociBlobIdentity(),
    source_authority: {
      authority_id: "registry-1",
      canonical_origin: "https://registry.example.com",
      authorization_class: "tenant_private",
    },
    sharing_scope: "tenant_private",
    tenant_id: tenant,
  };
}

function assertOk<T extends { kind: string }>(outcome: T, what: string): T {
  if (outcome.kind === "rejected") throw new Error(`step ${what} rejected: ${JSON.stringify(outcome)}`);
  return outcome;
}

function publishAvailable(svc: ReuseCatalogService, identity: unknown, token: string): string {
  const started = assertOk(svc.beginPublication({ identity, stagingToken: token, now: NOW }), "beginPublication") as {
    kind: string;
    fingerprint?: string;
  };
  const fp = started.fingerprint;
  if (fp == null) throw new Error(`beginPublication returned no fingerprint: ${started.kind}`);
  assertOk(svc.recordStaging({ fingerprint: fp, stagingToken: token, now: NOW }), "recordStaging");
  assertOk(
    svc.recordVerification({
      fingerprint: fp,
      stagingToken: token,
      verification: { algorithm: "sha256", value: CONTENT_DIGEST, evidence_kind: "verified_body_hash" },
      now: NOW,
    }),
    "recordVerification",
  );
  assertOk(svc.confirmPublication({ fingerprint: fp, stagingToken: token, bodyRef: `reuse/oci/blobs/${fp}`, now: NOW }), "confirmPublication");
  return fp;
}

function rawNonReuseDump(dbPath: string): Record<string, unknown[]> {
  const raw = new DatabaseSync(dbPath);
  try {
    const tables = raw
      .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`)
      .all() as { name: string }[];
    const dump: Record<string, unknown[]> = {};
    for (const { name } of tables) {
      if (name.startsWith("reuse_")) continue;
      dump[name] = raw.prepare(`SELECT * FROM "${name}" ORDER BY 1`).all();
    }
    return dump;
  } finally {
    raw.close();
  }
}

function rawUserVersion(dbPath: string): number {
  const raw = new DatabaseSync(dbPath);
  try {
    return Number((raw.prepare("PRAGMA user_version").get() as Record<string, unknown>)["user_version"]);
  } finally {
    raw.close();
  }
}

function rawTableNames(dbPath: string): string[] {
  const raw = new DatabaseSync(dbPath);
  try {
    return (
      raw.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`).all() as {
        name: string;
      }[]
    ).map((r) => r.name);
  } finally {
    raw.close();
  }
}

describe.skipIf(!DB || !SNAPSHOT)("I237 phase 2: main@d0e4dc6 opens a real v0.4.0 database", () => {
  it("preserves every v0.4 row through open → reuse lifecycle → close/reopen, with no schema downgrade", () => {
    const snapshot = JSON.parse(readFileSync(SNAPSHOT!, "utf8")) as {
      user_version: number;
      table_names: string[];
      tables: Record<string, unknown[]>;
    };
    expect(snapshot.user_version).toBe(2);

    // Pre-open integrity: the file still matches what v0.4.0 wrote.
    expect(rawNonReuseDump(DB!)).toEqual(snapshot.tables);

    // --- main opens the v0.4 database -------------------------------------
    // (the store holds the single-active exclusive file lock while open, so
    // every raw sqlite_master/PRAGMA read happens before open / after close)
    const store = new SqliteStore(DB!);

    // v0.4 API reads return the seeded rows.
    const env = store.getEnvironment("env-i237-0001");
    expect(env?.tenant).toBe("tenant-i237");
    expect(env?.state).toBe("READY");
    expect(env?.current_checkpoint_id).toMatch(/^chk-/);
    expect(store.getEnvironmentOwner("own-i237-0001")?.node_id).toBe("node-i237-1");
    expect(store.getCheckpoint(env!.current_checkpoint_id!)).toBeDefined();
    const rejections = store.listEnvironmentPlacementRejections("env-i237-0001");
    expect(rejections.length).toBe(1);
    expect(rejections[0]?.reason).toBe("i237-oracle-seed");

    // --- v0.5 reuse lifecycle in the SAME database -------------------------
    const svc = new ReuseCatalogService({ store });
    const fp1 = publishAvailable(svc, ociBlobIdentity(), "tok-i237-a");
    expect(svc.lookup({ identity: ociBlobIdentity(), requesterTenant: null })).toMatchObject({ kind: "hit" });

    // Tenant isolation: a tenant_private identity is invisible to other tenants.
    const priv = tenantPrivateIdentity("tenant-i237");
    const fpPriv = publishAvailable(svc, priv, "tok-i237-priv");
    expect(svc.lookup({ identity: priv, requesterTenant: "tenant-other" })).toMatchObject({ kind: "rejected", code: "scope_denied" });
    expect(svc.lookup({ identity: priv, requesterTenant: "tenant-i237" })).toMatchObject({ kind: "hit" });

    // Evict the shared artifact, then re-admit under a fresh epoch.
    assertOk(svc.beginEviction({ fingerprint: fp1, reason: "storage_pressure", now: LATER }), "beginEviction");
    assertOk(svc.completeEviction({ fingerprint: fp1, reason: "storage_pressure", bytesFreed: 1024, now: LATER }), "completeEviction");
    expect(svc.lookup({ identity: ociBlobIdentity(), requesterTenant: null })).toMatchObject({ kind: "miss", code: "evicted" });
    const fp1Again = publishAvailable(svc, ociBlobIdentity(), "tok-i237-b");
    expect(fp1Again).toBe(fp1);
    const publications = store.listReuseCatalogPublications(fp1);
    expect(publications.map((p) => p.publication_epoch)).toEqual([1, 2]);

    store.close();

    // Lock released: verify the schema outcome on the closed file.
    expect(rawUserVersion(DB!)).toBe(2);
    const names = rawTableNames(DB!);
    expect(names).toContain("reuse_catalog");
    expect(names).toContain("reuse_catalog_publications");
    // v0.4 rows byte-identical to the phase-1 snapshot after the reuse lifecycle.
    expect(rawNonReuseDump(DB!)).toEqual(snapshot.tables);

    // --- reopen: nothing lost, nothing overwritten -------------------------
    const reopened = new SqliteStore(DB!);
    // v0.5 rows survived the restart.
    expect(reopened.getReuseCatalogRecord(fp1)?.state).toBe("AVAILABLE");
    expect(reopened.getReuseCatalogRecord(fpPriv)?.state).toBe("AVAILABLE");
    expect(reopened.getEnvironment("env-i237-0001")?.state).toBe("READY");
    reopened.close();

    console.log(`I237_PHASE2 user_version=2 stable; reuse fingerprints: shared=${fp1.slice(0, 12)} private=${fpPriv.slice(0, 12)}`);
  });
});

describe("I237 phase 3: fresh main database carries v0.4 + v0.5 rows across restart", () => {
  it("mixed durable state survives close/reopen with the registry-head schema version", () => {
    const dir = mkdtempSync(join(tmpdir(), "i237-main-fresh-"));
    const path = join(dir, "control-plane.sqlite3");
    try {
      const store = new SqliteStore(path);

      // One v0.4-family durable row and one v0.5 reuse row in the same fresh DB.
      store.insertJob({
        job_id: "job-i237-fresh",
        spec: makeSpec({ job: { idempotency_key: "i237-fresh", tenant: "tenant-i237" } }),
        state: "Queued",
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
      });
      const svc = new ReuseCatalogService({ store });
      const fp = publishAvailable(svc, ociBlobIdentity(), "tok-fresh");
      store.close();

      const reopened = new SqliteStore(path);
      expect(reopened.getJob("job-i237-fresh")).toBeDefined();
      expect(reopened.getReuseCatalogRecord(fp)?.state).toBe("AVAILABLE");
      reopened.close();
      expect(rawUserVersion(path)).toBe(2);
    } finally {
      // Best-effort: Windows can transiently deny temp-dir deletion while AV
      // scans the just-closed sqlite file; the OS temp cleaner covers the rest.
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        /* temp dir, best effort */
      }
    }
  });
});

// Keep a marker so accidental execution without the env gates is visible.
if (!DB || !SNAPSHOT) {
  console.log("I237_ORACLE phase-2 env gates absent: only phase 3 (fresh-database) runs.");
}
