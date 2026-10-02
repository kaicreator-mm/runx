import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { LaunchSpecSchema } from "@ecf/contracts";
import { AllocationManager } from "../src/allocation.ts";
import { defineConfig } from "../src/config.ts";
import { LeaseManager } from "../src/leases.ts";
import { PoolManager } from "../src/pool.ts";
import { SqliteStore } from "../src/store/sqlite.ts";
import { FakeLeaseEngine, TestClock, makeNode, makeOffer, makeSpec } from "./fakes.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fixture(path: string, clock: TestClock, engine: FakeLeaseEngine) {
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
  const allocation = new AllocationManager({ store, leases, pool, clock: clock.fn });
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

describe("ALLOC001 restart/recovery", () => {
  it("ALLOC001-F2/K4: reopening a live fixed-pool allocation does not double-count capacity", async () => {
    const path = tempDb();
    const clock = new TestClock();
    const engine = new FakeLeaseEngine(clock);
    let f = fixture(path, clock, engine);
    f.pool.registerNode(makeNode({ node_id: "node-restart", cpu_total: 8, memory_gib_total: 16 }));
    const requirement = makeSpec({ compute: { cpu: 2, memory_gib: 4 } }).compute;
    const consumer = { envId: "env-restart", ownerId: "owner-restart", generation: 1 } as const;
    const first = await f.allocation.acquireEnvironment({ consumer, requirement, effectKey: "fixed-restart" });
    if (first.status !== "allocated") throw new Error("expected fixed allocation");
    expect(f.pool.get("node-restart")?.cpu_allocated).toBe(2);
    expect(f.pool.get("node-restart")?.memory_gib_allocated).toBe(4);
    const allocationId = first.allocation.allocation_id;
    f.store.close();

    f = fixture(path, clock, engine);
    expect(f.pool.get("node-restart")?.cpu_allocated).toBe(2);
    expect(f.pool.get("node-restart")?.memory_gib_allocated).toBe(4);
    const replay = await f.allocation.acquireEnvironment({ consumer, requirement, effectKey: "fixed-restart" });
    expect(replay.status).toBe("allocated");
    if (replay.status !== "allocated") throw new Error("expected replay allocation");
    expect(replay.allocation.allocation_id).toBe(allocationId);
    expect(f.pool.get("node-restart")?.cpu_allocated).toBe(2);
    expect(f.store.listLiveAllocations("environment")).toHaveLength(1);
    f.store.close();
  });

  it("ALLOC001-F1/K2: Acquiring lease is resumed with the same allocation/lease identity after restart", async () => {
    const path = tempDb();
    const clock = new TestClock();
    const engine = new FakeLeaseEngine(clock);
    let f = fixture(path, clock, engine);
    const offer = makeOffer({ vcpu: 4, memory_gib: 8 });
    const requirement = makeSpec({ compute: { cpu: 4, memory_gib: 8 } }).compute;
    const consumer = { envId: "env-elastic", ownerId: "owner-elastic", generation: 1 } as const;

    engine.acquireResults.push({ status: "retry_later", message: "response not committed" });
    const pending = await f.allocation.acquireEnvironment({
      consumer,
      requirement,
      effectKey: "elastic-restart",
      elastic: { offers: [offer], launchSpecFor: () => launchFor(offer) },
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
    f = fixture(path, clock, engine);
    const recovered = await f.allocation.acquireEnvironment({
      consumer,
      requirement,
      effectKey: "elastic-restart",
      elastic: { offers: [offer], launchSpecFor: () => launchFor(offer) },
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
