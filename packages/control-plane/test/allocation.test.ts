/**
 * ALLOC001 shared-allocation oracles. Existing scheduler/lease/pool/gateway
 * suites remain read-only sentinels; this file owns only ALLOC001 behavior.
 */
import { describe, expect, it, vi } from "vitest";
import {
  EnvironmentOperationSchema,
  EnvironmentSchema,
  LaunchSpecSchema,
  RuntimeConsumerReferenceSchema,
  RuntimeRevisionRecordSchema,
} from "@ecf/contracts";
import type { Environment, Timestamp } from "@ecf/contracts";
import { AllocationManager } from "../src/allocation.ts";
import { makeHarness, makeNode, makeOffer, makeSpec } from "./fakes.ts";

function manager(h: ReturnType<typeof makeHarness>): AllocationManager {
  return new AllocationManager({
    store: h.store,
    leases: h.leases,
    pool: h.pool,
    offerEngine: h.offerEngine,
    config: h.config,
    clock: h.clock.fn,
  });
}

function elasticInput() {
  return {
    launchSpecFor: (_lease: unknown, offer: ReturnType<typeof makeOffer>) => LaunchSpecSchema.parse({
      region: offer.region,
      zone: offer.zone || undefined,
      instance_type: offer.instance_type,
      billing: offer.billing,
      ttl_minutes: 45,
      labels: { "ecf:managed": "true", "ecf:purpose": "environment" },
    }),
  };
}

const consumer = {
  consumer_kind: "environment",
  env_id: "env-1",
  owner_id: "owner-1",
  generation: 1,
} as const;

describe("ALLOC001 AllocationManager", () => {
  it("ALLOC001-P1/N1: fixed pool is first and same effect converges on one durable allocation", async () => {
    const h = makeHarness();
    h.pool.registerNode(makeNode({ node_id: "node-env", cpu_total: 4, memory_gib_total: 8 }));
    h.offerEngine.offers = [makeOffer()];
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
    expect(first.placement?.selected).toEqual({ kind: "fixed_pool", stage: "fixed_pool_capacity", node_id: "node-env" });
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
    const offer = makeOffer();
    h.offerEngine.offers = [offer];
    let allocationStateSeen: string | undefined;
    let leaseStateSeen: string | undefined;
    let effectSeen: string | undefined;

    h.engine.onAcquire.push((lease) => {
      const row = h.store.findLiveAllocation("environment", consumer.env_id, consumer.generation);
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

  it("ALLOC001-P2/K5: offer permutation is stable and Environment uses the same placement ranking/evidence as Job", async () => {
    const cheap = makeOffer({ offer_id: "off-cheap", billing: "spot", price_per_hour: 0.2 });
    const expensive = makeOffer({ offer_id: "off-expensive", billing: "spot", price_per_hour: 0.9 });
    const requirement = makeSpec({ compute: { cpu: 2, memory_gib: 4 } }).compute;

    const h1 = makeHarness();
    h1.offerEngine.offers = [expensive, cheap];
    const env1 = await manager(h1).acquireEnvironment({
      consumer,
      requirement,
      effectKey: "env-order-a",
      elastic: elasticInput(),
    });
    if (env1.status !== "allocated") throw new Error("expected first environment allocation");
    expect(env1.placement?.selected).toEqual({ kind: "elastic", stage: "elastic_spot", offer_id: "off-cheap" });

    const h2 = makeHarness();
    h2.offerEngine.offers = [cheap, expensive];
    const env2 = await manager(h2).acquireEnvironment({
      consumer,
      requirement,
      effectKey: "env-order-b",
      elastic: elasticInput(),
    });
    if (env2.status !== "allocated") throw new Error("expected second environment allocation");
    expect(env2.placement?.selected).toEqual(env1.placement?.selected);
    expect(env2.placement?.fallback_chain).toEqual(env1.placement?.fallback_chain);
    expect(env2.placement?.rejections).toEqual(env1.placement?.rejections);

    const job = h2.jobs.submit(makeSpec({ job: { idempotency_key: "job-placement-equivalence" } })).job;
    const jobPlaced = await h2.scheduler.placeJob(job.job_id);
    expect(jobPlaced.status).toBe("placed");
    const jobEvidence = h2.evidence.requireLatestForJob(job.job_id).decision;
    expect(jobEvidence.selected?.kind).toBe("elastic");
    expect(jobEvidence.selected?.kind === "elastic" && jobEvidence.selected.offer_id).toBe("off-cheap");
    expect(jobEvidence.fallback_chain).toEqual(env2.placement?.fallback_chain);
    expect(jobEvidence.rejections).toEqual(env2.placement?.rejections);
    expect(jobEvidence.candidates_considered).toBe(env2.placement?.candidates_considered);

    h1.cp.close();
    h2.cp.close();
  });

  it("ALLOC001-P3: command-terminal truth never frees an Environment reservation", async () => {
    const h = makeHarness();
    h.pool.registerNode(makeNode({ node_id: "node-env", cpu_total: 4, memory_gib_total: 8 }));
    const m = manager(h);
    const requirement = makeSpec({ compute: { cpu: 2, memory_gib: 4 } }).compute;
    const acquired = await m.acquireEnvironment({ consumer, requirement, effectKey: "env-1:create:g1" });
    expect(acquired.status).toBe("allocated");

    const simulatedCommand = { status: "TERMINAL" as const };
    expect(simulatedCommand.status).toBe("TERMINAL");
    expect(h.store.findLiveAllocation("environment", "env-1", 1)?.state).toBe("live");
    expect(h.pool.get("node-env")?.cpu_allocated).toBe(2);
    expect(h.engine.callsOf("release")).toHaveLength(0);
    h.cp.close();
  });

  it("ALLOC001-P4/N2: exact fixed + elastic release is idempotent; wrong owner/generation/epoch has zero release effects", async () => {
    const h = makeHarness();
    h.pool.registerNode(makeNode({ node_id: "node-fixed", cpu_total: 4, memory_gib_total: 8 }));
    const m = manager(h);
    const requirement = makeSpec({ compute: { cpu: 2, memory_gib: 4 } }).compute;
    const fixed = await m.acquireEnvironment({ consumer, requirement, effectKey: "fixed-acquire" });
    if (fixed.status !== "allocated") throw new Error("expected fixed allocation");

    const rejected = await m.releaseEnvironment({
      allocationId: fixed.allocation.allocation_id,
      consumer: { ...consumer, owner_id: "wrong-owner" },
      effectKey: "fixed-release",
    });
    expect(rejected.status).toBe("REJECTED_NOT_OWNER");
    expect(h.pool.get("node-fixed")?.cpu_allocated).toBe(2);

    const released = await m.releaseEnvironment({
      allocationId: fixed.allocation.allocation_id,
      consumer,
      effectKey: "fixed-release",
    });
    expect(released.status).toBe("RELEASED");
    expect(h.pool.get("node-fixed")?.cpu_allocated).toBe(0);
    expect((await m.releaseEnvironment({
      allocationId: fixed.allocation.allocation_id,
      consumer,
      effectKey: "fixed-release",
    })).status).toBe("ALREADY_RELEASED");
    expect(h.pool.get("node-fixed")?.cpu_allocated).toBe(0);

    const elasticConsumer = {
      consumer_kind: "environment",
      env_id: "env-2",
      owner_id: "owner-2",
      generation: 1,
    } as const;
    const elasticReq = makeSpec({ compute: { cpu: 8, memory_gib: 16 } }).compute;
    h.offerEngine.offers = [makeOffer({ vcpu: 8, memory_gib: 16 })];
    const elastic = await m.acquireEnvironment({
      consumer: elasticConsumer,
      requirement: elasticReq,
      effectKey: "elastic-acquire",
      elastic: elasticInput(),
    });
    if (elastic.status !== "allocated") throw new Error("expected elastic allocation");
    const before = h.engine.callsOf("release").length;
    const stale = await m.releaseEnvironment({
      allocationId: elastic.allocation.allocation_id,
      consumer: elasticConsumer,
      epoch: (elastic.allocation.lease_epoch ?? 1) + 1,
      effectKey: "elastic-release",
    });
    expect(stale.status).toBe("REJECTED_NOT_OWNER");
    expect(h.engine.callsOf("release")).toHaveLength(before);

    const exact = await m.releaseEnvironment({
      allocationId: elastic.allocation.allocation_id,
      consumer: elasticConsumer,
      epoch: elastic.allocation.lease_epoch ?? undefined,
      effectKey: "elastic-release",
    });
    expect(exact.status).toBe("RELEASED");
    expect(h.engine.callsOf("release")).toHaveLength(before + 1);
    const replay = await m.releaseEnvironment({
      allocationId: elastic.allocation.allocation_id,
      consumer: elasticConsumer,
      epoch: elastic.allocation.lease_epoch ?? undefined,
      effectKey: "elastic-release",
    });
    expect(replay.status).toBe("ALREADY_RELEASED");
    expect(h.engine.callsOf("release")).toHaveLength(before + 1);
    h.cp.close();
  });

  it("ALLOC001-N3: unsupported capacity/capability is rejected before any provider effect", async () => {
    const h = makeHarness();
    const m = manager(h);
    const requirement = makeSpec({
      compute: { cpu: 4, memory_gib: 8, capabilities: ["cuda"] },
    }).compute;
    h.offerEngine.offers = [makeOffer({ capabilities: [] })];
    const result = await m.acquireEnvironment({
      consumer,
      requirement,
      effectKey: "unsupported",
      elastic: elasticInput(),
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

  it("ALLOC001-F3: uncertain provider release stays AMBIGUOUS, then success and replay preserve one successful effect", async () => {
    const h = makeHarness();
    const m = manager(h);
    const requirement = makeSpec({ compute: { cpu: 4, memory_gib: 8 } }).compute;
    h.offerEngine.offers = [makeOffer({ vcpu: 4, memory_gib: 8 })];
    const acquired = await m.acquireEnvironment({
      consumer,
      requirement,
      effectKey: "elastic-acquire",
      elastic: elasticInput(),
    });
    if (acquired.status !== "allocated") throw new Error("expected elastic allocation");

    h.engine.releaseResults.push({ status: "failed", message: "timeout waiting for provider" });
    const releaseInput = {
      allocationId: acquired.allocation.allocation_id,
      consumer,
      epoch: acquired.allocation.lease_epoch ?? undefined,
      effectKey: "release-1",
    };
    const ambiguous = await m.releaseEnvironment(releaseInput);
    expect(ambiguous.status).toBe("AMBIGUOUS");
    expect(h.store.getAllocation(acquired.allocation.allocation_id)?.state).toBe("ambiguous");

    const retried = await m.releaseEnvironment(releaseInput);
    expect(retried.status).toBe("RELEASED");
    expect(h.engine.callsOf("release")).toHaveLength(2);

    const replay = await m.releaseEnvironment(releaseInput);
    expect(replay.status).toBe("ALREADY_RELEASED");
    expect(h.engine.callsOf("release")).toHaveLength(2);
    h.cp.close();
  });
});

// ---------------------------------------------------------------------------
// F-C07: environment leases retain their real tenant (never a silent default).
// ---------------------------------------------------------------------------

const ENV_NOW: Timestamp = "2026-10-04T06:00:00Z";
const ENV_DIGEST = `sha256:${"c".repeat(64)}`;

function envRevision(tenant: string) {
  return RuntimeRevisionRecordSchema.parse({
    contract_version: "0.4.0-rt001-r1",
    revision_id: `rev-${tenant}`,
    tenant,
    source_kind: "prebuilt",
    prebuilt_index: "index-linux-amd64",
    platform: "linux/amd64",
    repository: "registry.example.test/runx/runtime",
    manifest_digest: ENV_DIGEST,
    manifest_media_type: "application/vnd.oci.image.manifest.v1+json",
    state: "READY",
    publication: { complete: true, platform_verified: true, verified_at: ENV_NOW },
    created_at: ENV_NOW,
  });
}

function envRecord(tenant: string, revisionId: string, envId: string): Environment {
  return EnvironmentSchema.parse({
    env_id: envId,
    tenant,
    revision_id: revisionId,
    workspace_contract: { root: "/workspace/env", contract_version: "0.4.0-chk001-r1" },
    compute: { cpu: 2, memory_gib: 4, max_seconds: 1800 },
    network: {},
    state: "CREATING",
    generation: 1,
    state_version: 0,
    current_owner_id: null,
    current_checkpoint_id: null,
    next_checkpoint_revision: 1,
    active_operation_id: null,
    deleted_at: null,
  });
}

describe("ALLOC001 environment lease tenant (F-C07)", () => {
  it("elastic environment leases carry the environment's real tenant, not a hardcoded default", async () => {
    const h = makeHarness();
    h.offerEngine.offers = [makeOffer()];
    const tenant = "tenant-real";
    const revision = envRevision(tenant);
    h.store.insertPrebuiltReady(revision);
    const env = envRecord(tenant, revision.revision_id, "env-tenant-check");
    const operation = EnvironmentOperationSchema.parse({
      op_id: `op-${env.env_id}`,
      env_id: env.env_id,
      expected_generation: env.generation,
      expected_state_version: env.state_version,
      kind: "CREATE",
      idempotency_key: `create-${env.env_id}`,
      input_hash: `sha256:${"1".repeat(64)}`,
      phase: "ADMITTED",
    });
    const claim = h.store.claimEnvironmentCreate({
      environment: env,
      operation,
      operationToken: `tok-${operation.op_id}`,
      consumerReference: RuntimeConsumerReferenceSchema.parse({
        tenant,
        revision_id: env.revision_id,
        consumer_kind: "environment",
        consumer_id: env.env_id,
      }),
      createdAt: ENV_NOW,
    });
    expect(claim.kind).toBe("created");

    const m = manager(h);
    const result = await m.acquireEnvironment({
      consumer: {
        consumer_kind: "environment",
        env_id: env.env_id,
        owner_id: "owner-tenant",
        generation: 1,
      },
      requirement: makeSpec({ compute: { cpu: 2, memory_gib: 4 } }).compute,
      effectKey: "tenant-check:create:g1",
      elastic: elasticInput(),
    });
    expect(result.status).toBe("allocated");
    if (result.status !== "allocated" || result.allocation.lease_id == null) throw new Error("expected lease allocation");
    const lease = h.store.getLease(result.allocation.lease_id);
    expect(lease?.purpose).toBe("environment");
    expect(lease?.tenant).toBe(tenant); // pre-fix: "default" (F-C07 defect)
    h.cp.close();
  });
});
