/**
 * Shared test fixtures for @ecf/spotpick. Not a test file (no *.test.ts).
 */
import {
  ComputeLeaseSchema,
  LaunchSpecSchema,
  ProviderFactsSchema,
  managedLabels,
  nowIso,
} from "@ecf/contracts";
import type { ComputeLease, GcSupport, LaunchSpec, Provider } from "@ecf/contracts";

export function makeLease(overrides: Partial<ComputeLease> = {}): ComputeLease {
  const now = nowIso();
  return ComputeLeaseSchema.parse({
    lease_id: "lease-1",
    epoch: 1,
    provider: "fake",
    resource_class: "elastic",
    region: "fake-east",
    expires_at: "2999-01-01T00:00:00Z",
    idempotency_key: "idem-1",
    created_at: now,
    updated_at: now,
    ...overrides,
  });
}

export function makeSpec(overrides: Partial<LaunchSpec> = {}): LaunchSpec {
  return LaunchSpecSchema.parse({
    region: "fake-east",
    instance_type: "fake.c1.large",
    billing: "spot",
    ttl_minutes: 60,
    labels: managedLabels({ deployment: "dep-1", leaseId: "lease-1" }),
    ...overrides,
  });
}

/** ISO-8601 UTC (second precision) from epoch ms, matching contracts nowIso. */
export function iso(ms: number): string {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
}

/**
 * A fully-formed Provider stub with sensible no-op defaults; override only the
 * methods a test cares about. Accepts GcSupport overrides too so a stub can
 * act as a GC-capable provider.
 */
export function stubProvider(name: string, overrides: Partial<Provider & GcSupport> = {}): Provider {
  const base: Provider = {
    name,
    account: `${name}-acct`,
    defaultRegions: () => [],
    providerFacts: () => ProviderFactsSchema.parse({ provider: name }),
    listOffers: async () => [],
    checkStock: async () => true,
    acquire: async () => ({ status: "failed", message: "stub" }),
    observe: async () => ({ status: "unknown", observed_at: nowIso() }),
    renew: async () => ({ status: "failed" }),
    release: async () => ({ status: "failed" }),
  };
  return { ...base, ...overrides } as Provider;
}
