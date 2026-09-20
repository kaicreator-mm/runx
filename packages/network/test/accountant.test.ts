/**
 * Byte accounting tests (§10.2 byte + tenant accounting, §10.5 hard budget,
 * NetworkReport shape from agent.ts).
 */
import { describe, expect, it, vi } from "vitest";
import { NetworkReportSchema, NetworkSpecSchema, NetworkUsageSchema } from "@ecf/contracts";
import { ByteAccountant, isInternalCategory, scopeKeyOf } from "../src/accountant.ts";

const FIXED_NOW = () => "2026-09-20T00:00:00Z";

describe("isInternalCategory mapping", () => {
  it("counts platform/provider_internal/oss/acr as internal, everything else external", () => {
    for (const internal of ["platform", "provider_internal", "oss", "acr"] as const) {
      expect(isInternalCategory(internal)).toBe(true);
    }
    for (const external of [
      "npm_proxy",
      "pypi_proxy",
      "maven_proxy",
      "git_mirror",
      "os_mirror",
      "registered_dependency_source",
      "allowlisted",
      "internet",
    ] as const) {
      expect(isInternalCategory(external)).toBe(false);
    }
  });
});

describe("ByteAccountant aggregation", () => {
  it("splits internal vs external bytes and tracks by_category", () => {
    const acc = new ByteAccountant({ now: FIXED_NOW });
    acc.record("oss", 100);
    acc.record("platform", 50);
    acc.record("provider_internal", 25);
    acc.record("acr", 10);
    acc.record("npm_proxy", 200);
    acc.record("internet", 300);
    const usage = acc.usage();
    expect(usage.internal_bytes).toBe(185);
    expect(usage.external_bytes).toBe(500);
    expect(usage.by_category).toEqual({
      acr: 10,
      internet: 300,
      npm_proxy: 200,
      oss: 100,
      platform: 50,
      provider_internal: 25,
    });
    expect(NetworkUsageSchema.parse(usage)).toEqual(usage); // contracts-shaped
  });

  it("aggregates per job, per lease, per tenant and globally (hierarchical fan-out)", () => {
    const acc = new ByteAccountant({ now: FIXED_NOW, tenantId: "t-default" });
    acc.record("internet", 100, { jobId: "j1", leaseId: "l1", tenantId: "t1" });
    acc.record("internet", 200, { jobId: "j2", leaseId: "l1", tenantId: "t1" });
    acc.record("oss", 500, { jobId: "j1", leaseId: "l2", tenantId: "t2" });

    expect(acc.usage({ jobId: "j1" }).external_bytes).toBe(100);
    expect(acc.usage("j2").external_bytes).toBe(200); // string form = jobId
    expect(acc.usage({ jobId: "j1" }).internal_bytes).toBe(500);
    expect(acc.usage({ leaseId: "l1" }).external_bytes).toBe(300);
    expect(acc.usage({ leaseId: "l2" }).internal_bytes).toBe(500);
    expect(acc.usage({ tenantId: "t1" }).external_bytes).toBe(300);
    expect(acc.usage({ tenantId: "t2" }).internal_bytes).toBe(500);
    expect(acc.usage().external_bytes).toBe(300); // global = everything
    expect(acc.usage().internal_bytes).toBe(500);

    const snap = acc.snapshot();
    expect(snap.byTenant.t1?.external_bytes).toBe(300);
    expect(snap.byJob.j2?.external_bytes).toBe(200);
    // tenant accounting for gateway billing (§10.2)
    expect(snap.byTenant.t2?.internal_bytes).toBe(500);
  });

  it("defaults scope from constructor and rejects invalid byte counts", () => {
    const acc = new ByteAccountant({ now: FIXED_NOW, jobId: "j1", leaseId: "l1", tenantId: "t1" });
    acc.record("internet", 10);
    expect(acc.usage("j1").external_bytes).toBe(10);
    expect(acc.usage({ leaseId: "l1" }).external_bytes).toBe(10);
    expect(() => acc.record("internet", -1)).toThrow(/non-negative/);
    expect(() => acc.record("internet", 1.5)).toThrow(/non-negative/);
  });

  it("computes external cost from costPerGib (per record and per accountant)", () => {
    const acc = new ByteAccountant({ now: FIXED_NOW, costPerGib: 2 });
    acc.record("internet", 2 ** 30); // 1 GiB → cost 2
    acc.record("internet", 2 ** 29, { costPerGib: 4 }); // 0.5 GiB @ 4 → cost 2
    acc.record("oss", 2 ** 30); // internal → no cost
    expect(acc.usage().estimated_cost).toBe(4);
    expect(acc.usage().by_category.oss).toBe(2 ** 30);
  });
});

describe("ByteAccountant hard budget (§10.5)", () => {
  const spec = NetworkSpecSchema.parse({
    egress_class: "internet",
    max_mbps: 100,
    max_external_bytes: 1000,
    budget_action: "terminate",
  });

  it("verdict tracks evaluateNetworkBudget and throws without any spec", () => {
    const acc = new ByteAccountant({ spec, jobId: "job-1", now: FIXED_NOW });
    acc.record("internet", 999, { jobId: "job-1" });
    expect(acc.verdict(spec, { jobId: "job-1" }).allowed).toBe(true);
    acc.record("internet", 1, { jobId: "job-1" }); // 1000 >= 1000
    const verdict = acc.verdict(spec, { jobId: "job-1" });
    expect(verdict.allowed).toBe(false);
    expect(verdict.action).toBe("terminate");
    expect(() => new ByteAccountant().verdict(undefined, "job-1")).toThrow(/no NetworkSpec/);
  });

  it("record() returns the verdict and the violation callback fires exactly on the crossing", () => {
    const acc = new ByteAccountant({ spec, jobId: "job-1", now: FIXED_NOW });
    const events: Array<{ action: string | null | undefined; key: string; bytes: number }> = [];
    const unsubscribe = acc.onViolation((event) =>
      events.push({ action: event.verdict.action, key: event.scopeKey, bytes: event.usage.external_bytes }),
    );

    let verdict = acc.record("internet", 999, { jobId: "job-1" });
    expect(verdict.allowed).toBe(true);
    expect(events).toEqual([]);

    verdict = acc.record("internet", 2, { jobId: "job-1" }); // 1001 >= 1000 → crossing
    expect(verdict.allowed).toBe(false);
    expect(verdict.action).toBe("terminate");
    expect(verdict.reason).toContain("budget");
    expect(events).toEqual([{ action: "terminate", key: "job:job-1", bytes: 1001 }]);

    // Further denied records do NOT re-fire (exactly once per scope crossing).
    acc.record("internet", 10, { jobId: "job-1" });
    expect(events.length).toBe(1);

    unsubscribe();
    acc.record("internet", 1001, { jobId: "job-2" }); // other scope crosses too — but unsubscribed
    expect(events.length).toBe(1);
  });

  it("enforces cost budgets via max_external_cost", () => {
    const costSpec = NetworkSpecSchema.parse({
      egress_class: "internet",
      max_mbps: 100,
      max_external_cost: 1,
      budget_action: "throttle",
    });
    const acc = new ByteAccountant({ spec: costSpec, costPerGib: 2, now: FIXED_NOW });
    expect(acc.record("internet", 2 ** 28).allowed).toBe(true); // 0.25 GiB @ 2/GiB → cost 0.5 < 1
    const verdict = acc.record("internet", 2 ** 28); // total cost 1 >= 1 → denied
    expect(verdict.allowed).toBe(false);
    expect(verdict.action).toBe("throttle");
    const usage = acc.usage();
    expect(usage.estimated_cost).toBe(1);
  });

  it("scopeKeyOf prefers job > lease > tenant > global", () => {
    expect(scopeKeyOf({ tenantId: "t", leaseId: "l", jobId: "j" })).toBe("job:j");
    expect(scopeKeyOf({ tenantId: "t", leaseId: "l" })).toBe("lease:l");
    expect(scopeKeyOf({ tenantId: "t" })).toBe("tenant:t");
    expect(scopeKeyOf({})).toBe("global");
  });
});

describe("ByteAccountant reporting", () => {
  it("builds a contracts-valid NetworkReport (agent.ts)", () => {
    const acc = new ByteAccountant({ now: FIXED_NOW, tenantId: "t1", leaseId: "l1", jobId: "j1" });
    acc.record("internet", 700);
    acc.record("oss", 300);
    const report = acc.networkReport({ epoch: 3 });
    const parsed = NetworkReportSchema.parse(report); // must parse against contracts
    expect(parsed).toEqual({
      job_id: "j1",
      lease_id: "l1",
      epoch: 3,
      external_bytes: 700,
      internal_bytes: 300,
      at: "2026-09-20T00:00:00Z",
    });
    // explicit overrides win
    const other = acc.networkReport({ epoch: 4, jobId: "j-other", leaseId: "l-other" });
    expect(other.job_id).toBe("j-other");
    expect(other.external_bytes).toBe(0);
  });

  it("requires a lease id for NetworkReport", () => {
    const acc = new ByteAccountant({ now: FIXED_NOW });
    expect(() => acc.networkReport({ epoch: 1 })).toThrow(/lease_id/);
  });

  it("keeps an append-only audit ring (bounded) and feeds the injected sink", () => {
    const sink = vi.fn();
    const acc = new ByteAccountant({ now: FIXED_NOW, ringSize: 3, sink });
    for (let i = 0; i < 5; i++) acc.record("internet", i + 1);
    expect(sink).toHaveBeenCalledTimes(5);
    const trail = acc.snapshot().auditTrail;
    expect(trail.length).toBe(3); // ring capped
    expect(trail.map((entry) => entry.bytes)).toEqual([3, 4, 5]); // oldest dropped, order kept
    for (const entry of trail) {
      expect(entry.category).toBe("internet");
      expect(entry.external).toBe(true);
      expect(entry.at).toBe("2026-09-20T00:00:00Z");
    }
  });

  it("serialize() is deterministic JSON of the snapshot", () => {
    const acc = new ByteAccountant({ now: FIXED_NOW, tenantId: "t1" });
    acc.record("internet", 10);
    acc.record("oss", 20);
    const once = acc.serialize();
    const twice = acc.serialize();
    expect(once).toBe(twice);
    const parsed = JSON.parse(once) as { global: { external_bytes: number } };
    expect(parsed.global.external_bytes).toBe(10);
  });
});
