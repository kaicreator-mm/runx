/**
 * Scheduler tests — §8.3 rule order, §19 evidence completeness, AC2 overflow
 * semantics, AC5 pinned node image, §8.4 spot restrictions.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { CellProfileSchema, buildWorkerLaunchPlan, hashJobSpec, parseBytes, verifyAgentToken } from "@ecf/contracts";
import type { LaunchSpec } from "@ecf/contracts";
import type { PlacementOutcome } from "../src/scheduler.ts";
import { Scheduler } from "../src/scheduler.ts";
import { defineConfig, NodeImageRegistry } from "../src/config.ts";
import { buildLaunchSpec } from "../src/launch.ts";
import { HOME_REGION, TEST_DEPLOYMENT, TEST_DIGEST, TEST_SECRET, makeHarness, makeNode, makeNodeImage, makeOffer, makeSpec } from "./fakes.ts";
import type { Harness } from "./fakes.ts";

const NODE_IMAGE = makeNodeImage({ revision_id: "ni-2026.09", hot_layers: [TEST_DIGEST] });

function makeCellSchedulerHarness(): Harness {
  const image = `registry.internal/agent@sha256:${"a".repeat(64)}`;
  const profile = CellProfileSchema.parse({
    cellId: "cell-scheduler-plan",
    provider: "aliyun",
    topology: {
      region: "cn-home",
      zone: "cn-home-a",
      vpcId: "vpc-plan",
      vSwitchId: "vsw-plan",
      securityGroupId: "sg-plan",
      egressClass: "registries",
      publicIp: false,
    },
    workers: { imageRef: image },
    runtime: {
      grpcEndpoint: "cp.cell.internal:8787",
      agentImageRef: image,
      agentSecretRef: { kind: "env", ref: "ECF_AGENT_SECRET" },
    },
  });
  return makeHarness(
    { nodeImages: [NODE_IMAGE] },
    { workerLaunchPlanFactory: (leaseId: string) => buildWorkerLaunchPlan({ profile, leaseId }) },
  );
}

/** Narrowing helper: which stage placed the job (null when not placed). */
function via(o: PlacementOutcome | undefined): string | null {
  return o && o.status === "placed" ? o.via : null;
}

describe("NodeImageRegistry.register (admin image baking)", () => {
  it("a runtime-registered revision takes effect immediately when activated", () => {
    const reg = new NodeImageRegistry([makeNodeImage({ revision_id: "ni-old" })], "ni-old");
    expect(reg.refFor("aliyun", "cn-home")?.provider_image_id).toBe("m-test-image");

    reg.register(
      makeNodeImage({
        revision_id: "ni-baked",
        created_at: "2026-09-21T00:00:00Z",
        build_source: "instance:i-123",
        images: [{ provider: "aliyun", region: "cn-home", image_id: "m-baked" }],
      }),
      true,
    );
    expect(reg.activeRevisionId()).toBe("ni-baked");
    expect(reg.refFor("aliyun", "cn-home")?.provider_image_id).toBe("m-baked");
    expect(reg.list()[0]?.revision_id).toBe("ni-baked"); // newest first
  });
});

describe("Scheduler", () => {
  let h: Harness;

  beforeEach(() => {
    h = makeHarness({ nodeImages: [NODE_IMAGE] });
  });

  it("places on the fixed pool when capacity exists; evidence selected=fixed_pool with empty rejections", async () => {
    h.pool.registerNode(makeNode({ node_id: "node-1", node_image_revision: "ni-2026.09" }));
    const job = h.jobs.submit(makeSpec({ network: { max_external_bytes: "200MiB" } })).job;

    const outcomes = await h.scheduler.tick();
    expect(outcomes).toHaveLength(1);
    expect(via(outcomes[0])).toBe("fixed_pool_capacity");

    const placed = h.jobs.get(job.job_id);
    expect(placed.state).toBe("Acquiring");
    expect(placed.placement_id).not.toBeNull();
    expect(placed.lease_id).toBeNull(); // pool jobs carry no elastic lease

    // capacity ledger charged
    expect(h.pool.require("node-1").cpu_allocated).toBe(2);
    expect(h.pool.require("node-1").memory_gib_allocated).toBe(4);

    // assignment queued for gateway pickup, keyed by node id
    const assignments = h.store.listAssignments("node-1");
    expect(assignments).toHaveLength(1);
    expect(assignments[0]?.job_id).toBe(job.job_id);
    expect(assignments[0]?.delivered).toBe(false);

    // §19 evidence: every field
    const ev = h.evidence.requireLatestForJob(job.job_id);
    const d = ev.decision;
    expect(d.job_id).toBe(job.job_id);
    expect(d.job_attempt).toBe(1);
    expect(d.spec_hash).toBe(hashJobSpec(placed.spec));
    expect(d.candidates_considered).toBeGreaterThanOrEqual(1);
    expect(d.rejections).toEqual([]);
    expect(d.selected?.kind).toBe("fixed_pool");
    expect(d.selected?.kind === "fixed_pool" && d.selected.node_id).toBe("node-1");
    expect(d.fallback_chain).toEqual(["fixed_pool_capacity"]);
    expect(d.fixed_pool_state).toEqual({
      online_nodes: 1, total_cpu: 8, free_cpu: 8, total_memory_gib: 16, free_memory_gib: 16, at: h.clock.now,
    });
    expect(d.catalog_fetched_at).toBe(h.clock.now);
    expect(d.storage_locality).toEqual({
      storage_region: HOME_REGION, compute_region: HOME_REGION, same_region: true, internal_endpoints_available: true,
    });
    expect(d.network).toEqual({
      egress_class: "registries",
      max_external_bytes: parseBytes("200MiB"),
      max_external_cost: null,
      estimated_external_bytes: parseBytes("200MiB"),
    });
    expect(d.estimated_cost).not.toBeNull();
    expect(d.estimated_cost!.compute).toBeGreaterThan(0); // §20: congestion-priced, not zero
    expect(d.estimated_cost!.network).toBeCloseTo((parseBytes("200MiB") / 1024 ** 3) * 0.8, 10); // 200MiB × 0.8/GiB
    expect(d.estimated_cost!.total).toBeGreaterThan(0);
    expect(d.node_image_revision).toBe("ni-2026.09");
    expect(d.runtime).toEqual({ digest: TEST_DIGEST, image: "registry.internal/example/node", cache_hit_expected: true });
    expect(ev.outcome_state).toBe("Acquiring");
  });

  it("pool full → elastic spot with fallback chain and a pool-stage rejection (AC2 'why not fixed pool')", async () => {
    // Pool exists but is fully allocated
    h.pool.registerNode(makeNode({ node_id: "node-1", cpu_total: 2, memory_gib_total: 4 }));
    h.pool.allocate("node-1", 2, 4);
    h.offerEngine.offers.push(makeOffer({ offer_id: "off-spot-1", billing: "spot", price_per_hour: 0.5 }));
    h.cp.config.network.vpcId = "vpc-1";
    h.cp.config.network.subnetByZone = { "cn-home-a": "vsw-1" };
    h.cp.config.network.securityGroupByRegion = { "cn-home": "sg-1" };
    h.cp.config.network.egressGateway = "https://egress.internal";

    const job = h.jobs.submit(makeSpec()).job;
    const outcomes = await h.scheduler.tick();
    expect(via(outcomes[0])).toBe("elastic_spot");

    const placed = h.jobs.get(job.job_id);
    expect(placed.state).toBe("Acquiring");
    expect(placed.lease_id).not.toBeNull();
    const lease = h.leases.get(placed.lease_id!);
    expect(lease.state).toBe("Bound");
    expect(lease.provider).toBe("aliyun");
    expect(lease.billing).toBe("spot");
    expect(lease.deployment).toBe(TEST_DEPLOYMENT);

    const ev = h.evidence.requireLatestForJob(job.job_id);
    expect(ev.decision.selected?.kind).toBe("elastic");
    expect(ev.decision.fallback_chain).toEqual(["fixed_pool_capacity", "elastic_spot"]);
    // AC2 semantics: evidence answers "why not the fixed pool"
    const whyNot = h.evidence.whyNotFixedPool(job.job_id);
    expect(whyNot.length).toBeGreaterThan(0);
    expect(whyNot[0]?.reason).toMatch(/fully allocated/);
    expect(ev.decision.rejections.some((r) => r.stage === "fixed_pool_capacity")).toBe(true);
    expect(ev.acquire_result?.status).toBe("acquired");
    expect(ev.lease_id).toBe(lease.lease_id);
    expect(ev.decision.estimated_cost!.compute).toBeGreaterThan(0);
    expect(ev.decision.storage_locality?.same_region).toBe(true);

    // LaunchSpec: private worker (§10.1), pinned node image (AC5), TTL ≥ 30min (§17.4),
    // managed labels (§17.2), bootstrap token (§16)
    const spec = h.engine.callsOf("acquire")[0]?.spec as LaunchSpec;
    expect(spec).toBeDefined();
    expect(spec.network.public_ip).toBe(false);
    expect(spec.network.vpc_id).toBe("vpc-1");
    expect(spec.network.subnet_id).toBe("vsw-1");
    expect(spec.network.security_group_id).toBe("sg-1");
    expect(spec.network.egress_class).toBe("registries");
    expect(spec.network.egress_gateway).toBe("https://egress.internal");
    expect(spec.node_image).toEqual({ revision_id: "ni-2026.09", provider_image_id: "m-test-image" });
    expect(spec.ttl_minutes).toBe(45); // 1800s/60 + 15min pad, ≥ 30min Aliyun lead
    expect(spec.system_disk_gib).toBeGreaterThanOrEqual(5);
    expect(spec.labels["ecf:managed"]).toBe("true");
    expect(spec.labels["ecf:deployment"]).toBe(TEST_DEPLOYMENT);
    expect(spec.labels["ecf:lease"]).toBe(lease.lease_id);
    expect(spec.labels["ecf:tenant"]).toBe("default");
    expect(spec.labels["ecf:purpose"]).toBe("job");
    expect(spec.labels["ecf:expires_at"]).toBeTruthy();
    const userData = JSON.parse(spec.user_data ?? "{}") as { lease_id: string; epoch: number; agent_token: string };
    expect(userData.lease_id).toBe(lease.lease_id);
    const tokenPayload = verifyAgentToken(userData.agent_token, TEST_SECRET);
    expect(tokenPayload?.lease_id).toBe(lease.lease_id);
    expect(tokenPayload?.epoch).toBe(1);
  });

  it("spot acquire failure → on-demand fallback ONLY when policy allows; otherwise requeued with rejections", async () => {
    h.offerEngine.offers.push(
      makeOffer({ offer_id: "off-spot-1", billing: "spot", price_per_hour: 0.3 }),
      makeOffer({ offer_id: "off-od-1", billing: "on_demand", price_per_hour: 1.2 }),
    );
    h.engine.onAcquire.push((_lease, spec) =>
      spec.billing === "spot" ? { status: "failed" as const, message: "spot stock vanished" } : undefined,
    );

    // allowOnDemandFallback defaults to false → requeue, never on-demand
    const job = h.jobs.submit(makeSpec()).job;
    await h.scheduler.tick();
    const requeued = h.jobs.get(job.job_id);
    expect(requeued.state).toBe("Queued");
    expect(requeued.attempt).toBe(1);
    expect(requeued.not_before).not.toBeNull();
    expect(h.engine.callsOf("acquire")).toHaveLength(1); // only the spot attempt happened

    const ev = h.evidence.requireLatestForJob(job.job_id);
    expect(ev.decision.selected).toBeNull();
    expect(ev.outcome_state).toBe("Queued");
    expect(ev.decision.rejections.some((r) => r.stage === "elastic_spot" && r.reason.includes("spot stock vanished"))).toBe(true);
    expect(ev.decision.rejections.some((r) => r.stage === "elastic_on_demand" && r.reason.includes("disabled by policy"))).toBe(true);
    expect(ev.decision.fallback_chain).toEqual(["fixed_pool_capacity", "elastic_spot"]);

    // backoff respected: an immediate tick does not retry
    await h.scheduler.tick();
    expect(h.engine.callsOf("acquire")).toHaveLength(1);
    h.clock.advance(16); // > requeueBackoffSeconds(15) × attempt(1)
    await h.scheduler.tick();
    expect(h.engine.callsOf("acquire")).toHaveLength(2);
    expect(h.evidence.placementHistory(job.job_id)).toHaveLength(2);

    // with the policy on, the same spec falls back to on-demand
    const h2 = makeHarness({ allowOnDemandFallback: true, nodeImages: [NODE_IMAGE] });
    h2.offerEngine.offers.push(
      makeOffer({ offer_id: "off-spot-1", billing: "spot", price_per_hour: 0.3 }),
      makeOffer({ offer_id: "off-od-1", billing: "on_demand", price_per_hour: 1.2 }),
    );
    h2.engine.onAcquire.push((_lease, spec) =>
      spec.billing === "spot" ? { status: "failed" as const, message: "spot stock vanished" } : undefined,
    );
    const job2 = h2.jobs.submit(makeSpec({ job: { idempotency_key: "k-od" } })).job;
    const outcomes = await h2.scheduler.tick();
    expect(via(outcomes[0])).toBe("elastic_on_demand");
    const ev2 = h2.evidence.requireLatestForJob(job2.job_id);
    expect(ev2.decision.selected?.kind).toBe("elastic");
    expect(ev2.decision.selected?.kind === "elastic" && ev2.decision.selected.offer_id).toBe("off-od-1");
    expect(ev2.decision.fallback_chain).toEqual(["fixed_pool_capacity", "elastic_spot", "elastic_on_demand"]);
    expect(h2.jobs.get(job2.job_id).state).toBe("Acquiring");
  });

  it("non-interruptible specs never get spot (§8.4); on-demand still allowed by policy", async () => {
    h.offerEngine.offers.push(makeOffer({ offer_id: "off-spot-1", billing: "spot" }));
    const job = h.jobs.submit(makeSpec({ compute: { cpu: 2, memory_gib: 4, max_seconds: 1800, interruptible: false } })).job;
    await h.scheduler.tick();
    expect(h.jobs.get(job.job_id).state).toBe("Queued"); // requeued, spot never touched
    expect(h.engine.callsOf("acquire")).toHaveLength(0);
    const ev = h.evidence.requireLatestForJob(job.job_id);
    expect(ev.decision.rejections.some((r) => r.stage === "elastic_spot" && r.reason.includes("interruptible=false"))).toBe(true);

    const h2 = makeHarness({ allowOnDemandFallback: true });
    h2.offerEngine.offers.push(
      makeOffer({ offer_id: "off-spot-1", billing: "spot" }),
      makeOffer({ offer_id: "off-od-1", billing: "on_demand" }),
    );
    const job2 = h2.jobs.submit(makeSpec({ job: { idempotency_key: "ni-2" }, compute: { cpu: 2, memory_gib: 4, max_seconds: 1800, interruptible: false } })).job;
    const outcomes = await h2.scheduler.tick();
    expect(via(outcomes[0])).toBe("elastic_on_demand");
    // spot offer was rejected for non-interruptibility, not silently ignored
    const ev2 = h2.evidence.requireLatestForJob(job2.job_id);
    expect(ev2.decision.rejections.some((r) => r.candidate === "off-spot-1")).toBe(true);
  });

  it("external side_effects jobs are spot-ineligible even when interruptible (§8.4)", async () => {
    h.offerEngine.offers.push(makeOffer({ billing: "spot" }));
    const job = h.jobs.submit(makeSpec({ execution: { command: ["publish"], timeout_seconds: 60, side_effects: "external" } })).job;
    await h.scheduler.tick();
    expect(h.jobs.get(job.job_id).state).toBe("Queued");
    expect(h.engine.callsOf("acquire")).toHaveLength(0);
    const ev = h.evidence.requireLatestForJob(job.job_id);
    expect(ev.decision.rejections.some((r) => r.stage === "elastic_spot" && r.reason.includes("side_effects=external"))).toBe(true);
  });

  it("out-of-stock candidates are rejected (P6) and the next ranked candidate wins", async () => {
    h.offerEngine.offers.push(
      makeOffer({ offer_id: "off-cheap", billing: "spot", price_per_hour: 0.3 }),
      makeOffer({ offer_id: "off-pricey", billing: "spot", price_per_hour: 0.9 }),
    );
    h.offerEngine.stock.set("off-cheap", false);
    const job = h.jobs.submit(makeSpec()).job;
    const outcomes = await h.scheduler.tick();
    expect(via(outcomes[0])).toBe("elastic_spot");
    const ev = h.evidence.requireLatestForJob(job.job_id);
    expect(ev.decision.selected?.kind === "elastic" && ev.decision.selected.offer_id).toBe("off-pricey");
    expect(ev.decision.rejections.some((r) => r.candidate === "off-cheap" && r.reason.includes("out of stock"))).toBe(true);
    expect(h.jobs.get(job.job_id).state).toBe("Acquiring");
  });

  it("region filter: home region only when spec.regions is empty; spec regions honored otherwise (§8.3 stage 3)", async () => {
    h.offerEngine.offers.push(makeOffer({ offer_id: "off-far", region: "cn-far", zone: "cn-far-a" }));
    const job = h.jobs.submit(makeSpec()).job;
    await h.scheduler.tick();
    expect(h.jobs.get(job.job_id).state).toBe("Queued");
    const ev = h.evidence.requireLatestForJob(job.job_id);
    expect(ev.decision.rejections.some((r) => r.stage === "home_region_filter" && r.candidate === "off-far")).toBe(true);

    const job2 = h.jobs.submit(makeSpec({ job: { idempotency_key: "k-far" }, compute: { cpu: 2, memory_gib: 4, max_seconds: 600, regions: ["cn-far"] } })).job;
    h.clock.advance(1);
    const outcomes = await h.scheduler.tick();
    expect(outcomes.some((o) => o.status === "placed")).toBe(true);
    expect(h.jobs.get(job2.job_id).state).toBe("Acquiring");
    const ev2 = h.evidence.requireLatestForJob(job2.job_id);
    expect(ev2.decision.storage_locality?.same_region).toBe(false); // compute cn-far vs storage cn-home
  });

  it("provider pin (compute.provider): elastic offers from other clouds rejected with a pin reason; unpinned accepts any", async () => {
    h.offerEngine.offers.push(makeOffer({ offer_id: "off-aliyun", provider: "aliyun", instance_type: "ecs.g7.large" }));
    h.offerEngine.offers.push(makeOffer({ offer_id: "off-tx", provider: "tencent", instance_type: "SA4.MEDIUM4" }));
    const job = h.jobs.submit(
      makeSpec({ job: { idempotency_key: "pin-tx" }, compute: { cpu: 2, memory_gib: 4, max_seconds: 600, provider: "tencent" } }),
    ).job;
    h.clock.advance(1);
    const outcomes = await h.scheduler.tick();
    expect(outcomes.some((o) => o.status === "placed")).toBe(true);
    expect(h.jobs.get(job.job_id).state).toBe("Acquiring");
    const ev = h.evidence.requireLatestForJob(job.job_id);
    expect((ev.decision.selected as { offer?: { provider?: string } }).offer?.provider).toBe("tencent");
    expect(ev.decision.rejections.some((r) => r.candidate === "off-aliyun" && /pinned tencent/.test(r.reason ?? ""))).toBe(true);

    // No pin (default ""): either cloud is eligible.
    const job2 = h.jobs.submit(makeSpec({ job: { idempotency_key: "pin-any" } })).job;
    h.clock.advance(1);
    const out2 = await h.scheduler.tick();
    expect(out2.some((o) => o.status === "placed")).toBe(true);
    expect(h.jobs.get(job2.job_id).state).toBe("Acquiring");
  });

  it("FIFO by created_at; second job requeues when the pool cannot host both", async () => {
    h.pool.registerNode(makeNode({ node_id: "node-1", cpu_total: 2, memory_gib_total: 4 }));
    const a = h.jobs.submit(makeSpec({ job: { idempotency_key: "a" } })).job;
    h.clock.advance(1);
    const b = h.jobs.submit(makeSpec({ job: { idempotency_key: "b" } })).job;
    await h.scheduler.tick();
    expect(h.jobs.get(a.job_id).state).toBe("Acquiring");
    expect(h.jobs.get(b.job_id).state).toBe("Queued");
    const evB = h.evidence.requireLatestForJob(b.job_id);
    expect(evB.decision.rejections.some((r) => r.stage === "fixed_pool_capacity")).toBe(true);
  });

  it("least-utilized pool node wins (§8.3 stage 4)", async () => {
    h.pool.registerNode(makeNode({ node_id: "busy", cpu_total: 8, memory_gib_total: 16 }));
    h.pool.registerNode(makeNode({ node_id: "idle", cpu_total: 8, memory_gib_total: 16 }));
    h.pool.allocate("busy", 6, 12);
    const job = h.jobs.submit(makeSpec()).job;
    await h.scheduler.tick();
    const ev = h.evidence.requireLatestForJob(job.job_id);
    expect(ev.decision.selected?.kind === "fixed_pool" && ev.decision.selected.node_id).toBe("idle");
    expect(h.jobs.get(job.job_id).state).toBe("Acquiring");
  });

  it("requeues and re-places an interrupted retry as attempt 2 with a fresh lease", async () => {
    // elastic placement, then a spot interruption observed while the job runs
    h.offerEngine.offers.push(makeOffer({ offer_id: "off-spot-1", billing: "spot" }));
    const job = h.jobs.submit(makeSpec()).job;
    await h.scheduler.tick();
    const firstLease = h.jobs.get(job.job_id).lease_id!;
    h.leases.markActive(firstLease, "agent-1");
    h.jobs.transition(job.job_id, "Preparing");
    h.jobs.transition(job.job_id, "Running");
    h.engine.observeResults.push({ status: "interrupted", observed_at: h.clock.now, message: "spot reclaim" });
    await h.leases.observeAll();
    expect(h.jobs.get(job.job_id).state).toBe("Queued");
    expect(h.jobs.get(job.job_id).attempt).toBe(2);
    expect(h.leases.get(firstLease).state).toBe("Interrupted");

    // next tick places attempt 2 on a fresh lease (write-ahead key differs per attempt)
    h.clock.advance(60);
    await h.scheduler.tick();
    const after = h.jobs.get(job.job_id);
    expect(after.state).toBe("Acquiring");
    expect(after.attempt).toBe(2);
    expect(after.lease_id).not.toBe(firstLease);
    const history = h.evidence.placementHistory(job.job_id);
    expect(history).toHaveLength(2);
    expect(history[1]?.job_attempt).toBe(2);
  });

  it("engine offer collection failure degrades to a recorded rejection, not a crash", async () => {
    h.offerEngine.collectOffers = async () => {
      throw new Error("catalog unavailable");
    };
    const job = h.jobs.submit(makeSpec()).job;
    const outcomes = await h.scheduler.tick();
    expect(outcomes[0]?.status).toBe("requeued");
    const ev = h.evidence.requireLatestForJob(job.job_id);
    expect(ev.decision.rejections.some((r) => r.reason.includes("catalog unavailable"))).toBe(true);
    expect(h.jobs.get(job.job_id).state).toBe("Queued");
  });

  // F-C01: a transient retry_later is indeterminate — the scheduler must stop
  // the candidate loop instead of minting more leases for the same attempt.
  it("retry_later stops placement: exactly one lease for the attempt, no second candidate acquired", async () => {
    h.offerEngine.offers.push(
      makeOffer({ offer_id: "off-a", price_per_hour: 0.2 }),
      makeOffer({ offer_id: "off-b", price_per_hour: 0.8 }),
    );
    h.engine.onAcquire.push(() => ({ status: "retry_later" as const, message: "throttled" }));

    const job = h.jobs.submit(makeSpec()).job;
    const outcomes = await h.scheduler.tick();
    expect(outcomes[0]?.status).toBe("recovering");
    expect(h.jobs.get(job.job_id).state).toBe("Acquiring");

    const jobLeases = h.store.listLeases({ purpose: "job" });
    expect(jobLeases).toHaveLength(1); // pre-fix: a second candidate lease was minted
    expect(jobLeases[0]!.state).toBe("Acquiring");
    expect(h.engine.callsOf("acquire")).toHaveLength(1); // pre-fix: two acquire attempts
    expect(h.jobs.get(job.job_id).lease_id).toBe(jobLeases[0]!.lease_id);
  });

  // F-C01: recovery resumes the SAME durable lease/token through admission —
  // including after a process restart (a fresh Scheduler over the same store).
  it("Acquiring job recovery resumes the same lease and token; no second effect (restart-safe)", async () => {
    h.offerEngine.offers.push(makeOffer({ offer_id: "off-a" }));
    h.engine.onAcquire.push(() => ({ status: "retry_later" as const, message: "throttled" }));
    const job = h.jobs.submit(makeSpec()).job;
    await h.scheduler.tick();
    const stuckLeaseId = h.jobs.get(job.job_id).lease_id!;
    expect(h.store.getLease(stuckLeaseId)?.state).toBe("Acquiring");
    const firstToken = h.leases.acquireToken(stuckLeaseId);
    const firstCall = h.engine.callsOf("acquire")[0]!;

    // simulate a restart: a brand-new Scheduler instance over the SAME store
    const restarted = new Scheduler({
      store: h.store,
      jobs: h.jobs,
      leases: h.leases,
      pool: h.pool,
      evidence: h.evidence,
      offerEngine: h.offerEngine,
      config: h.config,
      nodeImages: new NodeImageRegistry([NODE_IMAGE], "ni-2026.09"),
      clock: h.clock.fn,
      agentTokenSigner: (leaseId, epoch) => `sig:${leaseId}:${epoch}`,
    });

    h.engine.onAcquire.length = 0; // next attempt succeeds (fake default)
    await restarted.tick();

    const calls = h.engine.callsOf("acquire");
    expect(calls).toHaveLength(2);
    expect(calls[1]!.leaseId).toBe(firstCall.leaseId); // SAME durable lease
    expect(h.leases.acquireToken(stuckLeaseId)).toBe(firstToken); // same token
    expect(h.store.listLeases({ purpose: "job" })).toHaveLength(1); // never a second lease
    expect(h.store.getLease(stuckLeaseId)?.state).toBe("Bound");
    expect(h.jobs.get(job.job_id).state).toBe("Acquiring"); // waits for the agent as usual
  });

  // F-C01 upgrade path: a job requeued while its attempt lease is still live
  // must re-converge on that SAME lease, never mint a second one.
  it("same-attempt re-placement reuses the live lease with the same idempotency key", async () => {
    h.offerEngine.offers.push(makeOffer({ offer_id: "off-a" }));
    h.engine.onAcquire.push(() => ({ status: "retry_later" as const, message: "throttled" }));
    const job = h.jobs.submit(makeSpec()).job;
    await h.scheduler.tick();
    const orphanedLeaseId = h.jobs.get(job.job_id).lease_id!;
    // pre-fix residue: the job was requeued while its lease stayed Acquiring
    h.jobs.requeueNoCapacity(job.job_id, "legacy residue", 0);
    expect(h.jobs.get(job.job_id).state).toBe("Queued");

    h.engine.onAcquire.length = 0;
    await h.scheduler.tick();
    expect(h.store.listLeases({ purpose: "job" })).toHaveLength(1);
    expect(h.jobs.get(job.job_id).lease_id).toBe(orphanedLeaseId);
    expect(h.store.getLease(orphanedLeaseId)?.state).toBe("Bound");
  });

  // Recovery of a definitively failed lease: §8.4 policy decides the new attempt.
  it("recovery requeues a job whose Acquiring lease definitively failed (auto-retry) and interrupts external jobs", async () => {
    h.offerEngine.offers.push(makeOffer({ offer_id: "off-a" }));
    h.engine.onAcquire.push(() => ({ status: "retry_later" as const, message: "throttled" }));
    const job = h.jobs.submit(makeSpec()).job;
    await h.scheduler.tick();
    const leaseId = h.jobs.get(job.job_id).lease_id!;
    h.store.updateLease(leaseId, { state: "Failed", last_error: "definitive provider refusal" }, h.clock.fn());

    const outcomes = await h.scheduler.tick();
    expect(outcomes.some((o) => o.status === "requeued")).toBe(true);
    const requeued = h.jobs.get(job.job_id);
    expect(requeued.state).toBe("Queued");
    expect(requeued.attempt).toBe(2);
    expect(requeued.lease_id).toBeNull();

    const ext = h.jobs.submit(
      makeSpec({ job: { idempotency_key: "ext-1" }, execution: { command: ["publish"], timeout_seconds: 60, side_effects: "external" } }),
    );
    h.jobs.transition(ext.job.job_id, "Placing");
    h.jobs.transition(ext.job.job_id, "Acquiring", { lease_id: h.leases.createWriteAhead({ provider: "aliyun", idempotency_key: "ext-lease" }).lease_id });
    const extLeaseId = h.jobs.get(ext.job.job_id).lease_id!;
    h.store.updateLease(extLeaseId, { state: "Failed", last_error: "definitive" }, h.clock.fn());
    await h.scheduler.tick();
    expect(h.jobs.get(ext.job.job_id).state).toBe("Interrupted");
  });
});


describe("C02-A immutable lease-plan launch material", () => {
  it("builds the provider LaunchSpec from the lease-bound snapshot, not mutable Cell config", () => {
    const image = `registry.internal/agent@sha256:${"a".repeat(64)}`;
    const profile = CellProfileSchema.parse({
      cellId: "cell-scheduler-plan",
      provider: "aliyun",
      topology: {
        region: "cn-home",
        zone: "cn-home-a",
        vpcId: "vpc-plan",
        vSwitchId: "vsw-plan",
        securityGroupId: "sg-plan",
        egressClass: "registries",
        publicIp: false,
      },
      workers: { imageRef: image },
      runtime: {
        grpcEndpoint: "cp.cell.internal:8787",
        agentImageRef: image,
        agentSecretRef: { kind: "env", ref: "ECF_AGENT_SECRET" },
      },
      proxies: [{
        id: "proxy-main",
        purpose: "http",
        listenHost: "10.12.1.7",
        listenPort: 3128,
        workerProxyUrl: "http://10.12.1.7:3128/",
        allowedCidrs: ["10.12.0.0/16"],
        readiness: { path: "/health", intervalSeconds: 3 },
      }],
    });
    const plan = buildWorkerLaunchPlan({ profile, leaseId: "lease-scheduler-plan" });
    const config = defineConfig({
      deployment: "scheduler-cell-plan-test",
      homeRegion: "cn-home",
      agentSecret: "scheduler-cell-plan-secret",
    });
    const spec = buildLaunchSpec({
      config,
      nodeImages: new NodeImageRegistry([NODE_IMAGE], "ni-2026.09"),
      clock: () => "2026-11-04T00:00:00Z",
    }, {
      leaseId: "lease-scheduler-plan",
      epoch: 1,
      offer: makeOffer(),
      req: makeSpec().compute,
      egressClass: "registries",
      tenant: "tenant-a",
      purpose: "job",
      workerLaunchPlan: plan,
    });
    const userData = JSON.parse(spec.user_data ?? "{}") as {
      cell_proxy: { listeners: Array<{ id: string; host: string; port: number }> };
      worker_env: Record<string, string>;
    };
    expect(spec.network).toMatchObject({
      public_ip: false,
      vpc_id: "vpc-plan",
      subnet_id: "vsw-plan",
      security_group_id: "sg-plan",
    });
    expect(spec.labels["ecf:cell"]).toBe("cell-scheduler-plan");
    expect(spec.labels["ecf:cell_revision"]).toBe(plan.configRevision);
    expect(userData.cell_proxy.listeners[0]).toMatchObject({ id: "proxy-main", host: "10.12.1.7", port: 3128 });
    expect(userData.worker_env).toEqual({ HTTP_PROXY: "http://10.12.1.7:3128/" });
  });

  it("records a Cell offer mismatch as a rejection and continues to the next candidate", async () => {
    const harness = makeCellSchedulerHarness();
    try {
      harness.offerEngine.offers.push(
        makeOffer({ offer_id: "off-wrong-zone", zone: "cn-home-b", price_per_hour: 0.1 }),
        makeOffer({ offer_id: "off-right-zone", zone: "cn-home-a", price_per_hour: 0.2 }),
      );
      const job = harness.jobs.submit(makeSpec()).job;

      const outcomes = await harness.scheduler.tick();

      expect(via(outcomes[0])).toBe("elastic_spot");
      expect(harness.jobs.get(job.job_id).state).toBe("Acquiring");
      const leases = harness.store.listLeases({ purpose: "job" });
      expect(leases).toHaveLength(1);
      expect(leases[0]?.offer?.offer_id).toBe("off-right-zone");
      expect(harness.engine.callsOf("acquire")).toHaveLength(1);
      const evidence = harness.evidence.requireLatestForJob(job.job_id);
      expect(evidence.decision.rejections.some((rejection) =>
        rejection.candidate === "off-wrong-zone" && rejection.reason.includes("zone conflicts"))).toBe(true);
    } finally {
      await harness.cp.close();
    }
  });

  it("settles a Requested lease and requeues when fresh launch validation fails before acquire", async () => {
    const harness = makeCellSchedulerHarness();
    try {
      harness.offerEngine.offers.push(makeOffer());
      const job = harness.jobs.submit(makeSpec({ network: { egress_class: "none" } })).job;

      const outcomes = await harness.scheduler.tick();

      expect(outcomes[0]?.status).toBe("requeued");
      expect(harness.jobs.get(job.job_id).state).toBe("Queued");
      const leases = harness.store.listLeases({ purpose: "job" });
      expect(leases).toHaveLength(1);
      expect(leases[0]?.state).toBe("Failed");
      expect(leases[0]?.last_error).toContain("launch material validation failed before provider acquire");
      expect(harness.engine.callsOf("acquire")).toHaveLength(0);
    } finally {
      await harness.cp.close();
    }
  });

  it("contains Requested recovery validation errors per job and settles the failed lease next tick", async () => {
    const harness = makeCellSchedulerHarness();
    try {
      const bad = harness.jobs.submit(makeSpec({
        job: { idempotency_key: "bad-requested" }, network: { egress_class: "none" },
      })).job;
      const badLease = harness.leases.createWriteAhead({
        provider: "aliyun", offer: makeOffer({ offer_id: "bad-requested-offer" }), idempotency_key: "bad-requested-lease",
      });
      harness.jobs.transition(bad.job_id, "Placing");
      harness.jobs.transition(bad.job_id, "Acquiring", { lease_id: badLease.lease_id });

      const good = harness.jobs.submit(makeSpec({ job: { idempotency_key: "good-requested" } })).job;
      const goodLease = harness.leases.createWriteAhead({
        provider: "aliyun", offer: makeOffer({ offer_id: "good-requested-offer" }), idempotency_key: "good-requested-lease",
      });
      harness.jobs.transition(good.job_id, "Placing");
      harness.jobs.transition(good.job_id, "Acquiring", { lease_id: goodLease.lease_id });

      await harness.scheduler.tick();
      expect(harness.store.getLease(badLease.lease_id)?.state).toBe("Failed");
      expect(harness.store.getLease(goodLease.lease_id)?.state).toBe("Bound");
      expect(harness.engine.callsOf("acquire")).toHaveLength(1);

      await harness.scheduler.tick();
      expect(harness.jobs.get(bad.job_id).state).toBe("Queued");
      expect(harness.jobs.get(bad.job_id).attempt).toBe(2);
      expect(harness.store.getLease(goodLease.lease_id)?.state).toBe("Bound");
      expect(harness.engine.callsOf("acquire")).toHaveLength(1);
    } finally {
      await harness.cp.close();
    }
  });

  it("keeps an indeterminate Acquiring lease recoverable without blocking later jobs or ticks", async () => {
    const harness = makeCellSchedulerHarness();
    try {
      const bad = harness.jobs.submit(makeSpec({
        job: { idempotency_key: "bad-acquiring" }, network: { egress_class: "none" },
      })).job;
      const badLease = harness.leases.createWriteAhead({
        provider: "aliyun", offer: makeOffer({ offer_id: "bad-acquiring-offer" }), idempotency_key: "bad-acquiring-lease",
      });
      harness.store.updateLease(badLease.lease_id, { state: "Acquiring" }, harness.clock.fn());
      harness.jobs.transition(bad.job_id, "Placing");
      harness.jobs.transition(bad.job_id, "Acquiring", { lease_id: badLease.lease_id });

      const good = harness.jobs.submit(makeSpec({ job: { idempotency_key: "good-acquiring" } })).job;
      const goodLease = harness.leases.createWriteAhead({
        provider: "aliyun", offer: makeOffer({ offer_id: "good-acquiring-offer" }), idempotency_key: "good-acquiring-lease",
      });
      harness.jobs.transition(good.job_id, "Placing");
      harness.jobs.transition(good.job_id, "Acquiring", { lease_id: goodLease.lease_id });

      await harness.scheduler.tick();
      await harness.scheduler.tick();

      expect(harness.store.getLease(badLease.lease_id)?.state).toBe("Acquiring");
      expect(harness.store.getLease(badLease.lease_id)?.last_error).toContain("provider effect remains indeterminate");
      expect(harness.jobs.get(bad.job_id).state).toBe("Acquiring");
      expect(harness.store.getLease(goodLease.lease_id)?.state).toBe("Bound");
      expect(harness.engine.callsOf("acquire")).toHaveLength(1);
      expect(harness.engine.callsOf("acquire")[0]?.leaseId).toBe(goodLease.lease_id);
    } finally {
      await harness.cp.close();
    }
  });
});
