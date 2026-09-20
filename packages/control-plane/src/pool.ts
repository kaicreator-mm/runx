/**
 * PoolManager — fixed pool capacity (§8.1, P4 fixed-first).
 * Allocation is an atomic SQL ledger update (see SqliteStore.allocatePoolCapacity);
 * liveness is heartbeat-driven with a 3×interval staleness rule.
 */
import { EcfError, FixedPoolNodeSchema, nodeFreeCpu, nodeFreeMemoryGib, nodeUtilization, poolNodeToOffer } from "@ecf/contracts";
import type { ComputeOffer, FixedPoolCostPolicy, FixedPoolNode, PoolNodeStatus, Timestamp } from "@ecf/contracts";
import type { FixedPoolState } from "@ecf/contracts";
import { defaultClock, secondsBetween } from "./config.ts";
import type { Clock } from "./config.ts";
import type { Store } from "./store/sqlite.ts";
import type { HeartbeatRequest } from "@ecf/contracts";

export interface PoolManagerDeps {
  store: Store;
  clock?: Clock;
  homeRegion: string;
  fixedPoolCostPolicy: FixedPoolCostPolicy;
  heartbeatIntervalSeconds?: number;
  stalenessMultiplier?: number;
}

export interface PoolHeartbeatPatch {
  agent_id?: string;
  at?: Timestamp;
  status?: PoolNodeStatus;
  resources?: HeartbeatRequest["resources"];
}

export class PoolManager {
  private readonly store: Store;
  private readonly clock: Clock;
  private readonly homeRegion: string;
  private readonly policy: FixedPoolCostPolicy;
  private readonly heartbeatIntervalSeconds: number;
  private readonly stalenessMultiplier: number;

  constructor(deps: PoolManagerDeps) {
    this.store = deps.store;
    this.clock = deps.clock ?? defaultClock;
    this.homeRegion = deps.homeRegion;
    this.policy = deps.fixedPoolCostPolicy;
    this.heartbeatIntervalSeconds = deps.heartbeatIntervalSeconds ?? 30;
    this.stalenessMultiplier = deps.stalenessMultiplier ?? 3;
  }

  /**
   * Register (or re-register) a pool node. Re-registration preserves the
   * allocation ledger and agent binding — the control plane owns those, not
   * the registrant.
   */
  registerNode(input: FixedPoolNode): FixedPoolNode {
    const parsed = FixedPoolNodeSchema.parse(input);
    const now = this.clock();
    const existing = this.store.getPoolNode(parsed.node_id);
    const node: FixedPoolNode = existing
      ? {
          ...parsed,
          cpu_allocated: existing.cpu_allocated,
          memory_gib_allocated: existing.memory_gib_allocated,
          agent_id: parsed.agent_id ?? existing.agent_id,
          last_heartbeat: existing.last_heartbeat,
        }
      : parsed;
    this.store.upsertPoolNode(node, now);
    return node;
  }

  /**
   * Agent heartbeat for a pool node (§11). Unknown nodes are created from the
   * reported free resources so a pool agent can bring capacity online by itself.
   */
  heartbeat(nodeId: string, patch: PoolHeartbeatPatch = {}): FixedPoolNode {
    const now = patch.at ?? this.clock();
    const existing = this.store.getPoolNode(nodeId);
    if (!existing) {
      const cpu = patch.resources?.cpu_free ?? null;
      const mem = patch.resources?.memory_free_gib ?? null;
      const node = FixedPoolNodeSchema.parse({
        node_id: nodeId,
        name: nodeId,
        cpu_total: cpu !== null && cpu >= 1 ? Math.floor(cpu) : 1,
        memory_gib_total: mem !== null && mem > 0 ? mem : 1,
        status: patch.status ?? "online",
        agent_id: patch.agent_id ?? null,
        last_heartbeat: now,
        region: this.homeRegion,
      });
      this.store.upsertPoolNode(node, now);
      return node;
    }
    const node: FixedPoolNode = {
      ...existing,
      agent_id: patch.agent_id ?? existing.agent_id,
      last_heartbeat: now,
      status: patch.status ?? (existing.status === "offline" ? "online" : existing.status),
    };
    this.store.upsertPoolNode(node, now);
    return node;
  }

  get(nodeId: string): FixedPoolNode | undefined {
    return this.store.getPoolNode(nodeId);
  }

  require(nodeId: string): FixedPoolNode {
    const node = this.store.getPoolNode(nodeId);
    if (!node) throw new EcfError("not_found", `pool node not found: ${nodeId}`);
    return node;
  }

  list(): FixedPoolNode[] {
    return this.store.listPoolNodes();
  }

  /** Atomic allocate; false when the node is offline or lacks capacity (§8.1). */
  allocate(nodeId: string, cpu: number, memoryGib: number): boolean {
    return this.store.allocatePoolCapacity(nodeId, cpu, memoryGib, this.clock());
  }

  /** Release previously allocated capacity (clamped at zero; idempotent-safe). */
  release(nodeId: string, cpu: number, memoryGib: number): boolean {
    return this.store.releasePoolCapacity(nodeId, cpu, memoryGib, this.clock());
  }

  /** Pool capacity state for placement evidence (§19). */
  stateSnapshot(at?: Timestamp): FixedPoolState {
    const now = at ?? this.clock();
    const online = this.list().filter((n) => n.status === "online");
    const totalCpu = online.reduce((s, n) => s + n.cpu_total, 0);
    const totalMem = online.reduce((s, n) => s + n.memory_gib_total, 0);
    const freeCpu = online.reduce((s, n) => s + nodeFreeCpu(n), 0);
    const freeMem = online.reduce((s, n) => s + nodeFreeMemoryGib(n), 0);
    return {
      online_nodes: online.length,
      total_cpu: totalCpu,
      free_cpu: freeCpu,
      total_memory_gib: totalMem,
      free_memory_gib: freeMem,
      at: now,
    };
  }

  /**
   * Present spare pool capacity as congestion-priced ComputeOffers (§20) so
   * the scheduler ranks pool and elastic candidates through one pipeline.
   */
  offers(at?: Timestamp): ComputeOffer[] {
    const now = at ?? this.clock();
    const out: ComputeOffer[] = [];
    for (const node of this.list()) {
      // poolNodeToOffer precondition: at least 1 free vCPU and some free memory.
      if (node.status !== "online") continue;
      if (nodeFreeCpu(node) < 1 || nodeFreeMemoryGib(node) <= 0) continue;
      out.push(poolNodeToOffer(node, this.policy, { region: this.homeRegion, fetchedAt: now }));
    }
    return out;
  }

  /** Nodes not seen within 3× heartbeat interval go offline (checked per loop tick). */
  checkStaleness(at?: Timestamp): string[] {
    const now = at ?? this.clock();
    const limit = this.heartbeatIntervalSeconds * this.stalenessMultiplier;
    const stale: string[] = [];
    for (const node of this.list()) {
      if (node.status === "offline") continue;
      if (node.last_heartbeat == null) continue; // registered but never heartbeated: trust registration
      if (secondsBetween(node.last_heartbeat, now) > limit) {
        this.store.upsertPoolNode({ ...node, status: "offline" }, now);
        stale.push(node.node_id);
      }
    }
    return stale;
  }

  /** Rank helper for the scheduler: least utilized first (§8.3 stage 4). */
  static byLeastUtilized(a: FixedPoolNode, b: FixedPoolNode): number {
    return nodeUtilization(a) - nodeUtilization(b) || nodeFreeCpu(b) - nodeFreeCpu(a);
  }
}

export function nodeIdFromPoolOffer(offerId: string): string | undefined {
  return offerId.startsWith("pool:") ? offerId.slice("pool:".length) : undefined;
}
