/**
 * PoolManager tests (§8.1): capacity math, oversubscription guard,
 * heartbeat registration/liveness, staleness → offline, evidence snapshot.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { FixedPoolCostPolicySchema } from "@ecf/contracts";
import { PoolManager, nodeIdFromPoolOffer } from "../src/pool.ts";
import { SqliteStore } from "../src/store/sqlite.ts";
import { TestClock, makeNode } from "./fakes.ts";

describe("PoolManager", () => {
  let store: SqliteStore;
  let clock: TestClock;
  let pool: PoolManager;
  const policy = FixedPoolCostPolicySchema.parse({});

  beforeEach(() => {
    store = new SqliteStore(":memory:");
    clock = new TestClock();
    pool = new PoolManager({
      store,
      clock: clock.fn,
      homeRegion: "cn-home",
      fixedPoolCostPolicy: policy,
      heartbeatIntervalSeconds: 30,
      stalenessMultiplier: 3,
    });
  });

  it("registers nodes and preserves the allocation ledger on re-registration", () => {
    pool.registerNode(makeNode({ node_id: "n1", cpu_total: 8, memory_gib_total: 16 }));
    expect(pool.allocate("n1", 3, 6)).toBe(true);
    // re-register with fresh (zeroed) counters: ledger must survive
    pool.registerNode(makeNode({ node_id: "n1", cpu_total: 8, memory_gib_total: 16 }));
    const node = pool.require("n1");
    expect(node.cpu_allocated).toBe(3);
    expect(node.memory_gib_allocated).toBe(6);
    expect(pool.list()).toHaveLength(1);
  });

  it("allocate/release capacity math with an atomic oversubscription guard", () => {
    pool.registerNode(makeNode({ node_id: "n1", cpu_total: 4, memory_gib_total: 8 }));
    expect(pool.allocate("n1", 2, 4)).toBe(true);
    expect(pool.allocate("n1", 2, 4)).toBe(true);
    // fully booked now: any further allocate fails (cpu or memory dimension)
    expect(pool.allocate("n1", 1, 1)).toBe(false);
    // two racing allocators for the last slot: exactly one wins
    pool.release("n1", 2, 4);
    const wins = [pool.allocate("n1", 2, 4), pool.allocate("n1", 2, 4)];
    expect(wins.filter(Boolean)).toHaveLength(1);
    expect(pool.require("n1").cpu_allocated).toBe(4);

    pool.release("n1", 4, 8);
    expect(pool.require("n1").cpu_allocated).toBe(0);
    // releasing more than allocated clamps at zero
    pool.release("n1", 10, 10);
    expect(pool.require("n1").memory_gib_allocated).toBe(0);
  });

  it("heartbeat registers an unknown pool node from reported resources → capacity online", () => {
    const node = pool.heartbeat("node-hb", { agent_id: "agent-1", resources: { cpu_free: 8, memory_free_gib: 16, disk_free_gib: 50 } });
    expect(node.cpu_total).toBe(8);
    expect(node.memory_gib_total).toBe(16);
    expect(node.status).toBe("online");
    expect(node.agent_id).toBe("agent-1");
    expect(node.last_heartbeat).toBe(clock.now);
    // capacity is immediately allocatable
    expect(pool.allocate("node-hb", 4, 8)).toBe(true);
    // subsequent heartbeats keep totals, refresh liveness
    clock.advance(10);
    const updated = pool.heartbeat("node-hb", { agent_id: "agent-1" });
    expect(updated.cpu_total).toBe(8);
    expect(updated.last_heartbeat).toBe("2026-09-20T00:00:10Z");
    expect(updated.cpu_allocated).toBe(4);
  });

  it("marks nodes offline after 3× heartbeat interval of silence", () => {
    pool.registerNode(makeNode({ node_id: "n1", last_heartbeat: clock.now }));
    clock.advance(90); // 3 × 30s — not yet stale (strictly greater)
    expect(pool.checkStaleness()).toEqual([]);
    clock.advance(1);
    expect(pool.checkStaleness()).toEqual(["n1"]);
    expect(pool.require("n1").status).toBe("offline");
    // offline nodes offer nothing and allocate nothing
    expect(pool.offers()).toHaveLength(0);
    expect(pool.allocate("n1", 1, 1)).toBe(false);
    // a heartbeat brings the node back online
    pool.heartbeat("n1", {});
    expect(pool.require("n1").status).toBe("online");
  });

  it("stateSnapshot aggregates online nodes for evidence (§19)", () => {
    pool.registerNode(makeNode({ node_id: "n1", cpu_total: 8, memory_gib_total: 16 }));
    pool.registerNode(makeNode({ node_id: "n2", cpu_total: 4, memory_gib_total: 8, status: "offline" }));
    pool.allocate("n1", 2, 4);
    const snap = pool.stateSnapshot();
    expect(snap).toEqual({
      online_nodes: 1,
      total_cpu: 8,
      free_cpu: 6,
      total_memory_gib: 16,
      free_memory_gib: 12,
      at: clock.now,
    });
  });

  it("offers() presents congestion-priced pool capacity, skipping full/offline nodes (§20)", () => {
    pool.registerNode(makeNode({ node_id: "n1", cpu_total: 4, memory_gib_total: 8 }));
    pool.registerNode(makeNode({ node_id: "n2", cpu_total: 2, memory_gib_total: 4 }));
    pool.allocate("n1", 4, 8); // full → no offer
    const offers = pool.offers();
    expect(offers).toHaveLength(1);
    const offer = offers[0]!;
    expect(offer.provider).toBe("fixed_pool");
    expect(offer.billing).toBe("fixed");
    expect(nodeIdFromPoolOffer(offer.offer_id)).toBe("n2");
    // congestion price, never "always zero" (§20)
    expect(offer.price_per_hour).toBeGreaterThan(0);
  });
});
