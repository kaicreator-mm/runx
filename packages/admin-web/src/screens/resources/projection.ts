/**
 * SEP04-A (#728) — resource screen view-model projections (pure, DOM-free).
 *
 * Truthfulness rules: a null/absent field renders as "未知", never as 0, "—"
 * presented as healthy, or an invented default. Terminal leases keep their
 * real state label; action availability is a presentation hint only — the
 * server re-authorizes every mutation.
 */
import type {
  AdminRole,
  ResourceLeaseRow,
  ResourceNodeRow,
  ResourcePlaneEvidence,
  ResourceTopology,
} from "./types.js";

export const UNKNOWN = "未知";

export function known(value: string | null): string {
  return value === null || value === "" ? UNKNOWN : value;
}

export interface LeaseTableRow {
  id: string;
  state: string;
  provider: string;
  resourceClass: string;
  region: string;
  resourceId: string;
  purpose: string;
  expiresAt: string;
  price: string;
}

export function leaseTableRow(lease: ResourceLeaseRow): LeaseTableRow {
  const price = lease.offer && lease.offer.pricePerHour !== null
    ? `${lease.offer.pricePerHour.toFixed(4)} ${known(lease.offer.currency)}/h`
    : UNKNOWN;
  return {
    id: lease.id,
    state: lease.state,
    provider: lease.provider,
    resourceClass: lease.resourceClass,
    region: known(lease.region),
    resourceId: known(lease.resourceId),
    purpose: known(lease.purpose),
    expiresAt: known(lease.expiresAt),
    price,
  };
}

export interface LeaseActionHints {
  canRelease: boolean;
  canWebSsh: boolean;
  canSshOpen: boolean;
}

/** Presentation hints derived from the projected row; the server re-checks. */
export function leaseActionHints(lease: ResourceLeaseRow, role: AdminRole): LeaseActionHints {
  return {
    canRelease: role !== "viewer" && !lease.terminal,
    canWebSsh: role !== "viewer" && !lease.terminal && lease.resourceId !== null,
    canSshOpen: role === "admin" && !lease.terminal && lease.resourceId !== null,
  };
}

export interface NodeTableRow {
  id: string;
  status: string;
  cpu: string;
  memoryGiB: string;
  arch: string;
  region: string;
  lastHeartbeat: string;
}

export function nodeTableRow(node: ResourceNodeRow): NodeTableRow {
  return {
    id: node.id,
    status: node.status,
    cpu: `${node.cpuAllocated}/${node.cpuTotal}`,
    memoryGiB: `${node.memoryAllocatedGiB}/${node.memoryGiB}`,
    arch: known(node.arch),
    region: known(node.region),
    lastHeartbeat: known(node.lastHeartbeat),
  };
}

export interface TopologySummaryEntry { label: string; value: string }

function countMap(map: Record<string, number>): string {
  const entries = Object.entries(map);
  return entries.length === 0 ? "无记录" : entries.map(([k, v]) => `${k}: ${v}`).join(" · ");
}

export function topologySummary(topology: ResourceTopology): TopologySummaryEntry[] {
  return [
    { label: "租约总数", value: String(topology.leases.total) },
    { label: "活跃租约", value: String(topology.leases.active) },
    { label: "已终结租约", value: String(topology.leases.terminal) },
    { label: "按状态", value: countMap(topology.leases.byState) },
    { label: "按云厂商", value: countMap(topology.leases.byProvider) },
    { label: "CI 执行器（Woodpecker 用途）", value: String(topology.leases.woodpeckerExecutors) },
    { label: "固定池节点", value: String(topology.poolNodes.total) },
    { label: "节点按状态", value: countMap(topology.poolNodes.byStatus) },
  ];
}

export function topologyProvenance(topology: ResourceTopology): string {
  return topology.provenance
    .map((p) => `${p.source}${p.tenantPinned ? "（租户钉死）" : "（部署级）"} @ ${p.at}`)
    .join("；");
}

/**
 * A network/storage plane renders as UNKNOWN when the server holds no
 * authoritative feed. There is deliberately no "healthy/configured/zero"
 * branch: those words may only come from real evidence, which this plane
 * by definition does not have here.
 */
export function planeView(plane: ResourcePlaneEvidence): { title: string; status: string; detail: string } {
  return {
    title: plane.plane === "network" ? "网络" : "存储",
    status: plane.status === "unknown" ? "未知（无权威数据源）" : plane.status,
    detail: plane.note,
  };
}
