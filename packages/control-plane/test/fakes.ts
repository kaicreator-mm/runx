/**
 * In-package fakes for control-plane tests (conventions #7: no real cloud or
 * network calls; SDKs are injected). FakeOfferEngine / FakeLeaseEngine /
 * FakeProvider implement the @ecf/contracts interfaces; TestClock makes every
 * loop deterministic. Nothing here imports @ecf/spotpick.
 */
import {
  ComputeOfferSchema,
  FixedPoolNodeSchema,
  JobSpecSchema,
  NodeImageRevisionSchema,
  ProviderFactsSchema,
  isManagedBy,
  offerSatisfies,
  rankOffers,
} from "@ecf/contracts";
import type {
  AcquireResult,
  ComputeLease,
  ComputeOffer,
  ComputeRequirement,
  CostEstimate,
  CostSettings,
  FixedPoolNode,
  JobSpec,
  LaunchSpec,
  LeaseEngine,
  ManagedResource,
  NodeImageRevision,
  ObserveResult,
  OfferEngine,
  Provider,
  ReleaseResult,
  RenewResult,
  Timestamp,
} from "@ecf/contracts";
import { addSeconds } from "../src/config.ts";
import { createControlPlane } from "../src/server.ts";
import type { ControlPlane } from "../src/server.ts";

// ---------------------------------------------------------------------------
// Deterministic clock
// ---------------------------------------------------------------------------

export class TestClock {
  now: Timestamp;

  constructor(start: Timestamp = "2026-09-20T00:00:00Z") {
    this.now = start;
  }

  fn = (): Timestamp => this.now;

  advance(seconds: number): Timestamp {
    this.now = addSeconds(this.now, seconds);
    return this.now;
  }

  set(ts: Timestamp): void {
    this.now = ts;
  }
}

// ---------------------------------------------------------------------------
// Factories
// ---------------------------------------------------------------------------

const DIGEST = `sha256:${"a".repeat(64)}`;

export function makeSpec(overrides: {
  job?: Partial<JobSpec["job"]>;
  compute?: Partial<JobSpec["compute"]>;
  runtime?: Partial<JobSpec["runtime"]>;
  storage?: Partial<JobSpec["storage"]>;
  network?: Partial<JobSpec["network"]>;
  execution?: Partial<JobSpec["execution"]>;
} = {}): JobSpec {
  return JobSpecSchema.parse({
    job: { idempotency_key: "key-1", tenant: "default", source: "generic", ...overrides.job },
    compute: { cpu: 2, memory_gib: 4, max_seconds: 1800, ...overrides.compute },
    runtime: { image: "registry.internal/example/node", digest: DIGEST, ...overrides.runtime },
    storage: { ...overrides.storage },
    network: { ...overrides.network },
    execution: { command: ["pnpm", "test"], timeout_seconds: 900, ...overrides.execution },
  });
}

export function makeOffer(overrides: Partial<ComputeOffer> = {}): ComputeOffer {
  return ComputeOfferSchema.parse({
    offer_id: "off-spot-1",
    provider: "aliyun",
    account: "acc-test",
    region: "cn-home",
    zone: "cn-home-a",
    resource_class: "elastic",
    instance_type: "ecs.g7.large",
    vcpu: 4,
    memory_gib: 8,
    arch: "x86_64",
    billing: "spot",
    price_per_hour: 0.5,
    currency: "CNY",
    isolation: "vm",
    protection_seconds: 0,
    notice_seconds: 0,
    interruption_rate: 0.05,
    fetched_at: "2026-09-20T00:00:00Z",
    ...overrides,
  });
}

export function makeNode(overrides: Partial<FixedPoolNode> = {}): FixedPoolNode {
  return FixedPoolNodeSchema.parse({
    node_id: "node-1",
    name: "pool-node-1",
    cpu_total: 8,
    memory_gib_total: 16,
    disk_gib_total: 100,
    region: "cn-home",
    status: "online",
    capabilities: [],
    ...overrides,
  });
}

export function makeNodeImage(overrides: Partial<NodeImageRevision> = {}): NodeImageRevision {
  return NodeImageRevisionSchema.parse({
    revision_id: "ni-2026.09",
    created_at: "2026-09-01T00:00:00Z",
    build_source: "debian-minimal",
    kernel: "6.10",
    container_runtime: "containerd-1.9",
    node_agent_version: "0.1.0",
    images: [{ provider: "aliyun", region: "cn-home", image_id: "m-test-image" }],
    hot_layers: [],
    ...overrides,
  });
}

// ---------------------------------------------------------------------------
// FakeLeaseEngine — scripted provider lifecycle with a full call log
// ---------------------------------------------------------------------------

export interface EngineCall {
  op: "acquire" | "observe" | "renew" | "release";
  leaseId: string;
  leaseState: string;
  spec?: LaunchSpec;
  expiresAt?: string;
}

export class FakeLeaseEngine implements LeaseEngine {
  calls: EngineCall[] = [];
  acquireResults: AcquireResult[] = [];
  observeResults: ObserveResult[] = [];
  renewResults: RenewResult[] = [];
  releaseResults: ReleaseResult[] = [];
  /** Observers invoked during acquire (e.g. to spy the write-ahead store state). */
  onAcquire: ((lease: ComputeLease, spec: LaunchSpec) => AcquireResult | void)[] = [];
  private acquireCount = 0;
  private readonly clock: TestClock;

  constructor(clock?: TestClock) {
    this.clock = clock ?? new TestClock();
  }

  async acquire(lease: ComputeLease, spec: LaunchSpec): Promise<AcquireResult> {
    this.calls.push({ op: "acquire", leaseId: lease.lease_id, leaseState: lease.state, spec });
    for (const hook of this.onAcquire) {
      const r = hook(lease, spec);
      if (r) return r;
    }
    const scripted = this.acquireResults.shift();
    if (scripted) return scripted;
    this.acquireCount += 1;
    return { status: "acquired", resource_id: `i-test-${this.acquireCount}`, private_ip: "10.0.0.5" };
  }

  async observe(lease: ComputeLease): Promise<ObserveResult> {
    this.calls.push({ op: "observe", leaseId: lease.lease_id, leaseState: lease.state });
    return (
      this.observeResults.shift() ?? { status: "running", observed_at: this.clock.now }
    );
  }

  async renew(lease: ComputeLease, expiresAt: string): Promise<RenewResult> {
    this.calls.push({ op: "renew", leaseId: lease.lease_id, leaseState: lease.state, expiresAt });
    return this.renewResults.shift() ?? { status: "renewed", expires_at: expiresAt };
  }

  async release(lease: ComputeLease): Promise<ReleaseResult> {
    this.calls.push({ op: "release", leaseId: lease.lease_id, leaseState: lease.state });
    return this.releaseResults.shift() ?? { status: "released" };
  }

  callsOf(op: EngineCall["op"]): EngineCall[] {
    return this.calls.filter((c) => c.op === op);
  }
}

// ---------------------------------------------------------------------------
// FakeOfferEngine — catalog-cached offers + scripted stock
// ---------------------------------------------------------------------------

export class FakeOfferEngine implements OfferEngine {
  offers: ComputeOffer[] = [];
  /** offer_id → stock; missing entries default to in-stock. */
  stock: Map<string, boolean> = new Map();
  collectCalls = 0;
  costSettings: CostSettings = { base_currency: "CNY", fx: { CNY: 1.0, USD: 7.1 }, extras_per_hour: 0 };

  async collectOffers(_req: ComputeRequirement): Promise<ComputeOffer[]> {
    this.collectCalls += 1;
    return [...this.offers];
  }

  async rank(req: ComputeRequirement): Promise<CostEstimate[]> {
    const offers = await this.collectOffers(req);
    return rankOffers(offers, req, this.costSettings, offerSatisfies);
  }

  async checkStock(offer: ComputeOffer): Promise<boolean> {
    return this.stock.get(offer.offer_id) ?? true;
  }
}

// ---------------------------------------------------------------------------
// FakeProvider — market data + lifecycle + GC support (§17.5)
// ---------------------------------------------------------------------------

export class FakeProvider implements Provider {
  readonly name = "aliyun";
  readonly account = "acc-test";
  managed: ManagedResource[] = [];
  releasedResourceIds: string[] = [];
  listManagedCalls = 0;
  private readonly engine: FakeLeaseEngine;
  private readonly offers: FakeOfferEngine;

  constructor(engine: FakeLeaseEngine, offers: FakeOfferEngine, name?: string) {
    this.engine = engine;
    this.offers = offers;
    if (name) {
      // readonly in the interface; tests may rebrand the fake provider.
      (this as { name: string }).name = name;
    }
  }

  defaultRegions(): readonly string[] {
    return ["cn-home"];
  }

  providerFacts(): ReturnType<Provider["providerFacts"]> {
    return ProviderFactsSchema.parse({ provider: this.name, regions: ["cn-home"] });
  }

  async listOffers(_req: ComputeRequirement): Promise<ComputeOffer[]> {
    return this.offers.collectOffers(_req);
  }

  async checkStock(offer: ComputeOffer): Promise<boolean> {
    return this.offers.checkStock(offer);
  }

  async acquire(lease: ComputeLease, spec: LaunchSpec): Promise<AcquireResult> {
    return this.engine.acquire(lease, spec);
  }

  async observe(lease: ComputeLease): Promise<ObserveResult> {
    return this.engine.observe(lease);
  }

  async renew(lease: ComputeLease, expiresAt: string): Promise<RenewResult> {
    return this.engine.renew(lease, expiresAt);
  }

  async release(lease: ComputeLease): Promise<ReleaseResult> {
    if (lease.resource_id) this.releasedResourceIds.push(lease.resource_id);
    return this.engine.release(lease);
  }

  async listManaged(deployment: string): Promise<ManagedResource[]> {
    this.listManagedCalls += 1;
    return this.managed.filter((m) => isManagedBy(m.labels, deployment));
  }
}

// ---------------------------------------------------------------------------
// Harness: a full control plane wired with fakes and a manual clock
// ---------------------------------------------------------------------------

export interface Harness {
  cp: ControlPlane;
  clock: TestClock;
  engine: FakeLeaseEngine;
  offerEngine: FakeOfferEngine;
  provider: FakeProvider;
  api: ControlPlane["api"];
  store: ControlPlane["store"];
  jobs: ControlPlane["jobs"];
  leases: ControlPlane["leases"];
  pool: ControlPlane["pool"];
  scheduler: ControlPlane["scheduler"];
  gateway: ControlPlane["gateway"];
  sweeper: ControlPlane["sweeper"];
  evidence: ControlPlane["evidence"];
  woodpecker: ControlPlane["woodpecker"];
  config: ControlPlane["config"];
}

export const TEST_SECRET = "test-agent-secret";
export const TEST_DEPLOYMENT = "test-deploy";
export const HOME_REGION = "cn-home";

export function makeHarness(
  configOverrides: Record<string, unknown> = {},
  depsOverrides: Partial<Parameters<typeof createControlPlane>[1]> = {},
): Harness {
  const clock = new TestClock();
  const engine = new FakeLeaseEngine(clock);
  const offerEngine = new FakeOfferEngine();
  const provider = new FakeProvider(engine, offerEngine);
  const cp = createControlPlane(
    {
      deployment: TEST_DEPLOYMENT,
      homeRegion: HOME_REGION,
      dbPath: ":memory:",
      agentSecret: TEST_SECRET,
      ...configOverrides,
    },
    { offerEngine, leaseEngine: engine, providers: [provider], clock: clock.fn, ...depsOverrides },
  );
  return {
    cp,
    clock,
    engine,
    offerEngine,
    provider,
    api: cp.api,
    store: cp.store,
    jobs: cp.jobs,
    leases: cp.leases,
    pool: cp.pool,
    scheduler: cp.scheduler,
    gateway: cp.gateway,
    sweeper: cp.sweeper,
    evidence: cp.evidence,
    woodpecker: cp.woodpecker,
    config: cp.config,
  };
}

/** Runtime digest used by makeSpec (for hot-layer cache-hit assertions). */
export const TEST_DIGEST = DIGEST;
