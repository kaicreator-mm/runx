/** Strict CP lease projection for the standalone Admin-Web.
 * This layer never returns foreign-tenant resource identifiers or host details.
 */
export interface LeaseProjection {
  id: string;
  state: string;
  provider: string;
  resourceClass: string;
  region: string | null;
  expiresAt: string | null;
}
type ParseResult =
  | { ok: true; leases: LeaseProjection[] }
  | { ok: false; code: "invalid_cp_response" | "unverified_lease_tenant" };

export function projectTenantLeases(raw: unknown, tenant: string): ParseResult {
  if (typeof tenant !== "string" || tenant.length === 0) return { ok:false,code:"unverified_lease_tenant" };
  const rows = Array.isArray(raw) ? raw
    : raw !== null && typeof raw === "object" && Array.isArray((raw as {leases?: unknown}).leases)
      ? (raw as {leases: unknown[]}).leases : null;
  if (rows === null) return { ok:false,code:"invalid_cp_response" };
  const leases: LeaseProjection[] = [];
  for (const value of rows) {
    if (!value || typeof value !== "object" || Array.isArray(value))
      return { ok:false,code:"invalid_cp_response" };
    const lease = value as Record<string,unknown>;
    // A row without a verified owner cannot be safely filtered; reject whole feed.
    if (typeof lease.tenant !== "string" || !lease.tenant)
      return { ok:false,code:"unverified_lease_tenant" };
    if (lease.tenant !== tenant) continue;
    if (typeof lease.lease_id !== "string" || !lease.lease_id ||
      typeof lease.state !== "string" || !lease.state ||
      typeof lease.provider !== "string" || !lease.provider ||
      typeof lease.resource_class !== "string" || !lease.resource_class) {
      return { ok:false,code:"invalid_cp_response" };
    }
    const region = lease.region == null ? null : typeof lease.region === "string" ? lease.region : undefined;
    const expiresAt = lease.expires_at == null ? null : typeof lease.expires_at === "string" ? lease.expires_at : undefined;
    if (region === undefined || expiresAt === undefined) return { ok:false,code:"invalid_cp_response" };
    leases.push({
      id:lease.lease_id,state:lease.state,provider:lease.provider,
      resourceClass:lease.resource_class,region,expiresAt,
    });
  }
  return {ok:true,leases};
}
