import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CellProfileSchema, buildWorkerLaunchPlan, LaunchSpecSchema } from "@ecf/contracts";
import type { AgentStatusEvent, AgentTokenPayload, HeartbeatRequest, CellNetworkProvider, Provider } from "@ecf/contracts";
import { AllocationManager } from "../src/allocation.ts";
import { defineConfig } from "../src/config.ts";
import { LeaseManager } from "../src/leases.ts";
import { PoolManager } from "../src/pool.ts";
import { SqliteStore } from "../src/store/sqlite.ts";
import { FakeLeaseEngine, FakeOfferEngine, TestClock, makeHarness, makeNode, makeOffer, makeSpec } from "./fakes.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fixture(path: string, clock: TestClock, engine: FakeLeaseEngine, offerEngine: FakeOfferEngine) {
  const config = defineConfig({
    deployment: "alloc-restart-test",
    homeRegion: "cn-home",
    dbPath: path,
    agentSecret: "alloc-restart-secret",
  });
  const store = new SqliteStore(path);
  const leases = new LeaseManager({
    store,
    engine,
    clock: clock.fn,
    config: {
      deployment: config.deployment,
      leaseTtlSeconds: config.leaseTtlSeconds,
      renewLeadSeconds: config.renewLeadSeconds,
      retryOnInterrupt: config.retryOnInterrupt,
    },
  });
  const pool = new PoolManager({
    store,
    clock: clock.fn,
    homeRegion: config.homeRegion,
    fixedPoolCostPolicy: config.fixedPoolCostPolicy,
    heartbeatIntervalSeconds: config.heartbeatIntervalSeconds,
    stalenessMultiplier: config.poolStalenessMultiplier,
  });
  const allocation = new AllocationManager({ store, leases, pool, offerEngine, config, clock: clock.fn });
  return { store, leases, pool, allocation };
}

function tempDb(): string {
  const dir = mkdtempSync(join(tmpdir(), "runx-alloc001-"));
  dirs.push(dir);
  return join(dir, "control-plane.sqlite");
}

function launchFor(offer = makeOffer()) {
  return LaunchSpecSchema.parse({
    region: offer.region,
    zone: offer.zone || undefined,
    instance_type: offer.instance_type,
    billing: offer.billing,
    ttl_minutes: 45,
    labels: { "ecf:managed": "true", "ecf:purpose": "environment" },
  });
}

function poolHeartbeat(nodeId: string, agentId: string, at: string): HeartbeatRequest {
  return {
    agent_id: agentId,
    lease_id: nodeId,
    epoch: 1,
    role: "pool",
    state: "idle",
    running_job_id: null,
    idle_since: null,
    node_image_revision: null,
    resources: null,
    observed_at: at,
    agent_version: "0.1.0",
  };
}

function jobStatus(jobId: string, nodeId: string, phase: AgentStatusEvent["phase"], at: string): AgentStatusEvent {
  return {
    job_id: jobId,
    job_attempt: 1,
    lease_id: nodeId,
    epoch: 1,
    phase,
    exit_code: phase === "Completed" ? 0 : null,
    message: null,
    runtime_cache_hit: null,
    at,
  };
}

const consumer = {
  consumer_kind: "environment",
  env_id: "env-restart",
  owner_id: "owner-restart",
  generation: 1,
} as const;

describe("ALLOC001 restart/recovery", () => {
  it("ALLOC001-F2/K4: restart keeps live Job + Environment pool usage exactly once and does not re-add released Job history", async () => {
    const path = tempDb();
    let h = makeHarness({ dbPath: path, allowOnDemandFallback: false });
    h.pool.registerNode(makeNode({ node_id: "node-restart", cpu_total: 8, memory_gib_total: 16 }));

    // Ordinary Job history: place one Job on the pool and finish it through the
    // unchanged gateway terminal path so its 2cpu/4GiB usage is released.
    const releasedJob = h.jobs.submit(makeSpec({
      job: { idempotency_key: "released-before-restart" },
      compute: { cpu: 2, memory_gib: 4 },
    })).job;
    expect((await h.scheduler.placeJob(releasedJob.job_id)).status).toBe("placed");
    const token: AgentTokenPayload = { agent_id: "agent-restart", lease_id: "node-restart", epoch: 1 };
    await h.gateway.heartbeat(poolHeartbeat("node-restart", "agent-restart", h.clock.now), token);
    await h.gateway.statusEvent(jobStatus(releasedJob.job_id, "node-restart", "Preparing", h.clock.now), token);
    await h.gateway.statusEvent(jobStatus(releasedJob.job_id, "node-restart", "Running", h.clock.now), token);
    await h.gateway.statusEvent(jobStatus(releasedJob.job_id, "node-restart", "Collecting", h.clock.now), token);
    await h.gateway.statusEvent(jobStatus(releasedJob.job_id, "node-restart", "Completed", h.clock.now), token);
    expect(h.jobs.get(releasedJob.job_id).state).toBe("Completed");
    expect(h.pool.get("node-restart")?.cpu_allocated).toBe(0);

    // Keep one ordinary Job allocation live across restart.
    const liveJob = h.jobs.submit(makeSpec({
      job: { idempotency_key: "live-across-restart" },
      compute: { cpu: 2, memory_gib: 4 },
    })).job;
    expect((await h.scheduler.placeJob(liveJob.job_id)).status).toBe("placed");
    expect(h.jobs.get(liveJob.job_id).state).toBe("Acquiring");
    expect(h.pool.get("node-restart")?.cpu_allocated).toBe(2);

    // Add one live Environment reservation through the ALLOC001 authority.
    const allocation = new AllocationManager({
      store: h.store,
      leases: h.leases,
      pool: h.pool,
      offerEngine: h.offerEngine,
      config: h.config,
      clock: h.clock.fn,
    });
    const requirement = makeSpec({ compute: { cpu: 2, memory_gib: 4 } }).compute;
    const env = await allocation.acquireEnvironment({ consumer, requirement, effectKey: "fixed-restart" });
    if (env.status !== "allocated") throw new Error("expected fixed allocation");
    expect(env.allocation.resource_kind).toBe("fixed_pool");
    expect(h.pool.get("node-restart")?.cpu_allocated).toBe(4);
    expect(h.pool.get("node-restart")?.memory_gib_allocated).toBe(8);
    const allocationId = env.allocation.allocation_id;
    await h.cp.close();

    // Reopen the same durable control plane: 2cpu released Job history must not
    // be re-added; only 2cpu live Job + 2cpu live Environment remain charged.
    h = makeHarness({ dbPath: path, allowOnDemandFallback: false });
    expect(h.jobs.get(releasedJob.job_id).state).toBe("Completed");
    expect(h.jobs.get(liveJob.job_id).state).toBe("Acquiring");
    expect(h.pool.get("node-restart")?.cpu_allocated).toBe(4);
    expect(h.pool.get("node-restart")?.memory_gib_allocated).toBe(8);
    expect(h.store.listLiveAllocations("environment")).toHaveLength(1);
    expect(h.store.findLiveAllocation("environment", consumer.env_id, consumer.generation)?.allocation_id).toBe(allocationId);
    await h.cp.close();
  });

  it("ALLOC001-F1/K2: Acquiring lease is resumed with the same allocation/lease identity after restart", async () => {
    const path = tempDb();
    const clock = new TestClock();
    const engine = new FakeLeaseEngine(clock);
    const offerEngine = new FakeOfferEngine();
    const offer = makeOffer({ vcpu: 4, memory_gib: 8 });
    offerEngine.offers = [offer];
    let f = fixture(path, clock, engine, offerEngine);
    const requirement = makeSpec({ compute: { cpu: 4, memory_gib: 8 } }).compute;
    const elasticConsumer = {
      consumer_kind: "environment",
      env_id: "env-elastic",
      owner_id: "owner-elastic",
      generation: 1,
    } as const;

    engine.acquireResults.push({ status: "retry_later", message: "response not committed" });
    const pending = await f.allocation.acquireEnvironment({
      consumer: elasticConsumer,
      requirement,
      effectKey: "elastic-restart",
      elastic: { launchSpecFor: () => launchFor(offer) },
    });
    expect(pending.status).toBe("pending");
    if (pending.status !== "pending") throw new Error("expected pending allocation");
    const allocationId = pending.allocation.allocation_id;
    const leaseId = pending.allocation.lease_id;
    expect(leaseId).toBeTruthy();
    expect(f.store.getLease(leaseId as string)?.state).toBe("Acquiring");
    expect(engine.callsOf("acquire")).toHaveLength(1);
    f.store.close();

    engine.acquireResults.push({ status: "already_exists", resource_id: "i-same-provider-resource" });
    f = fixture(path, clock, engine, offerEngine);
    const recovered = await f.allocation.acquireEnvironment({
      consumer: elasticConsumer,
      requirement,
      effectKey: "elastic-restart",
      elastic: { launchSpecFor: () => launchFor(offer) },
    });
    expect(recovered.status).toBe("allocated");
    if (recovered.status !== "allocated") throw new Error("expected recovered allocation");
    expect(recovered.allocation.allocation_id).toBe(allocationId);
    expect(recovered.allocation.lease_id).toBe(leaseId);
    expect(engine.callsOf("acquire")).toHaveLength(2);
    expect(f.store.listLeases({ purpose: "environment" })).toHaveLength(1);
    expect(f.store.getLease(leaseId as string)?.resource_id).toBe("i-same-provider-resource");
    f.store.close();
  });
});


describe("C02-A durable WorkerLaunchPlan restart replay", () => {
  it("replays the exact persisted Cell snapshot after restart even when the current factory has changed", async () => {
    const path = tempDb();
    const clock = new TestClock();
    const image = `registry.internal/agent@sha256:${"a".repeat(64)}`;
    const profile = CellProfileSchema.parse({
      cellId: "cell-restart",
      provider: "aliyun",
      topology: {
        region: "cn-home", zone: "cn-home-a", vpcId: "vpc-restart",
        vSwitchId: "vsw-restart", securityGroupId: "sg-restart",
        egressClass: "registries", publicIp: false,
      },
      workers: { imageRef: image },
      runtime: {
        grpcEndpoint: "cp.cell.internal:8787",
        agentImageRef: image,
        agentSecretRef: { kind: "env", ref: "ECF_AGENT_SECRET" },
      },
      proxies: [{
        id: "proxy-main", purpose: "http", listenHost: "10.12.1.7", listenPort: 3128,
        workerProxyUrl: "http://10.12.1.7:3128/", allowedCidrs: ["10.12.0.0/16"],
        readiness: { path: "/health", intervalSeconds: 3 },
      }],
    });
    const originalFactory = (leaseId: string) => buildWorkerLaunchPlan({ profile, leaseId });
    const reconcilerCapability = {
      name: "aliyun",
      account: "acc-test",
      reconcileCellSecurityGroupIngress: vi.fn(async () => ({
        marker: "ecf-cell-proxy:cell-restart", authorize: [], revoke: [],
      })),
    };
    const reconciler = reconcilerCapability as unknown as Provider & CellNetworkProvider;
    const config = defineConfig({
      deployment: "alloc-restart-test", homeRegion: "cn-home", dbPath: path,
      agentSecret: "alloc-restart-secret",
    });
    const store1 = new SqliteStore(path);
    const engine1 = new FakeLeaseEngine(clock);
    const leases1 = new LeaseManager({
      store: store1, engine: engine1, providers: [reconciler],
      workerLaunchPlanFactory: originalFactory, clock: clock.fn,
      config: {
        deployment: config.deployment, leaseTtlSeconds: config.leaseTtlSeconds,
        renewLeadSeconds: config.renewLeadSeconds, retryOnInterrupt: config.retryOnInterrupt,
      },
    });
    const created = leases1.createWriteAhead({ provider: "aliyun", offer: makeOffer() });
    const originalPlan = created.worker_launch_plan!;
    store1.updateLease(created.lease_id, { state: "Acquiring" }, clock.fn());
    store1.close();

    const changedProfile = CellProfileSchema.parse({
      ...profile,
      env: { ...profile.env, ECF_CELL_CONFIG_CHANGED: "true" },
    });
    const changedFactory = vi.fn((leaseId: string) => buildWorkerLaunchPlan({ profile: changedProfile, leaseId }));
    const store2 = new SqliteStore(path);
    const engine2 = new FakeLeaseEngine(clock);
    const leases2 = new LeaseManager({
      store: store2, engine: engine2, providers: [reconciler],
      workerLaunchPlanFactory: changedFactory, clock: clock.fn,
      config: {
        deployment: config.deployment, leaseTtlSeconds: config.leaseTtlSeconds,
        renewLeadSeconds: config.renewLeadSeconds, retryOnInterrupt: config.retryOnInterrupt,
      },
    });
    try {
      expect(leases2.get(created.lease_id).worker_launch_plan).toEqual(originalPlan);
      const result = await leases2.resumeAcquire(created.lease_id, launchFor(makeOffer()));
      expect(result.status).toBe("acquired");
      expect(changedFactory).not.toHaveBeenCalled();
      expect(reconcilerCapability.reconcileCellSecurityGroupIngress).toHaveBeenCalledWith(expect.objectContaining({
        cellId: "cell-restart",
        securityGroupId: "sg-restart",
        plan: expect.objectContaining({
          ingressRules: [expect.objectContaining({ source: "10.12.0.0/16", portRange: "3128" })],
        }),
      }));
      expect(engine2.callsOf("acquire")).toHaveLength(1);
    } finally {
      store2.close();
    }
  });
});
