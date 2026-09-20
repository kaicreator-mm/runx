/**
 * Hierarchical byte accounting (§10.2 byte accounting + tenant accounting,
 * §10.5 hard network budget, audit trail).
 *
 * External vs internal mapping (documented per MVP decision):
 * - INTERNAL categories: platform, provider_internal, oss, acr — traffic that
 *   stays inside the cloud/VPC fabric (AC3: OSS/ACR are reached via internal
 *   endpoints §10.3, provider-internal traffic is not billed as egress).
 * - Everything else (dependency proxies/mirrors, registered sources,
 *   allowlisted, internet) is accounted as EXTERNAL: dependency-proxy traffic
 *   represents upstream bytes pulled on the tenant's behalf (§10.6), so
 *   counting it against max_external_bytes/max_external_cost is the
 *   conservative choice for billing and hard budgets (§10.5).
 */
import {
  EcfError,
  evaluateNetworkBudget,
  nowIso,
  stableStringify,
  type BudgetVerdict,
  type DestinationCategory,
  type NetworkSpec,
  type NetworkUsage,
  type NetworkReport,
} from "@ecf/contracts";

const GIB = 1024 ** 3;

/** Is traffic in this category internal (not counted against external budgets)? */
export function isInternalCategory(category: DestinationCategory): boolean {
  return (
    category === "platform" ||
    category === "provider_internal" ||
    category === "oss" ||
    category === "acr"
  );
}

/** (tenant, lease, job) accounting scope; any level may be absent. */
export interface AccountScope {
  tenantId?: string;
  leaseId?: string;
  jobId?: string;
}

export interface AuditEntry {
  at: string;
  category: DestinationCategory;
  bytes: number;
  external: boolean;
  cost: number;
  /** Nullable (not optional) so serialize() stays valid JSON — contracts
   * stableStringify renders `undefined` values as the bare token. */
  tenantId: string | null;
  leaseId: string | null;
  jobId: string | null;
  /** Budget verdict computed right after this entry was applied. */
  verdict: BudgetVerdict;
}

export interface ViolationEvent {
  scope: AccountScope;
  scopeKey: string;
  verdict: BudgetVerdict;
  usage: NetworkUsage;
  entry: AuditEntry;
}

export interface RecordOptions extends AccountScope {
  /** Overrides the accountant-wide external cost rate for this record. */
  costPerGib?: number;
}

export interface ByteAccountantOptions extends AccountScope {
  /** Budget spec for verdicts; without it record() returns an allow-all verdict. */
  spec?: NetworkSpec;
  /** Default external traffic cost rate, base currency per GiB. */
  costPerGib?: number;
  /** Injectable clock (ISO strings). */
  now?: () => string;
  /** Audit ring capacity (append-only in-memory, oldest entries dropped). */
  ringSize?: number;
  /** Optional injected audit sink (control plane ships these to durable logs). */
  sink?: (entry: AuditEntry) => void;
}

interface Aggregate {
  external_bytes: number;
  internal_bytes: number;
  estimated_cost: number;
  by_category: Map<string, number>;
  updated_at: string | null;
}

function newAggregate(): Aggregate {
  return { external_bytes: 0, internal_bytes: 0, estimated_cost: 0, by_category: new Map(), updated_at: null };
}

function addTo(agg: Aggregate, category: DestinationCategory, bytes: number, external: boolean, cost: number, at: string): void {
  if (external) {
    agg.external_bytes += bytes;
    agg.estimated_cost += cost;
  } else {
    agg.internal_bytes += bytes;
  }
  agg.by_category.set(category, (agg.by_category.get(category) ?? 0) + bytes);
  agg.updated_at = at;
}

function toUsage(agg: Aggregate, at: string): NetworkUsage {
  const byCategory: Record<string, number> = {};
  for (const key of [...agg.by_category.keys()].sort()) {
    byCategory[key] = agg.by_category.get(key) ?? 0;
  }
  return {
    external_bytes: agg.external_bytes,
    internal_bytes: agg.internal_bytes,
    by_category: byCategory,
    estimated_cost: Number(agg.estimated_cost.toFixed(9)),
    updated_at: agg.updated_at ?? at,
  };
}

/** Most-specific scope key: job > lease > tenant > global. */
export function scopeKeyOf(scope: AccountScope): string {
  if (scope.jobId) return `job:${scope.jobId}`;
  if (scope.leaseId) return `lease:${scope.leaseId}`;
  if (scope.tenantId) return `tenant:${scope.tenantId}`;
  return "global";
}

const ALLOW_ALL_VERDICT: BudgetVerdict = {
  allowed: true,
  action: null,
  reason: null,
  remaining_bytes: null,
  remaining_cost: null,
};

/**
 * Hierarchical ByteAccountant: one instance can serve a whole gateway
 * (per-tenant totals for billing §10.2) or a single job (hard budget §10.5).
 * record() fans every byte out to all applicable scopes (job, lease, tenant,
 * global) and returns the §10.5 budget verdict for the most specific scope.
 */
export class ByteAccountant {
  private readonly defaults: AccountScope;
  private readonly spec: NetworkSpec | null;
  private readonly costPerGib: number;
  private readonly nowFn: () => string;
  private readonly ringSize: number;
  private readonly sink: ((entry: AuditEntry) => void) | null;

  private readonly global: Aggregate = newAggregate();
  private readonly byTenant = new Map<string, Aggregate>();
  private readonly byLease = new Map<string, Aggregate>();
  private readonly byJob = new Map<string, Aggregate>();
  private readonly ring: AuditEntry[] = [];
  private readonly violated = new Set<string>();
  private readonly violationListeners: Array<(event: ViolationEvent) => void> = [];

  constructor(opts?: ByteAccountantOptions) {
    this.defaults = { tenantId: opts?.tenantId, leaseId: opts?.leaseId, jobId: opts?.jobId };
    this.spec = opts?.spec ?? null;
    this.costPerGib = opts?.costPerGib ?? 0;
    this.nowFn = opts?.now ?? nowIso;
    this.ringSize = Math.max(1, opts?.ringSize ?? 1000);
    this.sink = opts?.sink ?? null;
  }

  /**
   * Record transferred bytes. Updates every applicable scope and the audit
   * ring, fires onViolation listeners on the allowed→denied transition and
   * returns the resulting §10.5 budget verdict (allow-all when no spec).
   */
  record(category: DestinationCategory, bytes: number, opts?: RecordOptions): BudgetVerdict {
    if (!Number.isInteger(bytes) || bytes < 0) {
      throw new EcfError("validation", `bytes must be a non-negative integer, got ${bytes}`);
    }
    const scope: AccountScope = {
      tenantId: opts?.tenantId ?? this.defaults.tenantId,
      leaseId: opts?.leaseId ?? this.defaults.leaseId,
      jobId: opts?.jobId ?? this.defaults.jobId,
    };
    const at = this.nowFn();
    const external = !isInternalCategory(category);
    const rate = opts?.costPerGib ?? this.costPerGib;
    const cost = external ? (bytes / GIB) * rate : 0;

    addTo(this.global, category, bytes, external, cost, at);
    if (scope.tenantId !== undefined) {
      addTo(orInit(this.byTenant, scope.tenantId), category, bytes, external, cost, at);
    }
    if (scope.leaseId !== undefined) {
      addTo(orInit(this.byLease, scope.leaseId), category, bytes, external, cost, at);
    }
    if (scope.jobId !== undefined) {
      addTo(orInit(this.byJob, scope.jobId), category, bytes, external, cost, at);
    }

    const usage = this.usage(scope);
    const verdict = this.spec !== null ? evaluateNetworkBudget(this.spec, usage) : { ...ALLOW_ALL_VERDICT };

    const entry: AuditEntry = {
      at,
      category,
      bytes,
      external,
      cost: Number(cost.toFixed(9)),
      tenantId: scope.tenantId ?? null,
      leaseId: scope.leaseId ?? null,
      jobId: scope.jobId ?? null,
      verdict,
    };
    this.ring.push(entry);
    while (this.ring.length > this.ringSize) this.ring.shift();
    this.sink?.(entry);

    if (!verdict.allowed) {
      const key = scopeKeyOf(scope);
      if (!this.violated.has(key)) {
        // Fire exactly on the allowed→denied transition (§10.5 deny/throttle/terminate).
        this.violated.add(key);
        const event: ViolationEvent = { scope, scopeKey: key, verdict, usage, entry };
        for (const listener of this.violationListeners) listener(event);
      }
    }
    return verdict;
  }

  /**
   * NetworkUsage for a scope (string form = jobId). Without a scope returns
   * the global aggregate. Unknown scopes return an empty usage record.
   */
  usage(scope?: AccountScope | string): NetworkUsage {
    const at = this.nowFn();
    const resolved = typeof scope === "string" ? { jobId: scope } : (scope ?? {});
    if (resolved.jobId !== undefined) {
      return toUsage(this.byJob.get(resolved.jobId) ?? newAggregate(), at);
    }
    if (resolved.leaseId !== undefined) {
      return toUsage(this.byLease.get(resolved.leaseId) ?? newAggregate(), at);
    }
    if (resolved.tenantId !== undefined) {
      return toUsage(this.byTenant.get(resolved.tenantId) ?? newAggregate(), at);
    }
    return toUsage(this.global, at);
  }

  /**
   * §10.5 hard budget verdict via contracts `evaluateNetworkBudget`.
   * Uses the constructor spec when none is passed.
   */
  verdict(spec?: NetworkSpec, scope?: AccountScope | string): BudgetVerdict {
    const effective = spec ?? this.spec;
    if (effective === null) {
      throw new EcfError("validation", "no NetworkSpec available for budget verdict");
    }
    const resolvedScope =
      scope ?? { tenantId: this.defaults.tenantId, leaseId: this.defaults.leaseId, jobId: this.defaults.jobId };
    return evaluateNetworkBudget(effective, this.usage(resolvedScope));
  }

  /**
   * Register a §10.5 violation listener (deny/throttle/terminate enforcement
   * hook for the agent / control plane). Returns an unsubscribe function.
   * Listeners fire exactly once per scope crossing (allowed → denied).
   */
  onViolation(listener: (event: ViolationEvent) => void): () => void {
    this.violationListeners.push(listener);
    return () => {
      const idx = this.violationListeners.indexOf(listener);
      if (idx >= 0) this.violationListeners.splice(idx, 1);
    };
  }

  /** Full hierarchical state + audit ring (agent NetworkReport / audit logs). */
  snapshot(): {
    global: NetworkUsage;
    byTenant: Record<string, NetworkUsage>;
    byLease: Record<string, NetworkUsage>;
    byJob: Record<string, NetworkUsage>;
    auditTrail: AuditEntry[];
  } {
    const at = this.nowFn();
    const dump = (map: Map<string, Aggregate>): Record<string, NetworkUsage> => {
      const out: Record<string, NetworkUsage> = {};
      for (const key of [...map.keys()].sort()) {
        out[key] = toUsage(map.get(key) ?? newAggregate(), at);
      }
      return out;
    };
    return {
      global: toUsage(this.global, at),
      byTenant: dump(this.byTenant),
      byLease: dump(this.byLease),
      byJob: dump(this.byJob),
      auditTrail: [...this.ring],
    };
  }

  /** Deterministic JSON of snapshot() for audit transport. */
  serialize(): string {
    return stableStringify(this.snapshot());
  }

  /**
   * Build an agent `NetworkReport` (§11 / agent.ts) from the accounted bytes.
   * Most specific scope wins: jobId → leaseId → tenant → global.
   */
  networkReport(input: { epoch: number; tenantId?: string; leaseId?: string; jobId?: string }): NetworkReport {
    const leaseId = input.leaseId ?? this.defaults.leaseId;
    if (leaseId === undefined) {
      throw new EcfError("validation", "NetworkReport requires a lease_id (agent.ts NetworkReportSchema)");
    }
    const jobId = input.jobId ?? this.defaults.jobId;
    const usage = this.usage(jobId !== undefined ? { jobId } : { leaseId });
    return {
      job_id: jobId ?? null,
      lease_id: leaseId,
      epoch: input.epoch,
      external_bytes: usage.external_bytes,
      internal_bytes: usage.internal_bytes,
      at: this.nowFn(),
    };
  }
}

function orInit(map: Map<string, Aggregate>, key: string): Aggregate {
  let agg = map.get(key);
  if (agg === undefined) {
    agg = newAggregate();
    map.set(key, agg);
  }
  return agg;
}
