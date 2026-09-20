import { describe, expect, it, vi } from "vitest";
import { EcfLabel, managedLabels } from "@ecf/contracts";
import type { ManagedResource } from "@ecf/contracts";
import { FakeProvider } from "../src/fake.ts";
import { Sweeper } from "../src/sweeper.ts";
import type { LeaseRecord } from "../src/sweeper.ts";
import { iso, makeLease, makeSpec, stubProvider } from "./helpers.ts";

const NOW = Date.parse("2026-06-01T00:00:00Z");
const clock = () => NOW;
const GRACE = 300; // seconds

async function seed(
  provider: FakeProvider,
  opts: { leaseId: string; deployment: string; expiresAtLabel?: string; region?: string },
): Promise<string> {
  const region = opts.region ?? "fake-east";
  const lease = makeLease({ lease_id: opts.leaseId, provider: provider.name, region });
  const spec = makeSpec({
    region,
    ttl_minutes: 10_000, // keep the simulated instance alive during the sweep
    labels: managedLabels({ deployment: opts.deployment, leaseId: opts.leaseId, expiresAt: opts.expiresAtLabel }),
  });
  const res = await provider.acquire(lease, spec);
  return res.resource_id!;
}

describe("Sweeper (§17.5)", () => {
  it("(a) DB down → report-only, deletes nothing", async () => {
    const provider = new FakeProvider({ name: "fake", clock });
    const rid = await seed(provider, {
      leaseId: "orphan-1",
      deployment: "dep-A",
      expiresAtLabel: iso(NOW - (GRACE + 60) * 1000),
    });
    const sweeper = new Sweeper({
      providers: [provider],
      deployment: "dep-A",
      graceSeconds: GRACE,
      clock,
      leaseLookup: () => { throw new Error("db unavailable"); },
    });
    const report = await sweeper.sweep();
    expect(report.deleted).toHaveLength(0);
    expect(report.reportedOnly.some((i) => i.resource_id === rid)).toBe(true);
    expect(provider.liveInstanceCount()).toBe(1); // untouched
  });

  it("(a) DB down suppresses even deletes that were otherwise planned", async () => {
    const provider = new FakeProvider({ name: "fake", clock });
    // One orphan with a lease id (lookup throws => DB down) ...
    await seed(provider, { leaseId: "L-db", deployment: "dep-A", expiresAtLabel: iso(NOW - 999_000) });
    // ... and one pure orphan with no lease id (would be deletable on its own).
    const noLeaseRid = await seedNoLease(provider, "dep-A", iso(NOW - 999_000));
    const sweeper = new Sweeper({
      providers: [provider],
      deployment: "dep-A",
      graceSeconds: GRACE,
      clock,
      leaseLookup: () => { throw new Error("db down"); },
    });
    const report = await sweeper.sweep();
    // Global safety: nothing deleted while the DB is unreachable.
    expect(report.deleted).toHaveLength(0);
    expect(provider.describe(noLeaseRid)).toBeDefined();
  });

  it("(b) orphan with expired label beyond grace → deleted via provider.release", async () => {
    const provider = new FakeProvider({ name: "fake", clock });
    const rid = await seed(provider, {
      leaseId: "gone-1",
      deployment: "dep-A",
      expiresAtLabel: iso(NOW - (GRACE + 60) * 1000),
    });
    const releaseSpy = vi.spyOn(provider, "release");
    const sweeper = new Sweeper({
      providers: [provider],
      deployment: "dep-A",
      graceSeconds: GRACE,
      clock,
      leaseLookup: () => undefined, // lease missing
    });
    const report = await sweeper.sweep();
    expect(report.deleted).toHaveLength(1);
    expect(report.deleted[0]?.resource_id).toBe(rid);
    expect(provider.liveInstanceCount()).toBe(0);
    // release called with a synthetic lease pointing at the right resource.
    expect(releaseSpy).toHaveBeenCalledTimes(1);
    const arg = releaseSpy.mock.calls[0]?.[0];
    expect(arg?.resource_id).toBe(rid);
    expect(arg?.provider).toBe("fake");
  });

  it("(c) orphan within grace → kept", async () => {
    const provider = new FakeProvider({ name: "fake", clock });
    const rid = await seed(provider, {
      leaseId: "recent-1",
      deployment: "dep-A",
      expiresAtLabel: iso(NOW - 60 * 1000), // 60s ago, grace is 300s
    });
    const sweeper = new Sweeper({
      providers: [provider],
      deployment: "dep-A",
      graceSeconds: GRACE,
      clock,
      leaseLookup: () => undefined,
    });
    const report = await sweeper.sweep();
    expect(report.deleted).toHaveLength(0);
    expect(report.kept.some((i) => i.resource_id === rid)).toBe(true);
    expect(provider.liveInstanceCount()).toBe(1);
  });

  it("(b) live lease (not expired) → kept even if the label is stale", async () => {
    const provider = new FakeProvider({ name: "fake", clock });
    const rid = await seed(provider, {
      leaseId: "live-1",
      deployment: "dep-A",
      expiresAtLabel: iso(NOW - 999_000), // stale label
    });
    const live: LeaseRecord = { state: "Active", expires_at: iso(NOW + 60_000) };
    const sweeper = new Sweeper({
      providers: [provider],
      deployment: "dep-A",
      graceSeconds: GRACE,
      clock,
      leaseLookup: (id) => (id === "live-1" ? live : undefined),
    });
    const report = await sweeper.sweep();
    expect(report.deleted).toHaveLength(0);
    expect(report.kept.some((i) => i.resource_id === rid)).toBe(true);
    expect(provider.liveInstanceCount()).toBe(1);
  });

  it("orphan without a parseable expiry label → report-only (refuse to delete)", async () => {
    const provider = new FakeProvider({ name: "fake", clock });
    const rid = await seedNoLease(provider, "dep-A", undefined);
    const sweeper = new Sweeper({
      providers: [provider],
      deployment: "dep-A",
      graceSeconds: GRACE,
      clock,
      leaseLookup: () => undefined,
    });
    const report = await sweeper.sweep();
    expect(report.deleted).toHaveLength(0);
    expect(report.reportedOnly.some((i) => i.resource_id === rid)).toBe(true);
    expect(provider.liveInstanceCount()).toBe(1);
  });

  it("(d) resources of another deployment are never touched", async () => {
    const provider = new FakeProvider({ name: "fake", clock });
    const rid = await seed(provider, {
      leaseId: "other-1",
      deployment: "dep-B",
      expiresAtLabel: iso(NOW - 999_000),
    });
    const releaseSpy = vi.spyOn(provider, "release");
    const sweeper = new Sweeper({
      providers: [provider],
      deployment: "dep-A", // different deployment
      graceSeconds: GRACE,
      clock,
      leaseLookup: () => undefined,
    });
    const report = await sweeper.sweep();
    expect(report.deleted).toHaveLength(0);
    expect(releaseSpy).not.toHaveBeenCalled();
    expect(provider.describe(rid)).toBeDefined();
  });

  it("(d) double-checks isManagedBy even if listManaged returns a foreign resource", async () => {
    const foreign: ManagedResource = {
      resource_id: "foreign-1",
      provider: "liar",
      region: "fake-east",
      labels: managedLabels({ deployment: "dep-B", leaseId: "x", expiresAt: iso(NOW - 999_000) }),
      state: "running",
    };
    const releaseSpy = vi.fn(async () => ({ status: "released" as const }));
    const liar = stubProvider("liar", {
      listManaged: async () => [foreign],
      release: releaseSpy,
    });
    const sweeper = new Sweeper({
      providers: [liar],
      deployment: "dep-A",
      graceSeconds: GRACE,
      clock,
      leaseLookup: () => undefined,
    });
    const report = await sweeper.sweep();
    expect(report.deleted).toHaveLength(0);
    expect(report.reportedOnly.some((i) => i.resource_id === "foreign-1")).toBe(true);
    expect(releaseSpy).not.toHaveBeenCalled();
  });

  it("skips providers without GC support and records listManaged failures", async () => {
    const noGc = stubProvider("plain"); // no listManaged → supportsGc false
    const throwy = stubProvider("throwy", {
      listManaged: async () => { throw new Error("api down"); },
    });
    const sweeper = new Sweeper({
      providers: [noGc, throwy],
      deployment: "dep-A",
      graceSeconds: GRACE,
      clock,
      leaseLookup: () => undefined,
    });
    const report = await sweeper.sweep();
    expect(report.deleted).toHaveLength(0);
    expect(report.errors).toHaveLength(1);
    expect(report.errors[0]?.provider).toBe("throwy");
    expect(report.errors[0]?.message).toContain("listManaged failed");
  });
});

/** Seed an instance whose labels carry deployment (+ optional expiry) but NO lease id. */
async function seedNoLease(provider: FakeProvider, deployment: string, expiresAtLabel?: string): Promise<string> {
  const lease = makeLease({ lease_id: `nolease-${Math.random().toString(36).slice(2)}`, provider: provider.name });
  const labels: Record<string, string> = {
    [EcfLabel.managed]: "true",
    [EcfLabel.deployment]: deployment,
  };
  if (expiresAtLabel) labels[EcfLabel.expiresAt] = expiresAtLabel;
  const spec = makeSpec({ region: "fake-east", ttl_minutes: 10_000, labels });
  const res = await provider.acquire(lease, spec);
  return res.resource_id!;
}
