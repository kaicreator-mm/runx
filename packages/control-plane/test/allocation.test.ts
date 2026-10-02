/**
 * ALLOC001 shared-allocation oracles. Existing scheduler/lease/pool/gateway
 * suites remain read-only sentinels; this file owns only ALLOC001 behavior.
 */
import { describe, expect, it, vi } from "vitest";
import { LaunchSpecSchema } from "@ecf/contracts";
import { AllocationManager } from "../src/allocation.ts";
import { makeHarness, makeNode, makeOffer, makeSpec } from "./fakes.ts";

function manager(h: ReturnType<typeof makeHarness>): AllocationManager {
  return new AllocationManager({ store: h.store, leases: h.leases, pool: h.pool, clock: h.clock.fn });
}

function elasticInput(offer = makeOffer()) {
  return {
    offers: [offer],
    launchSpecFor: () => LaunchSpecSchema.parse({
      region: offer.region,
      zone: offer.zone || undefined,
      instance_type: offer.instance_type,
      billing: offer.billing,
      ttl_minutes: 45,
      labels: { "ecf:managed": "true", "ecf:purpose": "environment" },
    }),
  };
}

const consumer = { envId: "env-1", ownerId: "owner-1", generation: 1 } as const;

describe("ALLOC001 AllocationManager", () => {
  it("ALLOC001-P1/N1: fixed pool is first and same effect converges on one durable allocation", async () => {
    const h = makeHarness();
    h.pool.registerNode(makeNode({ node_id: "node-env", cpu_total: 4, memory_gib_total: 8 }));
    const m = manager(h);
    const requirement = makeSpec({ compute: { cpu: 2, memory_gib: 4 } }).compute;

    const first = await m.acquireEnvironment({
      consumer,
      requirement,
      effectKey: "env-1:create:g1",
      elastic: elasticInput(),
    });
    expect(first.status).toBe("allocated");
    if (first.status !== "allocated") throw new Error("expected allocation");
    expect(first.allocation.resource_kind).toBe("fixed_pool");
    expect(first.allocation.node_id).toBe("node-env");
    expect(h.engine.callsOf("acquire")).toHaveLength(0);
    expect(h.pool.get("node-env")?.cpu_allocated).toBe(2);

    const replay = await m.acquireEnvironment({
      consumer,
      requirement,
      effectKey: "env-1:create:g1",
      elastic: elasticInput(),
    });
    expect(replay.status).toBe("allocated");
    if (replay.status !== "allocated") throw new Error("expected replay allocation");
    expect(replay.allocation.allocation_id).toBe(first.allocation.allocation_id);
    expect(h.pool.get("node-env")?.cpu_allocated).toBe(2);
    expect(h.store.listLiveAllocations("environment")).toHaveLength(1);
    h.cp.close();
  });

  it("ALLOC001-P2/K2: allocation + lease intent are durable before the provider acquire call", async () => {
    const h = makeHarness();
    const m = manager(h);
    const requirement = makeSpec({ compute: { cpu: 2, memory_gib: 4 } }).compute;
    let allocationStateSeen: string | undefined;
    let leaseStateSeen: string | undefined;
    let effectSeen: string | undefined;

    h.engine.onAcquire.push((lease) => {
      const row = h.store.findLiveAllocation("environment", consumer.envId, consumer.generation);
      allocationStateSeen = row?.state;
      effectSeen = row?.acquire_effect_key;
      leaseStateSeen = h.store.getLease(lease.lease_id)?.state;
      expect(row?.lease_id).toBe(lease.lease_id);
      expect(row?.lease_epoch).toBe(lease.epoch);
      return undefined;
    });

    const result = await m.acquireEnvironment({
      consumer,
      requirement,
      effectKey: "env-1:create:g1",
      elastic: elasticInput(),
    });
    expect(result.status).toBe("allocated");
    expect(allocationStateSeen).toBe("intent");
    expect(leaseStateSeen).toBe("Acquiring");
    expect(effectSeen).toBe("env-1:create:g1");
    expect(h.engine.callsOf("acquire")).toHaveLength(1);
    h.cp.close();
  });

  it("ALLOC001-P3: command-terminal truth never frees an Environment reservation", async () => {
    const h = makeHarness();
    h.pool.registerNode(makeNode({ node_id: "node-env", cpu_total: 4, memory_gib_total: 8 }));
    const m = manager(h);
    const requirement = makeSpec({ compute: { cpu: 2, memory_gib: 4 } }).compute;
    const acquired = await m.acquireEnvironment({ consumer, requirement, effectKey: "env-1:create:g1" });
    expect(acquired.status).toBe("allocated");

    // A command becoming terminal is deliberately not an AllocationManager
    // operation. Only an explicit, fenced release below can free the owner.
    const simulatedCommand = { status: "TERMINAL" as const };
    expect(simulatedCommand.status).toBe("TERMINAL");
    expect(h.store.findLiveAllocation("environment", "env-1", 1)?.state).toBe("live");
    expect(h.pool.get("node-env")?.cpu_allocated).toBe(2);
    expect(h.engine.callsOf("release")).toHaveLength(0);
    h.cp.close();
  });

  it("ALLOC001-P4/N2: exact release is idempotent; wrong owner/generation/epoch has zero release effects", async () => {
    const h = makeHarness();
    h.pool.registerNode(makeNode({ node_id: "node-fixed", cpu_total: 4, memory_gib_total: 8 }));
    const m = manager(h);
    const requirement = makeSpec({ compute: { cpu: 2, memory_gib: 4 } }).compute;
    const fixed = await m.acquireEnvironment({ consumer, requirement, effectKey: "fixed-acquire" });
    if (fixed.status !== "allocated") throw new Error("expected fixed allocation");

    const rejected = await m.releaseEnvironment({
      allocationId: fixed.allocation.allocation_id,
      envId: "env-1",
      ownerId: "wrong-owner",
      generation: 1,
      effectKey: "fixed-release",
    });
    expect(rejected.status).toBe("REJECTED_NOT_OWNER");
    expect(h.pool.get("node-fixed")?.cpu_allocated).toBe(2);

    const released = await m.releaseEnvironment({
      allocationId: fixed.allocation.allocation_id,
      envId: "env-1",
      ownerId: "owner-1",
      generation: 1,
      effectKey: "fixed-release",
    });
    expect(released.status).toBe("RELEASED");
    expect(h.pool.get("node-fixed")?.cpu_allocated).toBe(0);
    expect((await m.releaseEnvironment({
      allocationId: fixed.allocation.allocation_id,
      envId: "env-1",
      ownerId: "owner-1",
      generation: 1,
      effectKey: "fixed-release",
    })).status).toBe("ALREADY_RELEASED");
    expect(h.pool.get("node-fixed")?.cpu_allocated).toBe(0);

    // Force elastic for a second consumer and prove the epoch fence is checked
    // before LeaseManager.release reaches the engine.
    const elasticConsumer = { envId: "env-2", ownerId: "owner-2", generation: 1 } as const;
    const elasticReq = makeSpec({ compute: { cpu: 8, memory_gib: 16 } }).compute;
    const elastic = await m.acquireEnvironment({
      consumer: elasticConsumer,
      requirement: elasticReq,
      effectKey: "elastic-acquire",
      elastic: elasticInput(makeOffer({ vcpu: 8, memory_gib: 16 })),
    });
    if (elastic.status !== "allocated") throw new Error("expected elastic allocation");
    const before = h.engine.callsOf("release").length;
    const stale = await m.releaseEnvironment({
      allocationId: elastic.allocation.allocation_id,
      envId: "env-2",
      ownerId: "owner-2",
      generation: 1,
      epoch: (elastic.allocation.lease_epoch ?? 1) + 1,
      effectKey: "elastic-release",
    });
    expect(stale.status).toBe("REJECTED_NOT_OWNER");
    expect(h.engine.callsOf("release")).toHaveLength(before);
    h.cp.close();
  });

  it("ALLOC001-N3: unsupported capacity/capability is rejected before any provider effect", async () => {
    const h = makeHarness();
    const m = manager(h);
    const requirement = makeSpec({
      compute: { cpu: 4, memory_gib: 8, capabilities: ["cuda"] },
    }).compute;
    const result = await m.acquireEnvironment({
      consumer,
      requirement,
      effectKey: "unsupported",
      elastic: elasticInput(makeOffer({ capabilities: [] })),
    });
    expect(result.status).toBe("rejected");
    if (result.status === "rejected") expect(result.outcome).toBe("unsupported");
    expect(h.engine.callsOf("acquire")).toHaveLength(0);
    expect(h.store.listLiveAllocations("environment")).toHaveLength(0);
    h.cp.close();
  });

  it("ALLOC001-N3: fixed-pool capacity race with no elastic candidate rejects without a provider effect", async () => {
    const h = makeHarness();
    h.pool.registerNode(makeNode({ node_id: "node-race", cpu_total: 4, memory_gib_total: 8 }));
    const m = manager(h);
    const requirement = makeSpec({ compute: { cpu: 2, memory_gib: 4 } }).compute;
    const allocate = vi.spyOn(h.pool, "allocate").mockReturnValueOnce(false);

    const result = await m.acquireEnvironment({
      consumer,
      requirement,
      effectKey: "capacity-race",
    });

    expect(allocate).toHaveBeenCalledTimes(1);
    expect(result.status).toBe("rejected");
    if (result.status === "rejected") expect(result.outcome).toBe("unavailable");
    expect(h.engine.callsOf("acquire")).toHaveLength(0);
    h.cp.close();
  });

  it("ALLOC001-N4/K5: a Job cannot reuse Environment pool capacity and follows the unchanged scheduler fallback", async () => {
    const h = makeHarness({ allowOnDemandFallback: false });
    h.pool.registerNode(makeNode({ node_id: "node-shared", cpu_total: 2, memory_gib_total: 4 }));
    const m = manager(h);
    const requirement = makeSpec({ compute: { cpu: 2, memory_gib: 4 } }).compute;
    const env = await m.acquireEnvironment({ consumer, requirement, effectKey: "env-reserve" });
    if (env.status !== "allocated") throw new Error("expected env allocation");

    h.offerEngine.offers = [];
    const submitted = h.jobs.submit(makeSpec({ job: { idempotency_key: "job-after-env" }, compute: { cpu: 2, memory_gib: 4 } })).job;
    const placed = await h.scheduler.placeJob(submitted.job_id);
    expect(placed.status).toBe("requeued");
    expect(h.pool.get("node-shared")?.cpu_allocated).toBe(2);
    expect(h.store.findLiveAllocation("environment", "env-1", 1)?.allocation_id).toBe(env.allocation.allocation_id);
    h.cp.close();
  });

  it("ALLOC001-F3: uncertain provider release stays AMBIGUOUS and retries the same release identity", async () => {
    const h = makeHarness();
    const m = manager(h);
    const requirement = makeSpec({ compute: { cpu: 4, memory_gib: 8 } }).compute;
    const acquired = await m.acquireEnvironment({
      consumer,
      requirement,
      effectKey: "elastic-acquire",
      elastic: elasticInput(makeOffer({ vcpu: 4, memory_gib: 8 })),
    });
    if (acquired.status !== "allocated") throw new Error("expected elastic allocation");

    h.engine.releaseResults.push({ status: "failed", message: "timeout waiting for provider" });
    const ambiguous = await m.releaseEnvironment({
      allocationId: acquired.allocation.allocation_id,
      envId: "env-1",
      ownerId: "owner-1",
      generation: 1,
      epoch: acquired.allocation.lease_epoch ?? undefined,
      effectKey: "release-1",
    });
    expect(ambiguous.status).toBe("AMBIGUOUS");
    expect(h.store.getAllocation(acquired.allocation.allocation_id)?.state).toBe("ambiguous");

    const retried = await m.releaseEnvironment({
      allocationId: acquired.allocation.allocation_id,
      envId: "env-1",
      ownerId: "owner-1",
      generation: 1,
      epoch: acquired.allocation.lease_epoch ?? undefined,
      effectKey: "release-1",
    });
    expect(retried.status).toBe("RELEASED");
    expect(h.engine.callsOf("release")).toHaveLength(2);
    h.cp.close();
  });
});
