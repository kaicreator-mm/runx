import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ComputeOfferSchema,
  ComputeRequirementSchema,
  EcfError,
  offerSatisfies,
} from "@ecf/contracts";
import type { ComputeRequirement } from "@ecf/contracts";
import { FakeProvider, FAKE_CATALOG } from "../src/fake.ts";
import { makeLease, makeSpec } from "./helpers.ts";

const req2c4g: ComputeRequirement = ComputeRequirementSchema.parse({
  cpu: 2,
  memory_gib: 4,
  max_seconds: 3600,
});

afterEach(() => {
  vi.useRealTimers();
});

describe("FakeProvider market data", () => {
  it("emits well-formed offers across regions x types x billing", async () => {
    const provider = new FakeProvider();
    const offers = await provider.listOffers(req2c4g);
    // 2 regions x 5 types x 2 billing modes
    expect(offers).toHaveLength(2 * FAKE_CATALOG.length * 2);
    for (const o of offers) {
      expect(() => ComputeOfferSchema.parse(o)).not.toThrow();
      expect(o.resource_class).toBe("elastic");
      expect(o.provider).toBe("fake");
    }
  });

  it("produces offers that satisfy the requirement with correct spot economics", async () => {
    const provider = new FakeProvider();
    const offers = await provider.listOffers(req2c4g);
    const fitting = offers.filter((o) => offerSatisfies(o, req2c4g));
    expect(fitting.length).toBeGreaterThan(0);
    for (const o of fitting) {
      expect(o.vcpu).toBeGreaterThanOrEqual(2);
      expect(o.memory_gib).toBeGreaterThanOrEqual(4);
      expect(o.arch).toBe("x86_64");
    }
    const eastSpotLarge = offers.find(
      (o) => o.region === "fake-east" && o.instance_type === "fake.c1.large" && o.billing === "spot",
    );
    expect(eastSpotLarge).toBeDefined();
    // 0.40 on-demand * 0.20 discount = 0.08, 1h protection, 0.05 interruption
    expect(eastSpotLarge?.price_per_hour).toBeCloseTo(0.08, 4);
    expect(eastSpotLarge?.on_demand_price_per_hour).toBeCloseTo(0.4, 4);
    expect(eastSpotLarge?.protection_seconds).toBe(3600);
    expect(eastSpotLarge?.interruption_rate).toBeCloseTo(0.05, 5);
  });

  it("honours region filtering from the requirement", async () => {
    const provider = new FakeProvider();
    const offers = await provider.listOffers(
      ComputeRequirementSchema.parse({ cpu: 2, memory_gib: 4, max_seconds: 3600, regions: ["fake-west"] }),
    );
    expect(offers.length).toBeGreaterThan(0);
    expect(offers.every((o) => o.region === "fake-west")).toBe(true);
  });

  it("injects sold-out state into checkStock", async () => {
    const provider = new FakeProvider();
    const offers = await provider.listOffers(req2c4g);
    const eastLarge = offers.find(
      (o) => o.region === "fake-east" && o.instance_type === "fake.c1.large",
    )!;
    expect(await provider.checkStock(eastLarge)).toBe(true);
    provider.setSoldOut("fake-east-a", "fake.c1.large");
    expect(await provider.checkStock(eastLarge)).toBe(false);
    // A different shape is still available.
    const other = offers.find((o) => o.instance_type === "fake.c1.xlarge")!;
    expect(await provider.checkStock(other)).toBe(true);
    provider.setSoldOut("fake-east-a", "fake.c1.large", false);
    expect(await provider.checkStock(eastLarge)).toBe(true);
  });

  it("exposes deterministic provider facts and default regions", () => {
    const provider = new FakeProvider();
    const facts = provider.providerFacts();
    expect(facts.provider).toBe("fake");
    expect(facts.supports.spot).toBe(true);
    expect(facts.interruption.protection_seconds_default).toBe(3600);
    expect(provider.defaultRegions()).toEqual(["fake-east", "fake-west"]);
  });
});

describe("FakeProvider lifecycle", () => {
  it("is idempotent per (lease_id, epoch) token", async () => {
    const provider = new FakeProvider();
    const lease = makeLease({ lease_id: "L", epoch: 1 });
    const spec = makeSpec();
    const a1 = await provider.acquire(lease, spec);
    const a2 = await provider.acquire(lease, spec);
    expect(a1.status).toBe("acquired");
    expect(a2.status).toBe("already_exists");
    expect(a2.resource_id).toBe(a1.resource_id);
    expect(provider.liveInstanceCount()).toBe(1);

    // A new epoch => a new token => a distinct instance.
    const lease2 = makeLease({ lease_id: "L", epoch: 2 });
    const a3 = await provider.acquire(lease2, spec);
    expect(a3.status).toBe("acquired");
    expect(a3.resource_id).not.toBe(a1.resource_id);
    expect(provider.liveInstanceCount()).toBe(2);
  });

  it("simulates TTL expiry: observe flips to not_found", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    const provider = new FakeProvider();
    const acq = await provider.acquire(makeLease(), makeSpec({ ttl_minutes: 1 }));
    const rid = acq.resource_id!;
    expect((await provider.observe(makeLease({ resource_id: rid }))).status).toBe("running");
    vi.advanceTimersByTime(2 * 60 * 1000);
    expect((await provider.observe(makeLease({ resource_id: rid }))).status).toBe("not_found");
    expect(provider.liveInstanceCount()).toBe(0);
  });

  it("renew extends expiry past the original TTL", async () => {
    vi.useFakeTimers();
    const t0 = Date.parse("2026-01-01T00:00:00Z");
    vi.setSystemTime(new Date(t0));
    const provider = new FakeProvider();
    const acq = await provider.acquire(makeLease(), makeSpec({ ttl_minutes: 1 }));
    const rid = acq.resource_id!;
    const later = new Date(t0 + 120_000).toISOString().replace(/\.\d{3}Z$/, "Z");
    const renewed = await provider.renew(makeLease({ resource_id: rid }), later);
    expect(renewed.status).toBe("renewed");
    expect(renewed.expires_at).toBe(later);
    expect(provider.describe(rid)?.expires_at).toBe(later);
    // Still alive at t0+90s (past the original 60s TTL).
    vi.advanceTimersByTime(90_000);
    expect((await provider.observe(makeLease({ resource_id: rid }))).status).toBe("running");
    // Gone after the renewed expiry.
    vi.advanceTimersByTime(40_000);
    expect((await provider.observe(makeLease({ resource_id: rid }))).status).toBe("not_found");
  });

  it("renew on an unknown/expired resource reports not_found", async () => {
    const provider = new FakeProvider();
    const res = await provider.renew(makeLease({ resource_id: "fake-i-missing" }), "2999-01-01T00:00:00Z");
    expect(res.status).toBe("not_found");
  });

  it("injects interruption events", async () => {
    const provider = new FakeProvider();
    const acq = await provider.acquire(makeLease(), makeSpec());
    const rid = acq.resource_id!;
    expect((await provider.observe(makeLease({ resource_id: rid }))).status).toBe("running");
    provider.markInterrupted(rid);
    const obs = await provider.observe(makeLease({ resource_id: rid }));
    expect(obs.status).toBe("interrupted");
    expect(obs.interrupt_at).toBeTruthy();
    expect(() => provider.markInterrupted("fake-i-nope")).toThrow(EcfError);
  });

  it("release is idempotent (second release reports not_found)", async () => {
    const provider = new FakeProvider();
    const acq = await provider.acquire(makeLease(), makeSpec());
    const rid = acq.resource_id!;
    const lease = makeLease({ resource_id: rid });
    expect((await provider.release(lease)).status).toBe("released");
    expect((await provider.release(lease)).status).toBe("not_found");
    expect(provider.liveInstanceCount()).toBe(0);
  });

  it("lists managed resources scoped to a deployment (GC support)", async () => {
    const provider = new FakeProvider();
    await provider.acquire(
      makeLease({ lease_id: "A" }),
      makeSpec({ labels: { "ecf:managed": "true", "ecf:deployment": "dep-1", "ecf:lease": "A" } }),
    );
    await provider.acquire(
      makeLease({ lease_id: "B" }),
      makeSpec({ labels: { "ecf:managed": "true", "ecf:deployment": "dep-2", "ecf:lease": "B" } }),
    );
    const dep1 = await provider.listManaged("dep-1");
    expect(dep1).toHaveLength(1);
    expect(dep1[0]?.provider).toBe("fake");
    expect(dep1[0]?.labels["ecf:lease"]).toBe("A");
    expect(await provider.listManaged("dep-3")).toHaveLength(0);
  });
});
