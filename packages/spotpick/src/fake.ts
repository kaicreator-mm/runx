/**
 * FakeProvider — deterministic, dependency-free in-memory Provider (§8.2).
 *
 * Catalog shape ported from the validated Python predecessor
 * (spotpick-ref/src/spotpick/providers/fake.py): instance types x regions x
 * zones, each region carrying a spot discount + interruption rate, with
 * sold-out injection.
 *
 * Lifecycle simulates instances in a Map keyed by the deterministic acquire
 * token (§17.1). acquire is idempotent per (lease_id, epoch): the same token
 * returns the same simulated instance with status "already_exists"; a new
 * epoch yields a new token and therefore a new instance. TTL expiry is
 * simulated from spec.ttl_minutes (§17.4 deadman switch): observe/renew after
 * expiry report not_found. Interruption events are injectable via
 * markInterrupted(). renew extends the expiry.
 *
 * This provider also implements GcSupport (listManaged) so the Sweeper (§17.5)
 * and other packages' tests can exercise deployment-scoped GC against it.
 */
import {
  ComputeOfferSchema,
  EcfError,
  ProviderFactsSchema,
  isManagedBy,
  leaseAcquireToken,
  sha256Hex,
  stableStringify,
} from "@ecf/contracts";
import type {
  AcquireResult,
  Arch,
  Billing,
  ComputeLease,
  ComputeOffer,
  ComputeRequirement,
  GcSupport,
  LaunchSpec,
  ManagedResource,
  ObserveResult,
  Provider,
  ProviderFacts,
  ReleaseResult,
  RenewResult,
} from "@ecf/contracts";
import { isoFromClock, isoFromMillis, millisOf, systemClock, type Clock } from "./internal.ts";

interface CatalogEntry {
  readonly instance_type: string;
  readonly vcpu: number;
  readonly memory_gib: number;
  readonly arch: Arch;
  readonly on_demand: number;
  readonly capabilities: readonly string[];
}

interface RegionEntry {
  readonly zone: string;
  readonly spot_discount: number;
  readonly interruption_rate: number;
}

/** (instance_type, vcpu, memory_gib, arch, on-demand CNY/h, capabilities). */
export const FAKE_CATALOG: readonly CatalogEntry[] = [
  { instance_type: "fake.c1.large", vcpu: 2, memory_gib: 4, arch: "x86_64", on_demand: 0.4, capabilities: [] },
  { instance_type: "fake.c1.xlarge", vcpu: 4, memory_gib: 8, arch: "x86_64", on_demand: 0.8, capabilities: ["nvme"] },
  { instance_type: "fake.g1.xlarge", vcpu: 4, memory_gib: 16, arch: "x86_64", on_demand: 1.0, capabilities: [] },
  {
    instance_type: "fake.c1.2xlarge",
    vcpu: 8,
    memory_gib: 16,
    arch: "x86_64",
    on_demand: 1.6,
    capabilities: ["kvm", "nvme"],
  },
  { instance_type: "fake.a1.xlarge", vcpu: 4, memory_gib: 8, arch: "arm64", on_demand: 0.6, capabilities: [] },
];

/** region -> (zone, spot discount, interruption rate per hour). */
export const FAKE_REGIONS: Readonly<Record<string, RegionEntry>> = {
  "fake-east": { zone: "fake-east-a", spot_discount: 0.2, interruption_rate: 0.05 },
  "fake-west": { zone: "fake-west-b", spot_discount: 0.15, interruption_rate: 0.2 },
};

export interface FakeProviderOptions {
  name?: string;
  account?: string;
  clock?: Clock;
  /** (zone, instance_type) pairs reported as unavailable by checkStock. */
  soldOut?: Iterable<readonly [zone: string, instanceType: string]>;
}

type InstanceState = "running" | "interrupted";

interface FakeInstance {
  readonly resource_id: string;
  readonly token: string;
  readonly lease_id: string;
  readonly epoch: number;
  readonly region: string;
  readonly zone: string;
  readonly instance_type: string;
  readonly labels: Record<string, string>;
  readonly created_at: string;
  readonly private_ip: string;
  state: InstanceState;
  expires_at: string;
  interrupt_at?: string;
}

/** Read-only view of a simulated instance for assertions in tests. */
export interface FakeInstanceSnapshot {
  resource_id: string;
  lease_id: string;
  epoch: number;
  region: string;
  zone: string;
  instance_type: string;
  state: InstanceState;
  created_at: string;
  expires_at: string;
  private_ip: string;
  labels: Record<string, string>;
}

function soldOutKey(zone: string, instanceType: string): string {
  return `${zone}|${instanceType}`;
}

export class FakeProvider implements Provider, GcSupport {
  readonly name: string;
  readonly account: string;
  private readonly clock: Clock;
  private readonly instances = new Map<string, FakeInstance>();
  private readonly byResourceId = new Map<string, string>();
  private readonly soldOut = new Set<string>();

  constructor(options: FakeProviderOptions = {}) {
    this.name = options.name ?? "fake";
    this.account = options.account ?? "fake-account";
    this.clock = options.clock ?? systemClock;
    for (const [zone, instanceType] of options.soldOut ?? []) {
      this.soldOut.add(soldOutKey(zone, instanceType));
    }
  }

  // -------------------------------------------------------------------------
  // Market data (§8.2)
  // -------------------------------------------------------------------------

  defaultRegions(): readonly string[] {
    return Object.keys(FAKE_REGIONS);
  }

  providerFacts(): ProviderFacts {
    return ProviderFactsSchema.parse({
      provider: this.name,
      regions: [...this.defaultRegions()],
      supports: {
        spot: true,
        on_demand: true,
        dry_run: true,
        auto_release_time: true,
        private_ip_only: true,
        spot_interruption_notice: true,
      },
      billing_rules: { min_billable_seconds: 0, billing_increment_seconds: 1, currency: "CNY" },
      interruption: { protection_seconds_default: 3600, notice_seconds: 120 },
      ttl: { min_lead_seconds: 30, max_seconds: 6 * 3600 },
    });
  }

  async listOffers(req: ComputeRequirement): Promise<ComputeOffer[]> {
    const fetched_at = isoFromClock(this.clock);
    const regions = req.regions.length > 0 ? req.regions : this.defaultRegions();
    const offers: ComputeOffer[] = [];
    for (const region of regions) {
      const r = FAKE_REGIONS[region];
      if (!r) continue;
      for (const c of FAKE_CATALOG) {
        offers.push(this.makeOffer(region, r, c, "on_demand", c.on_demand, undefined, fetched_at));
        const spotPrice = Math.round(c.on_demand * r.spot_discount * 10_000) / 10_000;
        offers.push(this.makeOffer(region, r, c, "spot", spotPrice, r.interruption_rate, fetched_at));
      }
    }
    return offers;
  }

  async checkStock(offer: ComputeOffer): Promise<boolean> {
    return !this.soldOut.has(soldOutKey(offer.zone, offer.instance_type));
  }

  private makeOffer(
    region: string,
    r: RegionEntry,
    c: CatalogEntry,
    billing: Billing,
    price: number,
    interruptionRate: number | undefined,
    fetched_at: string,
  ): ComputeOffer {
    const facts = billing === "spot" ? { protection_seconds: 3600, notice_seconds: 120 } : { protection_seconds: 0, notice_seconds: 0 };
    const offer_id = `fake-${sha256Hex(
      stableStringify({ p: this.name, region, zone: r.zone, it: c.instance_type, billing }),
    ).slice(0, 24)}`;
    return ComputeOfferSchema.parse({
      offer_id,
      provider: this.name,
      account: this.account,
      region,
      zone: r.zone,
      resource_class: "elastic",
      instance_type: c.instance_type,
      vcpu: c.vcpu,
      memory_gib: c.memory_gib,
      disk_gib: 0,
      gpu: 0,
      arch: c.arch,
      billing,
      price_per_hour: price,
      currency: "CNY",
      on_demand_price_per_hour: c.on_demand,
      isolation: "vm",
      protection_seconds: facts.protection_seconds,
      notice_seconds: facts.notice_seconds,
      min_billable_seconds: 0,
      min_lifetime_seconds: 0,
      provider_ttl_min_lead: 30,
      capabilities: [...c.capabilities],
      interruption_rate: interruptionRate,
      interruption_band: billing === "spot" ? this.band(interruptionRate) : "",
      source: "fake-catalog",
      fetched_at,
    });
  }

  private band(rate: number | undefined): string {
    if (rate == null) return "";
    if (rate < 0.05) return "low";
    if (rate < 0.15) return "medium";
    return "high";
  }

  // -------------------------------------------------------------------------
  // Lifecycle (§17)
  // -------------------------------------------------------------------------

  async acquire(lease: ComputeLease, spec: LaunchSpec): Promise<AcquireResult> {
    const token = leaseAcquireToken(lease); // §17.1 deterministic per (lease_id, epoch)
    const existing = this.instances.get(token);
    if (existing) {
      // Idempotent replay: same lease_id+epoch → same simulated instance (AC8).
      return {
        status: "already_exists",
        resource_id: existing.resource_id,
        private_ip: existing.private_ip,
        expires_at: existing.expires_at,
        message: "idempotent acquire: existing instance for token",
      };
    }
    const now = this.clock();
    const regionInfo = FAKE_REGIONS[spec.region];
    const zone = spec.zone ?? regionInfo?.zone ?? `${spec.region}-z`;
    const digest = sha256Hex(token);
    const resource_id = `fake-i-${digest.slice(0, 12)}`;
    const private_ip = `10.0.${parseInt(digest.slice(0, 2), 16)}.${parseInt(digest.slice(2, 4), 16)}`;
    const expires_at = isoFromMillis(now + spec.ttl_minutes * 60_000);
    const inst: FakeInstance = {
      resource_id,
      token,
      lease_id: lease.lease_id,
      epoch: lease.epoch,
      region: spec.region,
      zone,
      instance_type: spec.instance_type,
      labels: { ...spec.labels },
      created_at: isoFromMillis(now),
      private_ip,
      state: "running",
      expires_at,
    };
    this.instances.set(token, inst);
    this.byResourceId.set(resource_id, token);
    return { status: "acquired", resource_id, private_ip, expires_at };
  }

  async observe(lease: ComputeLease): Promise<ObserveResult> {
    const observed_at = isoFromClock(this.clock);
    const inst = this.find(lease);
    if (!inst) return { status: "not_found", observed_at };
    if (this.expired(inst)) {
      this.deleteInstance(inst); // §17.4 provider-side deadman auto-release
      return { status: "not_found", observed_at, message: "ttl expired (auto-released)" };
    }
    if (inst.state === "interrupted") {
      return { status: "interrupted", observed_at, private_ip: inst.private_ip, interrupt_at: inst.interrupt_at };
    }
    return { status: "running", observed_at, private_ip: inst.private_ip };
  }

  async renew(lease: ComputeLease, expiresAt: string): Promise<RenewResult> {
    const inst = this.find(lease);
    if (!inst) return { status: "not_found" };
    if (this.expired(inst)) {
      this.deleteInstance(inst);
      return { status: "not_found", message: "ttl expired (auto-released)" };
    }
    inst.expires_at = expiresAt; // extend the deadman switch (§17.4)
    return { status: "renewed", expires_at: expiresAt };
  }

  async release(lease: ComputeLease): Promise<ReleaseResult> {
    const inst = this.find(lease);
    if (!inst) return { status: "not_found" }; // §17.6 idempotent: not_found is success
    this.deleteInstance(inst);
    return { status: "released" };
  }

  // -------------------------------------------------------------------------
  // GC support (§17.5)
  // -------------------------------------------------------------------------

  async listManaged(deployment: string, region?: string): Promise<ManagedResource[]> {
    const out: ManagedResource[] = [];
    for (const inst of this.instances.values()) {
      if (!isManagedBy(inst.labels, deployment)) continue;
      if (region !== undefined && inst.region !== region) continue;
      out.push({
        resource_id: inst.resource_id,
        provider: this.name,
        region: inst.region,
        labels: { ...inst.labels },
        state: inst.state,
        created_at: inst.created_at,
        expires_at_hint: inst.expires_at,
      });
    }
    return out;
  }

  // -------------------------------------------------------------------------
  // Test / injection helpers
  // -------------------------------------------------------------------------

  /** Inject a spot interruption event for a resource (§8.4 / observe). */
  markInterrupted(resourceId: string, interruptAt?: string): void {
    const inst = this.byResource(resourceId);
    if (!inst) throw new EcfError("not_found", `no live instance with resource_id ${resourceId}`);
    inst.state = "interrupted";
    inst.interrupt_at = interruptAt ?? isoFromClock(this.clock);
  }

  /** Mark (or clear) a (zone, instance_type) as sold out for checkStock. */
  setSoldOut(zone: string, instanceType: string, sold = true): void {
    const key = soldOutKey(zone, instanceType);
    if (sold) this.soldOut.add(key);
    else this.soldOut.delete(key);
  }

  /** Number of live (non-released) simulated instances. */
  liveInstanceCount(): number {
    return this.instances.size;
  }

  /** Read-only snapshot of a live instance, or undefined if absent/expired. */
  describe(resourceId: string): FakeInstanceSnapshot | undefined {
    const inst = this.byResource(resourceId);
    if (!inst) return undefined;
    return {
      resource_id: inst.resource_id,
      lease_id: inst.lease_id,
      epoch: inst.epoch,
      region: inst.region,
      zone: inst.zone,
      instance_type: inst.instance_type,
      state: inst.state,
      created_at: inst.created_at,
      expires_at: inst.expires_at,
      private_ip: inst.private_ip,
      labels: { ...inst.labels },
    };
  }

  // -------------------------------------------------------------------------
  // internals
  // -------------------------------------------------------------------------

  private byResource(resourceId: string): FakeInstance | undefined {
    const token = this.byResourceId.get(resourceId);
    if (token === undefined) return undefined;
    return this.instances.get(token);
  }

  /** Prefer resource_id (survives epoch changes), fall back to the token. */
  private find(lease: ComputeLease): FakeInstance | undefined {
    if (lease.resource_id) {
      const byId = this.byResource(lease.resource_id);
      if (byId) return byId;
    }
    return this.instances.get(leaseAcquireToken(lease));
  }

  private expired(inst: FakeInstance): boolean {
    return this.clock() >= millisOf(inst.expires_at);
  }

  private deleteInstance(inst: FakeInstance): void {
    this.instances.delete(inst.token);
    this.byResourceId.delete(inst.resource_id);
  }
}
