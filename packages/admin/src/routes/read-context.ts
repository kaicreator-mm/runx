/**
 * CQ05A (#566): least-authority read-only registrar context for the admin
 * server.
 *
 * Design contract (R-ARCH-ADMIN, binding conditions):
 *
 * 1. `AuthorizedReadPrincipal` is a server-minted opaque authority, NOT a
 *    structural interface. Construction requires a module-private mint token
 *    (unforgeable from outside this module) and every instance is recorded in
 *    a mint registry; capabilities re-verify BOTH `instanceof` and registry
 *    membership at runtime before any upstream call, so a caller-built object
 *    that merely type-checks via cast fails closed. TypeScript typing is
 *    never the sole security gate.
 * 2. The context exposes only finite read-only capabilities over bound read
 *    methods. The raw CpClient / AdminStore / AdminRuntime, arbitrary
 *    endpoints and every mutation handle are never injectable here.
 * 3. Tenant ownership is fail-closed: `listLeases` has no tenant parameter
 *    and `getJob`/`getJobEvidence` are ID-based, so rows with missing or
 *    inconsistent ownership are omitted (lists) or refused (get-by-id,
 *    existence-hiding `null`) — never defaulted to a deployment tenant and
 *    never served speculatively.
 *
 * Minting is the trustee boundary: server closures mint a principal ONLY
 * after `requireRole` succeeded for the actual request. Role/tenant/CSRF
 * ownership, every route and every mutation stay in server.ts — this module
 * registers nothing.
 */
import type { FastifyRequest, FastifyReply } from "fastify";
import { ADMIN_ROLES } from "../users.ts";
import type { AdminRole } from "../users.ts";

export type ReadContextErrorCode = "forged_principal" | "invalid_principal";

/** Typed fail-closed denial of the read context (no upstream call ever made). */
export class ReadContextError extends Error {
  readonly code: ReadContextErrorCode;
  constructor(code: ReadContextErrorCode, message: string) {
    super(message);
    this.name = "ReadContextError";
    this.code = code;
  }
}

/**
 * Opaque server-minted read authority. The constructor requires the
 * module-private mint token; external construction fails closed at runtime.
 */
export class AuthorizedReadPrincipal {
  readonly role: AdminRole;
  readonly tenant: string;

  constructor(token: typeof mintToken, role: AdminRole, tenant: string) {
    if (token !== mintToken) {
      throw new ReadContextError(
        "forged_principal",
        "AuthorizedReadPrincipal is minted by the admin server read context only",
      );
    }
    this.role = role;
    this.tenant = tenant;
    Object.freeze(this); // Runtime immutability, not merely TS readonly
  }
}

const mintToken: unique symbol = Symbol("ecf.admin.AuthorizedReadPrincipal.mint");


/**
 * Finite read-only data source: exactly the bound CP read methods the context
 * may use, supplied by the server composition root. NOT a CpClient — only
 * these four reads exist here.
 */
export interface AdminReadSource {
  listJobs(params: { state?: string; tenant?: string }): Promise<unknown>;
  listLeases(params?: { purpose?: string }): Promise<unknown>;
  getJob(id: string): Promise<unknown>;
  getJobEvidence(id: string): Promise<unknown>;
}

/** Finite read-only capabilities; every one re-verifies the principal first. */
export interface AdminReadCapabilities {
  /** Tenant-scoped job list; ownership-unresolved rows are omitted. */
  listJobs(principal: AuthorizedReadPrincipal, filter?: { state?: string }): Promise<unknown[]>;
  /** Lease list filtered to the principal tenant (listLeases has no tenant param). */
  listLeases(principal: AuthorizedReadPrincipal, filter?: { purpose?: string }): Promise<unknown[]>;
  /** Job by id, or null when ownership is foreign or unresolved (existence-hiding). */
  getJob(principal: AuthorizedReadPrincipal, jobId: string): Promise<unknown | null>;
  /** Evidence by job id after the same ownership proof; null when not provably owned. */
  getJobEvidence(principal: AuthorizedReadPrincipal, jobId: string): Promise<unknown | null>;
}

/**
 * The injected read-only registrar context. `mintAuthorizedReadPrincipal` is
 * the trustee mint — server closures call it only after requireRole succeeds;
 * `reads` is the finite read-only capability set handed to registrars.
 */
export interface AdminReadContext {
  authorizeRequest(request: FastifyRequest, reply: FastifyReply, minRole: AdminRole): AuthorizedReadPrincipal | undefined;
  readonly reads: AdminReadCapabilities;
}

function requireGenuinePrincipal(principal: AuthorizedReadPrincipal, minted: WeakSet<AuthorizedReadPrincipal>): void {
  if (!(principal instanceof AuthorizedReadPrincipal) || !minted.has(principal) || !Object.isFrozen(principal)) {
    throw new ReadContextError(
      "forged_principal",
      "read capability requires a server-minted AuthorizedReadPrincipal",
    );
  }
}

function asRows(value: unknown, key: string): unknown[] {
  if (Array.isArray(value)) return value;
  if (typeof value === "object" && value !== null) {
    const rows = (value as Record<string, unknown>)[key];
    if (Array.isArray(rows)) return rows;
  }
  return [];
}

/**
 * Strict ownership extraction (fail-closed): the row's own tenant must be a
 * non-empty string. Unlike the legacy display feeds there is NO "default"
 * fallback — a row without provable ownership is unowned.
 */
function rowTenant(row: unknown): string | undefined {
  if (typeof row !== "object" || row === null) return undefined;
  const record = row as Record<string, unknown>;
  const spec = record["spec"];
  const specJob =
    typeof spec === "object" && spec !== null
      ? (spec as Record<string, unknown>)["job"]
      : undefined;
  const specTenant =
    typeof specJob === "object" && specJob !== null
      ? (specJob as Record<string, unknown>)["tenant"]
      : undefined;
  const recordTenant = record["tenant"];
  if (specTenant !== undefined && (typeof specTenant !== "string" || specTenant.trim() === "")) return undefined;
  if (recordTenant !== undefined && (typeof recordTenant !== "string" || recordTenant.trim() === "")) return undefined;
  if (specTenant !== undefined && recordTenant !== undefined && specTenant !== recordTenant) return undefined;
  const tenant = specTenant ?? recordTenant;
  return typeof tenant === "string" && tenant !== "" ? tenant : undefined;
}

/** Create the read-only context over finite bound CP reads (server composition root only). */
export function createAdminReadContext(
  source: AdminReadSource,
  serverAuthorize: (request: FastifyRequest, reply: FastifyReply, minRole: AdminRole) => {role: AdminRole; tenant: string} | undefined,
): AdminReadContext {
  if (
    typeof source !== "object" || source === null ||
    typeof source.listJobs !== "function" || typeof source.listLeases !== "function" ||
    typeof source.getJob !== "function" || typeof source.getJobEvidence !== "function" ||
    typeof serverAuthorize !== "function"
  ) throw new ReadContextError("invalid_principal", "finite read source and authenticated server authorizer required");
  const contextMints = new WeakSet<AuthorizedReadPrincipal>();
  const authorizeRequest = (request: FastifyRequest, reply: FastifyReply, minRole: AdminRole): AuthorizedReadPrincipal | undefined => {
    if (!(ADMIN_ROLES as readonly string[]).includes(minRole as string)) throw new ReadContextError("invalid_principal", "unknown required role");
    const actor = serverAuthorize(request, reply, minRole);
    if (actor === undefined) return undefined;
    if (typeof actor !== "object" || actor === null ||
        !(ADMIN_ROLES as readonly string[]).includes(actor.role as string) ||
        typeof actor.tenant !== "string" || actor.tenant.trim() === "")
      throw new ReadContextError("invalid_principal", "invalid authenticated principal");
    const principal = new AuthorizedReadPrincipal(mintToken, actor.role, actor.tenant);
    contextMints.add(principal);
    return principal;
  };
  const ownedRow = async (principal: AuthorizedReadPrincipal, jobId: string): Promise<unknown | null> => {
    const job = await source.getJob(jobId);
    if (job == null) return null;
    const owner = rowTenant(job);
    if (owner === undefined || owner !== principal.tenant) return null;
    return job;
  };

  const reads: AdminReadCapabilities = {
    async listJobs(principal, filter = {}) {
      requireGenuinePrincipal(principal, contextMints);
      const raw = await source.listJobs({
        tenant: principal.tenant,
        ...(filter.state !== undefined ? { state: filter.state } : {}),
      });
      return asRows(raw, "jobs").filter((row) => rowTenant(row) === principal.tenant);
    },
    async listLeases(principal, filter = {}) {
      requireGenuinePrincipal(principal, contextMints);
      // CpClient.listLeases has no tenant parameter: strict post-filter, and
      // ownership-unresolved rows are omitted rather than defaulted.
      const raw = await source.listLeases(filter.purpose !== undefined ? { purpose: filter.purpose } : {});
      return asRows(raw, "leases").filter((row) => rowTenant(row) === principal.tenant);
    },
    async getJob(principal, jobId) {
      requireGenuinePrincipal(principal, contextMints);
      return ownedRow(principal, jobId);
    },
    async getJobEvidence(principal, jobId) {
      requireGenuinePrincipal(principal, contextMints);
      // Ownership proof BEFORE the evidence read: an unresolved or foreign
      // job never triggers the second upstream call.
      const job = await ownedRow(principal, jobId);
      if (job === null) return null;
      return source.getJobEvidence(jobId);
    },
  };

  return { authorizeRequest, reads };
}
