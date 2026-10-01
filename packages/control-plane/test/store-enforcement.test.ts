/**
 * N002 F1 store tests (F1-U4/X6): enforcement_bindings persistence through
 * the D003 store — write-ahead intent at assignment delivery, idempotent
 * re-write, drift conflicts fail closed, at most ONE live gate per job
 * (partial unique index), CAS status transitions, CP restart recovery from a
 * file-backed database, lease-release sweep.
 */
import { mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { EcfError } from "@ecf/contracts";
import { SqliteStore, type EnforcementBindingRecord } from "../src/store/sqlite.ts";

function record(overrides: Partial<EnforcementBindingRecord> = {}): EnforcementBindingRecord {
  return {
    job_id: "job-1",
    lease_id: "lease-1",
    epoch: 1,
    policy_revision: "a".repeat(64),
    enforcer_id: "enf-1",
    enforcer_revision: "r1",
    netns_name: "ecf-j-job-1",
    veth_host: "ecfv1",
    veth_job: "ecfj1",
    job_addr_cidr: "10.221.1.2/30",
    job_gateway: "10.221.1.1",
    status: "installing",
    last_reason: null,
    created_at: "2026-10-01T00:00:00.000Z",
    updated_at: "2026-10-01T00:00:00.000Z",
    ...overrides,
  };
}

describe("enforcement_bindings (N002 F1 store)", () => {
  it("write-ahead intent persists and reads back identically", () => {
    const store = new SqliteStore();
    const r = record();
    store.upsertEnforcementBinding(r);
    expect(store.getEnforcementBinding("job-1", "lease-1", 1)).toEqual(r);
    expect(store.findLiveEnforcementBinding("job-1")).toEqual(r);
    store.close();
  });

  it("idempotent re-write (same content, same status) is a no-op; same content different status uses the CAS", () => {
    const store = new SqliteStore();
    store.upsertEnforcementBinding(record());
    store.upsertEnforcementBinding(record()); // no-op
    expect(store.getEnforcementBinding("job-1", "lease-1", 1)?.status).toBe("installing");
    // delivery retry after a legal transition (e.g. re-delivered assignment)
    store.transitionEnforcementBinding("job-1", "lease-1", 1, "ready", "admitted");
    expect(store.getEnforcementBinding("job-1", "lease-1", 1)?.status).toBe("ready");
    store.close();
  });

  it("ANY drift under the same execution identity is a conflict (fail closed)", () => {
    const store = new SqliteStore();
    store.upsertEnforcementBinding(record());
    expect(() => store.upsertEnforcementBinding(record({ policy_revision: "b".repeat(64) }))).toThrow(EcfError);
    expect(() => store.upsertEnforcementBinding(record({ netns_name: "ecf-j-other" }))).toThrow(EcfError);
    expect(store.getEnforcementBinding("job-1", "lease-1", 1)?.policy_revision).toBe("a".repeat(64));
    store.close();
  });

  it("at most ONE live binding per job (partial unique index)", () => {
    const store = new SqliteStore();
    store.upsertEnforcementBinding(record());
    // different epoch, same job, still live → the index rejects it
    expect(() => store.upsertEnforcementBinding(record({ epoch: 2, netns_name: "ecf-j-job-1" }))).toThrow();
    // after the first binding turns terminal, a new epoch binding is allowed
    store.transitionEnforcementBinding("job-1", "lease-1", 1, "failed", "released");
    store.upsertEnforcementBinding(record({ epoch: 2 }));
    expect(store.findLiveEnforcementBinding("job-1")?.epoch).toBe(2);
    store.close();
  });

  it("CAS transitions: legal paths pass, illegal paths conflict, same-status is idempotent", () => {
    const store = new SqliteStore();
    store.upsertEnforcementBinding(record());
    store.transitionEnforcementBinding("job-1", "lease-1", 1, "ready", "admitted");
    store.transitionEnforcementBinding("job-1", "lease-1", 1, "ready", "duplicate running"); // idempotent + reason recorded
    expect(store.getEnforcementBinding("job-1", "lease-1", 1)?.last_reason).toBe("duplicate running");
    store.transitionEnforcementBinding("job-1", "lease-1", 1, "stale", "released");
    expect(() => store.transitionEnforcementBinding("job-1", "lease-1", 1, "ready", "zombie")).toThrow(EcfError);
    // installing → stale is illegal (never admitted is NEVER stale-as-ready)
    store.upsertEnforcementBinding(record({ epoch: 2 }));
    expect(() => store.transitionEnforcementBinding("job-1", "lease-1", 2, "stale", "shortcut")).toThrow(EcfError);
    store.transitionEnforcementBinding("job-1", "lease-1", 2, "failed", "refused before Running");
    store.close();
  });

  it("lease-release sweep marks live bindings stale (ready) / failed (never admitted)", () => {
    const store = new SqliteStore();
    store.upsertEnforcementBinding(record({ job_id: "job-a", status: "ready" }));
    store.upsertEnforcementBinding(record({ job_id: "job-b", status: "installing" }));
    const n = store.markLeaseEnforcementBindingsStale("lease-1", "lease released");
    expect(n).toBe(2);
    expect(store.getEnforcementBinding("job-a", "lease-1", 1)?.status).toBe("stale");
    expect(store.getEnforcementBinding("job-b", "lease-1", 1)?.status).toBe("failed");
    expect(store.listLiveEnforcementBindings("lease-1")).toEqual([]);
    store.close();
  });

  it("F1-X6: CP restart recovers bindings from a file-backed D003 store", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "ecf-f1-store-"));
    const dbPath = path.join(dir, "cp.sqlite3");
    {
      const store = new SqliteStore(dbPath);
      store.upsertEnforcementBinding(record({ status: "ready" }));
      store.transitionEnforcementBinding("job-1", "lease-1", 1, "ready", "admitted");
      store.close();
    }
    {
      const reopened = new SqliteStore(dbPath); // single-active re-admission
      const recovered = reopened.getEnforcementBinding("job-1", "lease-1", 1);
      expect(recovered?.status).toBe("ready");
      expect(recovered?.policy_revision).toBe("a".repeat(64));
      // no orphan enforcement: the recovered live binding is sweepable
      expect(reopened.listLiveEnforcementBindings("lease-1")).toHaveLength(1);
      reopened.close();
    }
  });
});
