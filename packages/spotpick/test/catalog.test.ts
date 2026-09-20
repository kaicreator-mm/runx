import { describe, expect, it } from "vitest";
import { CatalogSnapshotSchema } from "@ecf/contracts";
import { FakeProvider, FAKE_CATALOG } from "../src/fake.ts";
import { buildCatalog, buildCatalogSnapshot } from "../src/catalog.ts";
import { stubProvider } from "./helpers.ts";

const NOW = Date.parse("2026-03-01T00:00:00Z");
const clock = () => NOW;

describe("buildCatalogSnapshot (§18)", () => {
  it("populates and dedupes snapshot fields", async () => {
    const snapshot = await buildCatalogSnapshot([new FakeProvider({ name: "fake", clock })], {
      deployment: "dep-1",
      clock,
    });
    expect(() => CatalogSnapshotSchema.parse(snapshot)).not.toThrow();
    expect(snapshot.providers).toEqual(["fake"]);
    expect(snapshot.deployment).toBe("dep-1");
    expect(snapshot.fetched_at).toBeTruthy();
    expect(snapshot.snapshot_id.length).toBeGreaterThan(0);

    // instance types deduped by (provider, instance_type): 5, not per region/billing.
    expect(snapshot.instance_types).toHaveLength(FAKE_CATALOG.length);
    const keys = new Set(snapshot.instance_types.map((t) => `${t.provider}|${t.instance_type}`));
    expect(keys.size).toBe(snapshot.instance_types.length);

    // one price fact per offer: 2 regions x 5 types x 2 billing = 20.
    expect(snapshot.prices).toHaveLength(2 * FAKE_CATALOG.length * 2);

    // advice only for spot, deduped by (provider, region, zone, instance_type): 2 x 5 = 10.
    expect(snapshot.advice).toHaveLength(2 * FAKE_CATALOG.length);
    for (const a of snapshot.advice) {
      expect(a.band.length).toBeGreaterThan(0);
    }
  });

  it("merges multiple providers", async () => {
    const snapshot = await buildCatalogSnapshot(
      [new FakeProvider({ name: "p1", clock }), new FakeProvider({ name: "p2", clock })],
      { clock },
    );
    expect(snapshot.providers.sort()).toEqual(["p1", "p2"]);
    expect(snapshot.instance_types).toHaveLength(2 * FAKE_CATALOG.length);
  });

  it("is deterministic for the same inputs and clock", async () => {
    const a = await buildCatalogSnapshot([new FakeProvider({ name: "fake", clock })], { clock });
    const b = await buildCatalogSnapshot([new FakeProvider({ name: "fake", clock })], { clock });
    expect(a.snapshot_id).toBe(b.snapshot_id);
  });

  it("degrades a failing provider to a warning and still builds", async () => {
    const result = await buildCatalog(
      [
        new FakeProvider({ name: "healthy", clock }),
        stubProvider("broken", { listOffers: async () => { throw new Error("api down"); } }),
      ],
      { clock },
    );
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]?.provider).toBe("broken");
    expect(result.snapshot.providers.sort()).toEqual(["broken", "healthy"]);
    // Only the healthy provider contributed instance types.
    expect(result.snapshot.instance_types.every((t) => t.provider === "healthy")).toBe(true);
    expect(result.facts.length).toBe(1); // only healthy facts collected
  });

  it("carries price currency from provider facts", async () => {
    const snapshot = await buildCatalogSnapshot([new FakeProvider({ name: "fake", clock })], { clock });
    expect(snapshot.prices.every((p) => p.currency === "CNY")).toBe(true);
  });
});
