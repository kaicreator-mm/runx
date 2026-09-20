/**
 * Sweeper tests (§17.5, AC7): expired-lease release after grace, orphan GC
 * with label proof, report-only on lease-store errors, deployment isolation.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { EcfLabel, LaunchSpecSchema, managedLabels } from "@ecf/contracts";
import type { ManagedResource } from "@ecf/contracts";
import { Sweeper } from "../src/sweeper.ts";
import type { Store } from "../src/store/sqlite.ts";
import { TEST_DEPLOYMENT, makeHarness } from "./fakes.ts";
import type { Harness } from "./fakes.ts";

function resource(overrides: Partial<ManagedResource> & { resource_id: string }): ManagedResource {
  return {
    provider: "aliyun",
    region: "cn-home",
    labels: {},
    ...overrides,
  };
}

describe("Sweeper", () => {
  let h: Harness;
  beforeEach(() => {
    h = makeHarness();
  });

  async function boundLease(ttl = 600): Promise<string> {
    const lease = h.leases.createWriteAhead({ provider: "aliyun", ttl_seconds: ttl });
    await h.leases.acquire(
      lease.lease_id,
      LaunchSpecSchema.parse({ region: "cn-home", instance_type: "ecs.g7.large", billing: "spot" }),
    );
    expect(h.leases.get(lease.lease_id).state).toBe("Bound");
    return lease.lease_id;
  }

  it("releases Bound/Active leases only after expires_at + grace (§17.5)", async () => {
    const id = await boundLease(600); // expires 00:10:00
    h.clock.advance(660); // 00:11:00 — inside the 120s grace window
    let report = await h.sweeper.tick();
    expect(report.expiredReleased).toEqual([]);
    expect(h.leases.get(id).state).toBe("Bound");

    h.clock.advance(120); // 00:13:00 — past grace
    report = await h.sweeper.tick();
    expect(report.expiredReleased).toContain(id);
    expect(h.leases.get(id).state).toBe("Released");
    expect(h.engine.callsOf("release").length).toBeGreaterThan(0);

    // idempotent: another tick changes nothing
    const calls = h.engine.callsOf("release").length;
    report = await h.sweeper.tick();
    expect(report.expiredReleased).toEqual([]);
    expect(h.engine.callsOf("release")).toHaveLength(calls);
  });

  it("orphan GC: managed + this deployment + lease row gone + expiry+grace elapsed → deleted", async () => {
    const live = await boundLease(3600);
    h.provider.managed = [
      resource({
        resource_id: "i-orphan",
        labels: managedLabels({ deployment: TEST_DEPLOYMENT, leaseId: "lease-gone", tenant: "default", purpose: "job", expiresAt: "2026-09-20T00:00:00Z" }),
      }),
      resource({
        resource_id: "i-kept",
        labels: managedLabels({ deployment: TEST_DEPLOYMENT, leaseId: live, expiresAt: "2026-09-20T00:00:00Z" }),
      }),
      resource({
        resource_id: "i-fresh-orphan",
        labels: managedLabels({ deployment: TEST_DEPLOYMENT, leaseId: "lease-gone-2", expiresAt: "2026-09-20T01:00:00Z" }),
      }),
      resource({
        resource_id: "i-no-expiry",
        labels: managedLabels({ deployment: TEST_DEPLOYMENT, leaseId: "lease-gone-3" }),
      }),
    ];
    h.clock.advance(200); // now 00:03:20 — orphan expiry 00:00 + 120s grace elapsed

    const report = await h.sweeper.tick();
    expect(report.deleted).toEqual(["i-orphan"]);
    expect(h.provider.releasedResourceIds).toEqual(["i-orphan"]);
    // unprovable / unexpired orphans are reported, never deleted
    const reportedIds = report.reportedOnly.map((r) => r.resource_id);
    expect(reportedIds).toContain("i-fresh-orphan");
    expect(reportedIds).toContain("i-no-expiry");
    expect(reportedIds).not.toContain("i-orphan");
    // a resource whose lease row exists is left alone
    expect(h.provider.releasedResourceIds).not.toContain("i-kept");
    expect(report.errors).toEqual([]);
  });

  it("never touches resources of other deployments, even if the provider lists them (AC7)", async () => {
    const foreign = resource({
      resource_id: "i-foreign",
      labels: managedLabels({ deployment: "other-deployment", leaseId: "lease-gone", expiresAt: "2026-09-20T00:00:00Z" }),
    });
    const unmanaged = resource({ resource_id: "i-unmanaged", labels: { "ecf:lease": "lease-gone" } });
    // bypass the fake's own filter to exercise the sweeper's isManagedBy gate
    h.provider.listManaged = async () => [foreign, unmanaged];
    h.clock.advance(500);

    const report = await h.sweeper.tick();
    expect(report.deleted).toEqual([]);
    expect(report.reportedOnly).toEqual([]);
    expect(h.provider.releasedResourceIds).toEqual([]);
  });

  it("lease-store read failure → report-only mode: zero deletes (AC7/§17.5)", async () => {
    h.provider.managed = [
      resource({
        resource_id: "i-orphan",
        labels: managedLabels({ deployment: TEST_DEPLOYMENT, leaseId: "lease-gone", expiresAt: "2026-09-20T00:00:00Z" }),
      }),
    ];
    h.clock.advance(500);

    const broken = new Proxy(h.store, {
      get(target, prop, receiver) {
        if (prop === "getLease") {
          return () => {
            throw new Error("db offline");
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
      },
    }) as unknown as Store;

    const sweeper = new Sweeper({
      store: broken,
      leases: h.leases,
      providers: [h.provider],
      config: { deployment: TEST_DEPLOYMENT, graceSeconds: 120 },
      clock: h.clock.fn,
    });
    const report = await sweeper.tick();
    expect(report.deleted).toEqual([]); // NOTHING deleted while the store is degraded
    expect(report.reportedOnly.map((r) => r.resource_id)).toContain("i-orphan");
    expect(report.errors.join(";")).toContain("lease store read failed");
    expect(h.provider.releasedResourceIds).toEqual([]);
  });

  it("provider listManaged failure is captured, tick survives", async () => {
    h.provider.listManaged = async () => {
      throw new Error("api down");
    };
    const id = await boundLease(1);
    h.clock.advance(500);
    const report = await h.sweeper.tick();
    expect(report.errors.join(";")).toContain("api down");
    // expired-lease release still happened even though GC listing failed
    expect(report.expiredReleased).toContain(id);
    expect(h.leases.get(id).state).toBe("Released");
  });

  it("synthetic orphan leases carry the label identity (§17.2)", async () => {
    h.provider.managed = [
      resource({
        resource_id: "i-orphan",
        labels: {
          ...managedLabels({ deployment: TEST_DEPLOYMENT, leaseId: "lease-xyz", tenant: "t9", expiresAt: "2026-09-20T00:00:00Z" }),
          [EcfLabel.purpose]: "job",
        },
      }),
    ];
    h.clock.advance(500);
    let releasedLeaseId = "";
    h.engine.releaseResults.push({ status: "released" });
    const origRelease = h.provider.release.bind(h.provider);
    h.provider.release = async (lease) => {
      releasedLeaseId = lease.lease_id;
      return origRelease(lease);
    };
    const report = await h.sweeper.tick();
    expect(report.deleted).toEqual(["i-orphan"]);
    expect(releasedLeaseId).toBe("lease-xyz");
  });
});
