/**
 * createMarketPoller: polls every provider×region via listOffers, keeps the
 * latest snapshot + counters; interval clamped; overlapping runs skipped.
 */
import { describe, expect, it, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildSystem } from "../src/compose.ts";
import type { System } from "../src/compose.ts";
import { createMarketPoller, MAX_HISTORY_POINTS } from "../src/market-poller.ts";
import { CliConfigSchema } from "../src/config.ts";

let dir: string;
let system: System;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "ecf-mkt-"));
  const config = CliConfigSchema.parse({
    deployment: "dev",
    homeRegion: "fake-east",
    agentSecret: "test-secret",
    dbPath: path.join(dir, "ecf.sqlite"),
    storage: { scheme: "fs", root: path.join(dir, "storage") },
    providers: { fake: true },
    listen: { host: "127.0.0.1", port: 0 },
  });
  system = buildSystem(config, { dev: true, env: {} });
});
afterEach(async () => {
  await system.dispose();
  rmSync(dir, { recursive: true, force: true });
});

describe("createMarketPoller", () => {
  it("pollNow snapshots every provider region with cheapest-first offers", async () => {
    const poller = createMarketPoller(system, () => undefined);
    expect(poller.status().runs).toBe(0);
    await poller.pollNow();
    const st = poller.status();
    expect(st.runs).toBe(1);
    expect(st.lastRunAt).toBeTruthy();
    expect(st.regions.length).toBeGreaterThan(0);
    const first = st.regions[0]!;
    expect(first.provider).toBe("fake");
    expect(first.offers).toBeGreaterThan(0);
    expect(first.top.length).toBeGreaterThan(0);
    expect(first.top.length).toBeLessThanOrEqual(3);
    // cheapest first
    for (let i = 1; i < first.top.length; i++) {
      expect(first.top[i]!.price_per_hour).toBeGreaterThanOrEqual(first.top[i - 1]!.price_per_hour);
    }
    poller.stop();
  });

  it("start clamps the interval to [30s, 24h] and runs immediately", async () => {
    const poller = createMarketPoller(system, () => undefined);
    poller.start(1); // too small → clamped to 30s
    expect(poller.status().running).toBe(true);
    expect(poller.status().intervalMs).toBe(30_000);
    // the first run fires immediately (await a tick)
    await new Promise((r) => setTimeout(r, 50));
    expect(poller.status().runs).toBe(1);
    poller.stop();
    expect(poller.status().running).toBe(false);
  });

  it("records one history point per poll with per-region min spot price", async () => {
    const poller = createMarketPoller(system, () => undefined);
    await poller.pollNow();
    await poller.pollNow();
    const st = poller.status();
    expect(st.history).toBeDefined();
    const history = st.history!;
    expect(history).toHaveLength(2);
    for (const point of history) {
      expect(typeof point.at).toBe("string");
      expect(point.regions.length).toBe(st.regions.length);
      for (const hr of point.regions) {
        expect(hr.provider).toBe("fake");
        expect(typeof hr.region).toBe("string");
        if (hr.min_spot !== null) expect(hr.min_spot).toBeGreaterThanOrEqual(0);
      }
    }
    // the latest point must match the live snapshot's cheapest spot offer per region
    for (const hr of history[history.length - 1]!.regions) {
      const snap = st.regions.find((r) => r.provider === hr.provider && r.region === hr.region);
      const spots = (snap?.top ?? []).filter((o) => o.billing === "spot").map((o) => o.price_per_hour);
      expect(hr.min_spot).toBe(spots.length > 0 ? Math.min(...spots) : null);
    }
    poller.stop();
  });

  it("history is a ring buffer capped at MAX_HISTORY_POINTS, dropping the oldest", async () => {
    const poller = createMarketPoller(system, () => undefined);
    for (let i = 0; i < MAX_HISTORY_POINTS + 5; i++) {
      await poller.pollNow();
    }
    const st = poller.status();
    expect(st.runs).toBe(MAX_HISTORY_POINTS + 5);
    expect(st.history).toBeDefined();
    expect(st.history).toHaveLength(MAX_HISTORY_POINTS);
    poller.stop();
  });
});
