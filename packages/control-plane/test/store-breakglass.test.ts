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
    // Same id re-observation remains fine.
    expect(() => store.updateBreakGlassObservedAllocation(rec.operation_id, { allocationId: "eip-a" })).not.toThrow();
  });

  // -------------------------------------------------------------------------
  // D001 review P1-04: monotonic identity boundary — a bound allocation or
  // provider identity can never be erased (null) or rebound.
  // -------------------------------------------------------------------------

  it("P1-04: clearing a bound allocation id fails closed (no 'instance now has a public IP' erasure)", () => {
    const rec = makeRecord();
    store.createBreakGlassIntent(rec);
    store.updateBreakGlassObservedAllocation(rec.operation_id, { allocationId: "eip-a", providerIdentity: "ecf-ssh-x" });

    expect(() => store.updateBreakGlassObservedAllocation(rec.operation_id, { allocationId: null })).not.toThrow(); // null is a no-op…
    expect(store.getBreakGlassByOperation(rec.operation_id)?.allocation_id).toBe("eip-a"); // …nothing was erased
  });

  it("P1-04: provider identity cannot be rebound or cleared once bound", () => {
    const rec = makeRecord();
    store.createBreakGlassIntent(rec);
    store.updateBreakGlassObservedAllocation(rec.operation_id, { providerIdentity: "ecf-ssh-a" });

    expect(() => store.updateBreakGlassObservedAllocation(rec.operation_id, { providerIdentity: "ecf-ssh-b" })).toThrowError(
      /refusing to rebind/i,
    );
    expect(() => store.updateBreakGlassObservedAllocation(rec.operation_id, { providerIdentity: null })).not.toThrow(); // no-op
    expect(store.getBreakGlassByOperation(rec.operation_id)?.provider_identity).toBe("ecf-ssh-a");
  });

  // -------------------------------------------------------------------------
  // D001 review P1-06: CAS state machine — terminal 'released' is immutable
  // and 'releasing' blocks open-side transitions.
  // -------------------------------------------------------------------------

  it("P1-06: released is terminal — released→associated fails closed, released→released is idempotent", () => {
    const rec = makeRecord();
    store.createBreakGlassIntent(rec);
    store.updateBreakGlassState(rec.operation_id, "released");

    expect(() => store.updateBreakGlassState(rec.operation_id, "associated")).toThrowError(/terminal 'released'/);
    expect(() => store.updateBreakGlassState(rec.operation_id, "error")).toThrowError(/terminal 'released'/);
    expect(() => store.updateBreakGlassState(rec.operation_id, "released")).not.toThrow();
  });

  it("P1-06: a releasing record (close in flight) cannot be driven back to an open state", () => {
    const rec = makeRecord();
    store.createBreakGlassIntent(rec);
    store.updateBreakGlassState(rec.operation_id, "associated");
    store.updateBreakGlassState(rec.operation_id, "releasing");

    expect(() => store.updateBreakGlassState(rec.operation_id, "associated")).toThrowError(/close in flight|releasing/);
    expect(() => store.updateBreakGlassState(rec.operation_id, "error", "release failed")).not.toThrow();
    store.updateBreakGlassState(rec.operation_id, "releasing");
    store.updateBreakGlassState(rec.operation_id, "released");
    expect(store.getBreakGlassByOperation(rec.operation_id)?.state).toBe("released");
  });

  it("P1-06: claimBreakGlassOperation returns the SAME live record for the same target (racing openers converge)", () => {
    const claim = (region = "cn-test") =>
      store.claimBreakGlassOperation({
        deployment: "dep-1",
        provider: "aliyun",
        leaseId: "lease-1",
        instanceId: "i-1",
        region,
        sshPort: 35217,
        sourceCidr: "1.2.3.4/32",
        operationIdForGeneration: (g) => `bg-claim-${g}`,
        createdAt: NOW,
      });

    const a = claim();
    const b = claim();
    expect(b.operation_id).toBe(a.operation_id);
    expect(store.listBreakGlassByTarget("dep-1", "aliyun", "lease-1", "i-1")).toHaveLength(1);
  });

  it("P1-06/P1-03: claiming an existing live record with a DIFFERENT region fails closed", () => {
    const claim = (region: string) =>
      store.claimBreakGlassOperation({
        deployment: "dep-1",
        provider: "aliyun",
        leaseId: "lease-1",
        instanceId: "i-1",
        region,
        sshPort: 35217,
        sourceCidr: "1.2.3.4/32",
        operationIdForGeneration: (g) => `bg-claim-${g}`,
        createdAt: NOW,
      });

    claim("cn-beijing");
    expect(() => claim("cn-shanghai")).toThrowError(/region/);
  });

  it("P3-77: claiming an existing live record with a DIFFERENT source CIDR fails closed", () => {
    const claim = (sourceCidr: string) =>
      store.claimBreakGlassOperation({
        deployment: "dep-1",
        provider: "aliyun",
        leaseId: "lease-1",
        instanceId: "i-1",
        region: "cn-test",
        sshPort: 35217,
        sourceCidr,
        operationIdForGeneration: (g) => `bg-cidr-${g}`,
        createdAt: NOW,
      });

    const first = claim("1.2.3.4/32");
    expect(first.source_cidr).toBe("1.2.3.4/32");
    expect(() => claim("5.6.7.8/32")).toThrowError(/source_cidr|drift|漂移/);
    // Drift is rejected atomically: original durable ownership remains intact.
    const live = store.findLiveBreakGlassByTarget("dep-1", "aliyun", "lease-1", "i-1");
    expect(live?.operation_id).toBe(first.operation_id);
    expect(live?.source_cidr).toBe("1.2.3.4/32");
    expect(() => claim("1.2.3.4/32")).not.toThrow();
  });

  it("P1-06: after the live generation is released, the next claim mints the NEXT generation", () => {
    const claim = () =>
      store.claimBreakGlassOperation({
        deployment: "dep-1",
        provider: "aliyun",
        leaseId: "lease-1",
        instanceId: "i-1",
        region: "cn-test",
        sshPort: 35217,
        sourceCidr: "1.2.3.4/32",
        operationIdForGeneration: (g) => `bg-claim-${g}`,
        createdAt: NOW,
      });

    const g1 = claim();
    store.updateBreakGlassState(g1.operation_id, "released");
    const g2 = claim();
    expect(g2.operation_id).toBe("bg-claim-2");
    expect(g2.state).toBe("requested");
  });

  it("P1-06: the DB itself enforces one live operation per target (partial unique index)", () => {
    store.createBreakGlassIntent(makeRecord());
    expect(() =>
      store.createBreakGlassIntent(makeRecord({ operation_id: "bg-second-live-row", state: "error" })),
    ).toThrowError(/UNIQUE constraint/);
    // …but a released row never blocks a fresh live one.
    store.updateBreakGlassState("bg-0123456789abcdef01234567-g1", "released");
    expect(() => store.createBreakGlassIntent(makeRecord({ operation_id: "bg-second-live-row", state: "requested" }))).not.toThrow();
  });

  it("P1-04/P1-06: reactivateBreakGlassAfterRacedRelease — the one authorized terminal transition", () => {
    const rec = makeRecord();
    store.createBreakGlassIntent(rec);
    store.updateBreakGlassObservedAllocation(rec.operation_id, { allocationId: "eip-raced-1" });
    store.updateBreakGlassState(rec.operation_id, "associated");
    store.updateBreakGlassState(rec.operation_id, "releasing");
    store.updateBreakGlassState(rec.operation_id, "released");

    // Not applicable while nonterminal (already terminal here — wrong-allocation is the real check).
    expect(() =>
      store.reactivateBreakGlassAfterRacedRelease(rec.operation_id, { allocationId: "eip-OTHER" }, "raced"),
    ).toThrowError(/refusing to rebind/);

    const r = store.reactivateBreakGlassAfterRacedRelease(rec.operation_id, { allocationId: "eip-raced-1" }, "close raced open (D001)");
    expect(r.state).toBe("error"); // nonterminal again — reconciliation can release
    expect(r.allocation_id).toBe("eip-raced-1");
    expect(r.last_error).toContain("raced");
    expect(store.listNonterminalBreakGlass().map((x) => x.operation_id)).toContain(rec.operation_id);
  });

  it("P1-04/P1-06: reactivation refuses a non-terminal record", () => {
    const rec = makeRecord();
    store.createBreakGlassIntent(rec);
    expect(() => store.reactivateBreakGlassAfterRacedRelease(rec.operation_id, { allocationId: "eip-x" }, "raced")).toThrowError(
      /not terminal 'released'/,
    );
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
    // One live operation per target is a DB-level invariant (partial unique
    // index, P1-06) — exercise each state on its own target.
    const rows: BreakGlassRecord[] = [
      makeRecord({ operation_id: "op-requested", state: "requested" }),
      makeRecord({ operation_id: "op-allocated", state: "allocated", instance_id: "i-allocated" }),
      makeRecord({ operation_id: "op-associated", state: "associated", instance_id: "i-associated" }),
      makeRecord({ operation_id: "op-releasing", state: "releasing", instance_id: "i-releasing" }),
      makeRecord({ operation_id: "op-error", state: "error", instance_id: "i-error" }),
      makeRecord({ operation_id: "op-released", state: "released", instance_id: "i-released" }),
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
