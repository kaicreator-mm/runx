import { describe, expect, it } from "vitest";
import { EcfError } from "@ecf/contracts";
import { ObservationRecorder, percentile } from "../src/observations.ts";

describe("percentile (nearest-rank)", () => {
  it("computes p50/p95 over a sorted sample", () => {
    const s = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
    expect(percentile(s, 50)).toBe(5);
    expect(percentile(s, 95)).toBe(10);
    expect(percentile(s, 0)).toBe(1);
    expect(percentile(s, 100)).toBe(10);
  });

  it("handles small samples", () => {
    expect(percentile([10, 20, 30], 50)).toBe(20);
    expect(percentile([10, 20, 30], 95)).toBe(30);
    expect(percentile([7], 50)).toBe(7);
    expect(percentile([7], 95)).toBe(7);
  });

  it("throws on an empty sample", () => {
    expect(() => percentile([], 50)).toThrow(EcfError);
  });
});

describe("ObservationRecorder", () => {
  it("summarises startup samples as p50/p95", () => {
    const rec = new ObservationRecorder();
    for (const s of [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]) {
      rec.recordStartup("fake", "fake-east", "fake.c1.large", s);
    }
    const obs = rec.startup("fake", "fake-east", "fake.c1.large")!;
    expect(obs.p50_seconds).toBe(5);
    expect(obs.p95_seconds).toBe(10);
    expect(obs.samples).toBe(10);
  });

  it("returns undefined when there are no startup samples", () => {
    const rec = new ObservationRecorder();
    expect(rec.startup("fake", "fake-east", "nope")).toBeUndefined();
  });

  it("rejects invalid startup seconds", () => {
    const rec = new ObservationRecorder();
    expect(() => rec.recordStartup("fake", "r", "t", -1)).toThrow(EcfError);
    expect(() => rec.recordStartup("fake", "r", "t", Number.NaN)).toThrow(EcfError);
  });

  it("respects the startup window cap", () => {
    const rec = new ObservationRecorder({ startupWindow: 4 });
    for (const s of [100, 1, 2, 3, 4]) rec.recordStartup("p", "r", "t", s);
    // Oldest (100) evicted; retained [1,2,3,4].
    expect(rec.startup("p", "r", "t")!.samples).toBe(4);
    expect(rec.startup("p", "r", "t")!.p95_seconds).toBe(4);
  });

  it("computes sold_out_rate and last in_stock over the window", () => {
    let now = Date.parse("2026-01-01T00:00:00Z");
    const rec = new ObservationRecorder({ clock: () => now });
    rec.recordStock("fake", "fake-east", "fake.c1.large", true);
    now += 1000;
    rec.recordStock("fake", "fake-east", "fake.c1.large", false);
    now += 1000;
    rec.recordStock("fake", "fake-east", "fake.c1.large", false);
    now += 1000;
    rec.recordStock("fake", "fake-east", "fake.c1.large", true);
    const avail = rec.availability("fake", "fake-east", "fake.c1.large")!;
    expect(avail.in_stock).toBe(true); // last check
    expect(avail.sold_out_rate).toBeCloseTo(0.5, 5); // 2 of 4 sold out
    expect(avail.checked_at).toBeTruthy();
  });

  it("returns undefined when there are no stock checks", () => {
    const rec = new ObservationRecorder();
    expect(rec.availability("fake", "fake-east", "nope")).toBeUndefined();
  });
});
