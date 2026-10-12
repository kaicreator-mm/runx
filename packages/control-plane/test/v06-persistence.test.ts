import { afterEach, describe, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { IncompatibleStoreSchemaError, SqliteStore, ENV002_SCHEMA_VERSION } from "../src/store/sqlite.ts";
import { STORE_SCHEMA_VERSION_HEAD } from "../src/store/migrations.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const initial = {
  effective_tenant: "deployment-tenant",
  record_kind: "workspace_binding" as const,
  record_id: "workspace-bind-01",
  state: "AUTHORIZED",
  payload: { owner_id: "env-01", lease_epoch: 3 },
  create_request_key: "create-01",
  created_at: "2026-10-12T00:00:00Z",
  updated_at: "2026-10-12T00:00:00Z",
};

describe("v0.6 K01 additive and bounded SQLite projections", () => {
  it("creates and reopens the only monotonic schema without duplicating existing authorities", () => {
    const dir = mkdtempSync(join(tmpdir(), "runx-k01-"));
    dirs.push(dir);
    const file = join(dir, "control.db");
    const s = new SqliteStore(file);
    expect(ENV002_SCHEMA_VERSION).toBe(STORE_SCHEMA_VERSION_HEAD);
    const v = s.createV06ProductRecord(initial);
    expect(v.revision).toBe(1);
    expect(s.createV06ProductRecord(initial)).toEqual(v);
    s.close();

    const reopened = new SqliteStore(file);
    expect(reopened.getV06ProductRecord({
      effective_tenant: initial.effective_tenant,
      record_kind: initial.record_kind,
      record_id: initial.record_id,
    })).toEqual(v);
    reopened.close();

    const raw = new DatabaseSync(file);
    const persisted = raw.prepare("PRAGMA user_version").get() as { user_version: number };
    expect(persisted.user_version).toBe(STORE_SCHEMA_VERSION_HEAD);
    for (const legacyOwner of ["jobs", "leases", "environments", "environment_operations", "runtime_revisions"]) {
      const found = raw.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(legacyOwner);
      expect(found).not.toBeUndefined();
    }
    raw.close();
  });

  it("enforces tenant isolation, idempotency and expected-revision CAS", () => {
    const s = new SqliteStore(":memory:");
    const created = s.createV06ProductRecord(initial);
    expect(s.getV06ProductRecord({
      effective_tenant: "foreign", record_kind: "workspace_binding", record_id: initial.record_id,
    })).toBeUndefined();
    expect(() => s.createV06ProductRecord({ ...initial, payload: { owner_id: "foreign" } })).toThrow();
    expect(() => s.createV06ProductRecord({ ...initial, record_id: "other-record" })).toThrow();

    const changed = s.compareAndSwapV06ProductRecord({
      effective_tenant: initial.effective_tenant,
      record_kind: initial.record_kind, record_id: initial.record_id,
      expected_revision: created.revision,
      next_state: "READY", next_payload: { owner_id: "env-01", lease_epoch: 3, ready: true },
      updated_at: "2026-10-12T00:01:00Z",
    });
    expect(changed.revision).toBe(2);
    expect(changed.state).toBe("READY");
    // Create replay after legitimate state change is idempotent, not a rollback.
    expect(s.createV06ProductRecord(initial)).toEqual(changed);
    expect(() => s.compareAndSwapV06ProductRecord({
      effective_tenant: initial.effective_tenant, record_kind: initial.record_kind,
      record_id: initial.record_id, expected_revision: 1,
      next_state: "STALE", next_payload: {}, updated_at: "2026-10-12T00:02:00Z",
    })).toThrow();
    expect(s.getV06ProductRecord({
      effective_tenant: initial.effective_tenant, record_kind: initial.record_kind,
      record_id: initial.record_id,
    })?.state).toBe("READY");
    s.close();
  });

  it("refuses raw secrets or credentials in bounded product records", () => {
    const s = new SqliteStore(":memory:");
    for (const payload of [
      { password: "plaintext-password" },
      { nested: { apiKey: "plaintext-value" } },
      { authorization: "Bearer long-credential-token" },
      { credential_ref: "secret-ref:opaque", private_key: "plaintext" },
    ]) {
      expect(() => s.createV06ProductRecord({
        ...initial, record_id: "sensitive-resource", create_request_key: "sensitive-request", payload,
      })).toThrow();
    }
    expect(s.createV06ProductRecord({
      ...initial, record_id: "reference-resource", create_request_key: "reference-request",
      payload: { credential_ref: "secret-ref:opaque" },
    }).revision).toBe(1);
    s.close();
  });

  it("rejects invalid record kinds rather than creating generic Job or Lease ownership", () => {
    const s = new SqliteStore(":memory:");
    expect(() => s.createV06ProductRecord({
      ...initial, record_kind: "lease" as typeof initial.record_kind,
    })).toThrow();
    expect(() => s.createV06ProductRecord({
      ...initial, effective_tenant: "",
    })).toThrow();
    s.close();
  });

  it("refuses a database from a newer binary without corrupting it", () => {
    const dir = mkdtempSync(join(tmpdir(), "runx-k01-newer-"));
    dirs.push(dir);
    const file = join(dir, "newer.db");
    const db = new DatabaseSync(file);
    db.exec(`PRAGMA user_version = ${STORE_SCHEMA_VERSION_HEAD + 1}`);
    db.close();
    expect(() => new SqliteStore(file)).toThrow(IncompatibleStoreSchemaError);
    const read = new DatabaseSync(file);
    const persisted = read.prepare("PRAGMA user_version").get() as { user_version: number };
    expect(persisted.user_version).toBe(STORE_SCHEMA_VERSION_HEAD + 1);
    read.close();
  });
});
