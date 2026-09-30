/**
 * D001 (#34) BreakGlass store tests: durable write-ahead intent, observed
 * allocation persistence, identity-conflict fail-closed, nonterminal
 * discovery for restart reconciliation, and file-backed reopen (T13).
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteStore } from "../src/store/sqlite.ts";
import type { BreakGlassRecord } from "../src/store/sqlite.ts";

const NOW = "2026-09-29T00:00:00Z";

function makeRecord(overrides: Partial<BreakGlassRecord> = {}): BreakGlassRecord {
  return {
    operation_id: "bg-0123456789abcdef01234567-g1",
    deployment: "dep-1",
    provider: "aliyun",
    region: "cn-test",
    lease_id: "lease-1",
    instance_id: "i-1",
    ssh_port: 35217,
    source_cidr: "1.2.3.4/32",
    provider_identity: null,
    allocation_id: null,
    public_ip: null,
    ownership_source: "ecf_allocated",
    state: "requested",
    last_error: null,
    created_at: NOW,
    updated_at: NOW,
    ...overrides,
  };
}

describe("breakglass_ssh store (D001)", () => {
  let store: SqliteStore;

  beforeEach(() => {
    store = new SqliteStore(":memory:");
  });
  afterEach(() => {
    store.close();
  });

  it("round-trips a write-ahead intent and its observed allocation", () => {
    const rec = makeRecord();
    store.createBreakGlassIntent(rec);
    expect(store.getBreakGlassByOperation(rec.operation_id)).toEqual(rec);

    const updated = store.updateBreakGlassObservedAllocation(
      rec.operation_id,
      { allocationId: "eip-alloc-1", publicIp: "203.0.113.7", providerIdentity: "ecf-ssh-bg-x" },
      "2026-09-29T00:00:01Z",
    );
    expect(updated.allocation_id).toBe("eip-alloc-1");
    expect(updated.public_ip).toBe("203.0.113.7");
    expect(updated.provider_identity).toBe("ecf-ssh-bg-x");
    expect(updated.state).toBe("requested"); // observation never invents a state

    store.updateBreakGlassState(rec.operation_id, "associated");
    expect(store.getBreakGlassByOperation(rec.operation_id)?.state).toBe("associated");
  });

  it("idempotent intent insert for the same lifecycle, conflict on drift", () => {
    const rec = makeRecord();
    store.createBreakGlassIntent(rec);
    store.createBreakGlassIntent(rec); // same content → idempotent

    expect(() => store.createBreakGlassIntent(makeRecord({ instance_id: "i-2" }))).toThrowError(/different content/i);
  });

  it("D001-T10: rebinding an operation to a different allocation fails closed", () => {
    const rec = makeRecord();
    store.createBreakGlassIntent(rec);
    store.updateBreakGlassObservedAllocation(rec.operation_id, { allocationId: "eip-a" });

    expect(() => store.updateBreakGlassObservedAllocation(rec.operation_id, { allocationId: "eip-b" })).toThrowError(
      /refusing to rebind/i,
    );
    // The original binding is untouched.
    expect(store.getBreakGlassByOperation(rec.operation_id)?.allocation_id).toBe("eip-a");
    // Same id / null id observations remain fine.
    expect(() => store.updateBreakGlassObservedAllocation(rec.operation_id, { allocationId: "eip-a" })).not.toThrow();
    expect(() => store.updateBreakGlassObservedAllocation(rec.operation_id, { allocationId: null })).not.toThrow();
  });

  it("target lookup returns the newest nonterminal record only", () => {
    const g1 = makeRecord({ state: "released" });
    const g2 = makeRecord({ operation_id: "bg-0123456789abcdef01234567-g2", state: "error", last_error: "boom" });
    store.createBreakGlassIntent(g1);
    store.createBreakGlassIntent(g2);

    const live = store.findLiveBreakGlassByTarget("dep-1", "aliyun", "lease-1", "i-1");
    expect(live?.operation_id).toBe(g2.operation_id); // released g1 is terminal, error g2 is not

    store.updateBreakGlassState(g2.operation_id, "released");
    expect(store.findLiveBreakGlassByTarget("dep-1", "aliyun", "lease-1", "i-1")).toBeUndefined();
    expect(store.listBreakGlassByTarget("dep-1", "aliyun", "lease-1", "i-1")).toHaveLength(2);
  });

  it("listNonterminalBreakGlass covers every retryable state", () => {
    const rows: BreakGlassRecord[] = [
      makeRecord({ operation_id: "op-requested", state: "requested" }),
      makeRecord({ operation_id: "op-allocated", state: "allocated" }),
      makeRecord({ operation_id: "op-associated", state: "associated" }),
      makeRecord({ operation_id: "op-releasing", state: "releasing" }),
      makeRecord({ operation_id: "op-error", state: "error" }),
      makeRecord({ operation_id: "op-released", state: "released" }),
    ];
    for (const r of rows) store.createBreakGlassIntent(r);
    const ids = store.listNonterminalBreakGlass().map((r) => r.operation_id);
    expect(ids).toEqual(["op-allocated", "op-associated", "op-error", "op-releasing", "op-requested"]);
  });

  it("D001-T13: authority survives file-backed close/reopen", () => {
    const dir = mkdtempSync(join(tmpdir(), "ecf-bg-store-"));
    const path = join(dir, "cp.sqlite");
    const rec = makeRecord({ allocation_id: null });
    try {
      const first = new SqliteStore(path);
      first.createBreakGlassIntent(rec);
      first.updateBreakGlassObservedAllocation(rec.operation_id, { allocationId: "eip-alloc-9", publicIp: "198.51.100.9" });
      first.updateBreakGlassState(rec.operation_id, "associated");
      first.close();

      const second = new SqliteStore(path);
      const reloaded = second.getBreakGlassByOperation(rec.operation_id);
      expect(reloaded).toMatchObject({
        operation_id: rec.operation_id,
        allocation_id: "eip-alloc-9",
        public_ip: "198.51.100.9",
        state: "associated",
      });
      expect(second.findLiveBreakGlassByTarget("dep-1", "aliyun", "lease-1", "i-1")?.operation_id).toBe(rec.operation_id);
      second.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
