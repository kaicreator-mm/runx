/**
 * SEP04-A (#728) — resource-domain strict projections for the standalone
 * Admin-Web JSON boundary. Pure functions only: no auth, no I/O, no authority.
 *
 * Semantics mirror the existing boundary patterns (services/lease-projection.ts,
 * routes/admin-web-pool.ts): a CP feed row without a verifiable owner fails the
 * WHOLE feed closed (never silently dropped into a healthy-looking empty list),
 * foreign-tenant rows are hidden, and malformed shapes are rejected instead of
 * being coerced into fabricated zero/healthy state.
 */

/** Lease states that no longer own a live instance (mirrors legacy /leases). */
export const TERMINAL_LEASE_STATES: ReadonlySet<string> = new Set(["Released", "Failed", "Lost"]);

export interface ResourceLeaseOffer {
  instanceType: string | null;
  pricePerHour: number | null;
  currency: string | null;
}

export interface ResourceLeaseRow {
  id: string;
  state: string;
  provider: string;
  resourceClass: string;
  region: string | null;
  /** Cloud instance id, null when the CP has not (or no longer) binds one. */
  resourceId: string | null;
  purpose: string | null;
  expiresAt: string | null;
  createdAt: string | null;
  offer: ResourceLeaseOffer | null;
  /** True for Released/Failed/Lost — no release/SSH/WebSSH action may attach. */
  terminal: boolean;
}

export type ResourceLeasesResult =
  | { ok: true; leases: ResourceLeaseRow[] }
  | { ok: false; code: "invalid_cp_response" | "unverified_lease_tenant" };

function optionalString(value: unknown): string | null | undefined {
  if (value === undefined || value === null) return null;
  return typeof value === "string" ? value : undefined;
}

/**
 * Tenant-pinned projection of the CP lease feed. Extended over the baseline
 * lease projection with the fields the resource screens need (instance id,
 * purpose, offer); nothing here is secret — no credentials ever appear.
 */
export function projectResourceLeases(raw: unknown, tenant: string): ResourceLeasesResult {
  if (typeof tenant !== "string" || tenant.length === 0) return { ok: false, code: "unverified_lease_tenant" };
  const rows = Array.isArray(raw) ? raw
    : raw !== null && typeof raw === "object" && Array.isArray((raw as { leases?: unknown }).leases)
      ? (raw as { leases: unknown[] }).leases : null;
  if (rows === null) return { ok: false, code: "invalid_cp_response" };
  const leases: ResourceLeaseRow[] = [];
  for (const value of rows) {
    if (!value || typeof value !== "object" || Array.isArray(value))
      return { ok: false, code: "invalid_cp_response" };
    const lease = value as Record<string, unknown>;
    // Ownerless rows cannot be safely filtered; reject the whole feed.
    if (typeof lease.tenant !== "string" || !lease.tenant)
      return { ok: false, code: "unverified_lease_tenant" };
    if (lease.tenant !== tenant) continue;
    if (typeof lease.lease_id !== "string" || !lease.lease_id ||
        typeof lease.state !== "string" || !lease.state ||
        typeof lease.provider !== "string" || !lease.provider ||
        typeof lease.resource_class !== "string" || !lease.resource_class) {
      return { ok: false, code: "invalid_cp_response" };
    }
    const region = optionalString(lease.region);
    const resourceId = optionalString(lease.resource_id);
    const purpose = optionalString(lease.purpose);
    const expiresAt = optionalString(lease.expires_at);
    const createdAt = optionalString(lease.created_at);
    if (region === undefined || resourceId === undefined || purpose === undefined ||
        expiresAt === undefined || createdAt === undefined) {
      return { ok: false, code: "invalid_cp_response" };
    }
    let offer: ResourceLeaseOffer | null = null;
    if (lease.offer !== undefined && lease.offer !== null) {
      const o = lease.offer;
      if (!o || typeof o !== "object" || Array.isArray(o)) return { ok: false, code: "invalid_cp_response" };
      const instanceType = optionalString((o as Record<string, unknown>).instance_type);
      const currency = optionalString((o as Record<string, unknown>).currency);
      const rawPrice = (o as Record<string, unknown>).price_per_hour;
      const price = rawPrice === undefined || rawPrice === null ? null
        : typeof rawPrice === "number" && Number.isFinite(rawPrice) && rawPrice >= 0 ? rawPrice : undefined;
      if (instanceType === undefined || currency === undefined || price === undefined)
        return { ok: false, code: "invalid_cp_response" };
      offer = { instanceType, pricePerHour: price, currency };
    }
    leases.push({
      id: lease.lease_id, state: lease.state, provider: lease.provider,
      resourceClass: lease.resource_class, region, resourceId, purpose,
      expiresAt, createdAt, offer, terminal: TERMINAL_LEASE_STATES.has(lease.state),
    });
  }
  return { ok: true, leases };
}

/**
 * Compute-plane topology derived ONLY from already-projected authoritative
 * rows (tenant-pinned leases + deployment-fenced pool nodes). Every number in
 * the output is traceable to a provenance entry; nothing is invented. Network
 * and storage planes are represented by the caller through unknownPlaneEvidence
 * because the admin plane holds no authoritative feed for them.
 */
export interface TopologyEvidence {
  source: "control_plane_leases" | "control_plane_pool_nodes";
  tenantPinned: boolean;
  at: string;
}

export interface ResourceTopology {
  generatedAt: string;
  provenance: TopologyEvidence[];
  leases: {
    total: number;
    active: number;
    terminal: number;
    byState: Record<string, number>;
    byProvider: Record<string, number>;
    woodpeckerExecutors: number;
  };
  poolNodes: { total: number; byStatus: Record<string, number> };
}

export function buildResourceTopology(
  leases: readonly ResourceLeaseRow[],
  poolNodes: readonly { id: string; status: string }[],
  at: string,
): ResourceTopology {
  const byState: Record<string, number> = {};
  const byProvider: Record<string, number> = {};
  let active = 0;
  let terminal = 0;
  let woodpeckerExecutors = 0;
  for (const lease of leases) {
    byState[lease.state] = (byState[lease.state] ?? 0) + 1;
    byProvider[lease.provider] = (byProvider[lease.provider] ?? 0) + 1;
    if (lease.terminal) terminal += 1;
    else active += 1;
    if (!lease.terminal && lease.purpose === "woodpecker") woodpeckerExecutors += 1;
  }
  const byStatus: Record<string, number> = {};
  for (const node of poolNodes) byStatus[node.status] = (byStatus[node.status] ?? 0) + 1;
  return {
    generatedAt: at,
    provenance: [
      { source: "control_plane_leases", tenantPinned: true, at },
      { source: "control_plane_pool_nodes", tenantPinned: false, at },
    ],
    leases: { total: leases.length, active, terminal, byState, byProvider, woodpeckerExecutors },
    poolNodes: { total: poolNodes.length, byStatus },
  };
}

export const UNKNOWN_PLANES = ["network", "storage"] as const;
export type UnknownPlane = (typeof UNKNOWN_PLANES)[number];

/**
 * The admin plane owns NO authoritative network/storage feed. The only
 * truthful representation is "unknown" with null evidence — never an empty
 * segment list rendered as "configured/healthy" and never fabricated counts.
 */
export function unknownPlaneEvidence(plane: UnknownPlane, at: string): {
  plane: UnknownPlane;
  status: "unknown";
  evidence: null;
  note: string;
  at: string;
} {
  return {
    plane,
    status: "unknown",
    evidence: null,
    note: "管理端没有该平面的权威数据源；未确认前不展示任何健康、容量或配置结论。",
    at,
  };
}
