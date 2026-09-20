/**
 * Fixed pool contracts (§8.1). Fixed resources are allocated by the Control
 * Plane — not Spotpick. MVP: single host is fine; no multi-host orchestrator.
 */
import { z } from "zod";
import { TimestampSchema } from "./common.ts";
import { ArchSchema, ComputeOfferSchema, IsolationSchema } from "./compute.ts";
import type { ComputeOffer } from "./compute.ts";
import { fixedPoolHourlyCost, FixedPoolCostPolicySchema } from "./cost.ts";
import type { FixedPoolCostPolicy } from "./cost.ts";

export const PoolNodeStatusSchema = z.enum(["online", "draining", "offline"]);
export type PoolNodeStatus = z.infer<typeof PoolNodeStatusSchema>;

export const FixedPoolNodeSchema = z.object({
  node_id: z.string(),
  name: z.string().default(""),
  arch: ArchSchema.default("x86_64"),
  isolation: IsolationSchema.default("trusted_pool"),
  cpu_total: z.number().int().positive(),
  memory_gib_total: z.number().positive(),
  disk_gib_total: z.number().nonnegative().default(0),
  gpu: z.number().int().nonnegative().default(0),
  capabilities: z.array(z.string()).default([]),
  region: z.string().nullish(),
  zone: z.string().nullish(),
  status: PoolNodeStatusSchema.default("online"),
  agent_id: z.string().nullish(),
  last_heartbeat: TimestampSchema.nullish(),
  cpu_allocated: z.number().nonnegative().default(0),
  memory_gib_allocated: z.number().nonnegative().default(0),
  node_image_revision: z.string().nullish(),
});
export type FixedPoolNode = z.infer<typeof FixedPoolNodeSchema>;

export function nodeFreeCpu(node: FixedPoolNode): number {
  return Math.max(0, node.cpu_total - node.cpu_allocated);
}

export function nodeFreeMemoryGib(node: FixedPoolNode): number {
  return Math.max(0, node.memory_gib_total - node.memory_gib_allocated);
}

export function nodeUtilization(node: FixedPoolNode): number {
  return node.cpu_total > 0 ? node.cpu_allocated / node.cpu_total : 1;
}

/** Can this node host a workload of the given shape right now? */
export function nodeHasCapacity(node: FixedPoolNode, cpu: number, memoryGib: number, arch: string): boolean {
  return (
    node.status === "online" &&
    node.arch === arch &&
    nodeFreeCpu(node) >= cpu &&
    nodeFreeMemoryGib(node) >= memoryGib
  );
}

/**
 * Present pool capacity as a ComputeOffer so the scheduler can rank pool and
 * elastic candidates through the same pipeline (§20: congestion-priced, not 0).
 * Precondition: the node has at least 1 free vCPU and > 0 free memory
 * (check with nodeHasCapacity first) — an empty node has no offer.
 */
export function poolNodeToOffer(
  node: FixedPoolNode,
  policy: FixedPoolCostPolicy,
  opts: { region: string; fetchedAt: string },
): ComputeOffer {
  return ComputeOfferSchema.parse({
    offer_id: `pool:${node.node_id}`,
    provider: "fixed_pool",
    account: "",
    region: node.region ?? opts.region,
    zone: node.zone ?? "",
    resource_class: "fixed_pool",
    instance_type: `pool.${node.node_id}`,
    vcpu: nodeFreeCpu(node),
    memory_gib: nodeFreeMemoryGib(node),
    disk_gib: node.disk_gib_total,
    gpu: node.gpu,
    arch: node.arch,
    billing: "fixed",
    price_per_hour: fixedPoolHourlyCost(nodeFreeCpu(node), nodeUtilization(node), policy),
    currency: "CNY",
    isolation: node.isolation,
    protection_seconds: 0,
    notice_seconds: 0,
    capabilities: node.capabilities,
    node_image_revision: node.node_image_revision,
    source: "fixed-pool",
    fetched_at: opts.fetchedAt,
  });
}

export { FixedPoolCostPolicySchema };
export type { FixedPoolCostPolicy };
