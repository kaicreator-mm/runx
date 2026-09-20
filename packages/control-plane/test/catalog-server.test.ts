/**
 * CatalogService (§18) + createControlPlane wiring/start/stop smoke tests.
 */
import { describe, expect, it } from "vitest";
import { CatalogRefreshPolicySchema } from "@ecf/contracts";
import { CatalogService } from "../src/catalog.ts";
import { SqliteStore } from "../src/store/sqlite.ts";
import { createControlPlane } from "../src/server.ts";
import { FakeLeaseEngine, FakeOfferEngine, TestClock } from "./fakes.ts";

describe("CatalogService", () => {
  it("refresh persists snapshots; getLatest returns the newest", async () => {
    const store = new SqliteStore(":memory:");
    const clock = new TestClock();
    let version = 0;
    const catalog = new CatalogService({
      store,
      deployment: "test-deploy",
      clock: clock.fn,
      refresher: async (now) => {
        version += 1;
        return {
          providers: ["aliyun"],
          instance_types: [{ provider: "aliyun", instance_type: `ecs.v${version}`, vcpu: 2, memory_gib: 4, arch: "x86_64", gpu: 0, capabilities: [] }],
          prices: [
            { provider: "aliyun", region: "cn-home", zone: "", instance_type: `ecs.v${version}`, billing: "spot", price_per_hour: 0.3, currency: "CNY", observed_at: now },
          ],
        };
      },
    });
    const first = await catalog.refresh();
    expect(first.snapshot_id).toBeTruthy();
    expect(first.fetched_at).toBe(clock.now);
    expect(first.instance_types[0]?.instance_type).toBe("ecs.v1");
    clock.advance(60);
    await catalog.refresh();
    const latest = catalog.getLatest();
    expect(latest?.instance_types[0]?.instance_type).toBe("ecs.v2");
    expect(latest?.prices).toHaveLength(1);
  });

  it("refreshIfDue honors the spot-price granularity policy (§18)", async () => {
    const store = new SqliteStore(":memory:");
    const clock = new TestClock();
    let calls = 0;
    const catalog = new CatalogService({
      store,
      deployment: "test-deploy",
      clock: clock.fn,
      policy: CatalogRefreshPolicySchema.parse({ spot_price_seconds: 300 }),
      refresher: async () => {
        calls += 1;
        return { providers: ["aliyun"] };
      },
    });
    await catalog.refreshIfDue(); // first refresh always runs
    expect(calls).toBe(1);
    clock.advance(60);
    expect(await catalog.refreshIfDue()).toBeNull(); // not due yet
    expect(calls).toBe(1);
    clock.advance(300);
    await catalog.refreshIfDue();
    expect(calls).toBe(2);
  });
});

describe("createControlPlane", () => {
  it("wires services, applies config defaults, and start/stop are safe", async () => {
    const clock = new TestClock();
    const cp = createControlPlane(
      { deployment: "d1", homeRegion: "cn-home", agentSecret: "sec" },
      { offerEngine: new FakeOfferEngine(), leaseEngine: new FakeLeaseEngine(clock), clock: clock.fn },
    );
    expect(cp.config.dbPath).toBe(":memory:");
    expect(cp.config.allowOnDemandFallback).toBe(false);
    expect(cp.config.retryOnInterrupt).toBe(true);
    expect(cp.config.renewLeadSeconds).toBe(600);
    expect(cp.config.ttlPadMinutes).toBe(15);
    expect(cp.config.graceSeconds).toBe(120);
    expect(cp.config.intervals.schedulerMs).toBe(5000);
    expect(cp.catalog).toBeUndefined();

    const health = await cp.api.inject({ method: "GET", url: "/v1/health" });
    expect(health.json()).toEqual({ ok: true, deployment: "d1" });

    cp.start();
    cp.start(); // idempotent
    cp.stop();
    await cp.close();
  });

  it("rejects invalid config", () => {
    expect(() =>
      createControlPlane({ deployment: "", homeRegion: "r" }, {
        offerEngine: new FakeOfferEngine(),
        leaseEngine: new FakeLeaseEngine(),
      }),
    ).toThrow();
  });
});
