import { describe, expect, it } from "vitest";
import { ComputeRequirementSchema, offerSatisfies } from "@ecf/contracts";
import type { ComputeRequirement } from "@ecf/contracts";
import { InMemoryProviderRegistry } from "../src/registry.ts";
import { SpotpickOfferEngine } from "../src/offer-engine.ts";
import { FakeProvider } from "../src/fake.ts";
import { ObservationRecorder } from "../src/observations.ts";
import { stubProvider } from "./helpers.ts";

const req: ComputeRequirement = ComputeRequirementSchema.parse({
  cpu: 2,
  memory_gib: 4,
  max_seconds: 3600,
});

class CountingFake extends FakeProvider {
  listCalls = 0;
  override async listOffers(r: ComputeRequirement) {
    this.listCalls++;
    return super.listOffers(r);
  }
}

describe("InMemoryProviderRegistry", () => {
  it("registers, lists and resolves providers", () => {
    const reg = new InMemoryProviderRegistry();
    const a = new FakeProvider({ name: "a" });
    const b = new FakeProvider({ name: "b" });
    reg.register(a);
    reg.register(b);
    expect(reg.list().map((p) => p.name).sort()).toEqual(["a", "b"]);
    expect(reg.get("a")).toBe(a);
    expect(reg.get("missing")).toBeUndefined();
    expect(reg.unregister("a")).toBe(true);
    expect(reg.get("a")).toBeUndefined();
  });

  it("rejects duplicate registration", () => {
    const reg = new InMemoryProviderRegistry();
    reg.register(new FakeProvider({ name: "dup" }));
    expect(() => reg.register(new FakeProvider({ name: "dup" }))).toThrow(/already registered/);
  });
});

describe("SpotpickOfferEngine", () => {
  it("collects offers across multiple providers", async () => {
    const reg = new InMemoryProviderRegistry();
    reg.register(new FakeProvider({ name: "fake-a" }));
    reg.register(new FakeProvider({ name: "fake-b" }));
    const engine = new SpotpickOfferEngine(reg);
    const offers = await engine.collectOffers(req);
    const names = new Set(offers.map((o) => o.provider));
    expect(names).toEqual(new Set(["fake-a", "fake-b"]));
    expect(offers.length).toBeGreaterThan(0);
  });

  it("degrades a throwing provider to a warning, keeping others", async () => {
    const reg = new InMemoryProviderRegistry();
    reg.register(new FakeProvider({ name: "healthy" }));
    reg.register(stubProvider("broken", { listOffers: async () => { throw new Error("boom"); } }));
    const engine = new SpotpickOfferEngine(reg);
    const result = await engine.collect(req);
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]?.provider).toBe("broken");
    expect(result.warnings[0]?.message).toContain("boom");
    expect(result.offers.length).toBeGreaterThan(0);
    expect(result.offers.every((o) => o.provider === "healthy")).toBe(true);
  });

  it("caches within TTL and refreshes after expiry (injected clock)", async () => {
    let now = Date.parse("2026-01-01T00:00:00Z");
    const reg = new InMemoryProviderRegistry();
    const provider = new CountingFake({ name: "fake" });
    reg.register(provider);
    const engine = new SpotpickOfferEngine(reg, { cacheTtlMs: 60_000, clock: () => now });

    await engine.collectOffers(req);
    expect(provider.listCalls).toBe(1);
    // Within TTL: served from cache, provider not re-queried.
    now += 30_000;
    const cached = await engine.collect(req);
    expect(cached.fromCache).toBe(true);
    expect(provider.listCalls).toBe(1);
    // Past TTL: refreshed.
    now += 61_000;
    const fresh = await engine.collect(req);
    expect(fresh.fromCache).toBe(false);
    expect(provider.listCalls).toBe(2);
    // invalidate() forces a refresh regardless of TTL.
    engine.invalidate();
    await engine.collect(req);
    expect(provider.listCalls).toBe(3);
  });

  it("different requirements get different cache keys", async () => {
    const reg = new InMemoryProviderRegistry();
    const provider = new CountingFake({ name: "fake" });
    reg.register(provider);
    const engine = new SpotpickOfferEngine(reg, { clock: () => Date.parse("2026-01-01T00:00:00Z") });
    const other = ComputeRequirementSchema.parse({ cpu: 4, memory_gib: 8, max_seconds: 3600 });
    await engine.collectOffers(req);
    await engine.collectOffers(other);
    expect(provider.listCalls).toBe(2);
    // Repeating the first is cached.
    await engine.collectOffers(req);
    expect(provider.listCalls).toBe(2);
  });

  it("ranks cheapest expected total first", async () => {
    const reg = new InMemoryProviderRegistry();
    reg.register(new FakeProvider({ name: "fake" }));
    const engine = new SpotpickOfferEngine(reg);
    const estimates = await engine.rank(req);
    expect(estimates.length).toBeGreaterThan(0);
    for (let i = 1; i < estimates.length; i++) {
      expect(estimates[i]!.total).toBeGreaterThanOrEqual(estimates[i - 1]!.total - 1e-9);
    }
    // Every ranked offer satisfies the requirement.
    for (const e of estimates) {
      expect(offerSatisfies(e.offer, req)).toBe(true);
    }
    // The cheapest total is a spot offer (spot < on-demand for the same shape).
    expect(estimates[0]!.offer.billing).toBe("spot");
  });

  it("checkStock delegates to the owning provider and records availability", async () => {
    const reg = new InMemoryProviderRegistry();
    const provider = new FakeProvider({ name: "fake" });
    reg.register(provider);
    const recorder = new ObservationRecorder({ clock: () => Date.parse("2026-01-01T00:00:00Z") });
    const engine = new SpotpickOfferEngine(reg, { observations: recorder });
    const offers = await engine.collectOffers(req);
    const east = offers.find((o) => o.region === "fake-east" && o.instance_type === "fake.c1.large")!;
    expect(await engine.checkStock(east)).toBe(true);
    provider.setSoldOut(east.zone, east.instance_type);
    expect(await engine.checkStock(east)).toBe(false);
    const avail = recorder.availability("fake", east.region, east.instance_type)!;
    expect(avail.in_stock).toBe(false);
    expect(avail.sold_out_rate).toBeCloseTo(0.5, 5);
  });

  it("throws a not_found EcfError when checkStock targets an unknown provider", async () => {
    const reg = new InMemoryProviderRegistry();
    const engine = new SpotpickOfferEngine(reg);
    const offers = await new FakeProvider({ name: "ghost" }).listOffers(req);
    await expect(engine.checkStock(offers[0]!)).rejects.toThrow(/no provider registered/);
  });

  it("enriches ranked offers with startup observations", async () => {
    const reg = new InMemoryProviderRegistry();
    reg.register(new FakeProvider({ name: "fake" }));
    const recorder = new ObservationRecorder();
    recorder.recordStartup("fake", "fake-east", "fake.c1.large", 30);
    recorder.recordStartup("fake", "fake-east", "fake.c1.large", 50);
    const engine = new SpotpickOfferEngine(reg, { observations: recorder });
    const estimates = await engine.rank(req);
    const east = estimates.find(
      (e) => e.offer.region === "fake-east" && e.offer.instance_type === "fake.c1.large",
    );
    expect(east?.offer.startup_observation?.samples).toBe(2);
    expect(east?.offer.startup_observation?.p50_seconds).toBeGreaterThan(0);
  });
});
