/**
 * LeaseManager — ComputeLease lifecycle (§7.3, §17).
 *
 * §17.1 write-ahead: the lease row exists and is Acquiring BEFORE the provider
 * API is called. §17.3 fencing: epoch bumps invalidate stale agents. §17.4
 * deadman: renewDue extends provider TTLs; unsupported providers fall back to
 * local_reaper bookkeeping owned by the sweeper. §17.6/AC8: release treats
 * not_found as success and repeated releases stay successful.
 */
import {
  EcfError,
  canAutoRetry,
  canTransitionJob,
  canTransitionLease,
  leaseAcquireToken,
  newId,
  releaseSucceeded,
} from "@ecf/contracts";
import type {
  AcquireResult,
  Billing,
  ComputeOffer,
  Enforcement,
  Isolation,
  LaunchSpec,
  LeaseEngine,
  LeaseState,
  NodeImageRevisionRef,
  ObserveResult,
  ReleaseResult,
  ResourceClass,
  Timestamp,
} from "@ecf/contracts";
import { addSeconds, defaultClock, secondsBetween } from "./config.ts";
import type { Clock } from "./config.ts";
import type { JobService } from "./jobs.ts";
import type { LeaseFilter, LeaseRecord, Store } from "./store/sqlite.ts";

export interface CreateLeaseInput {
  provider: string;
  account?: string;
  resource_class?: ResourceClass;
  isolation?: Isolation;
  enforcement?: Enforcement;
  billing?: Billing;
  interruptible?: boolean;
  ttl_seconds?: number;
  tenant?: string;
  offer?: ComputeOffer | null;
  node_image?: NodeImageRevisionRef | null;
  idempotency_key?: string;
  region?: string | null;
  zone?: string | null;
  resource_id?: string | null;
  /** What the lease serves: "job" (default) or "woodpecker" agent (§14). */
  purpose?: string;
}

export interface LeaseManagerConfig {
  deployment: string;
  leaseTtlSeconds?: number;
  renewLeadSeconds?: number;
  retryOnInterrupt?: boolean;
}

export interface LeaseManagerDeps {
  store: Store;
  engine: LeaseEngine;
  jobs?: JobService;
  clock?: Clock;
  config: LeaseManagerConfig;
}

export interface RenewSummary {
  renewed: string[];
  unsupported: string[];
  failed: string[];
  lost: string[];
}

export interface ObserveSummary {
  observed: number;
  lost: string[];
  interrupted: string[];
  errors: string[];
}

export class LeaseManager {
  private readonly store: Store;
  private readonly engine: LeaseEngine;
  private readonly jobs: JobService | undefined;
  private readonly clock: Clock;
  private readonly config: LeaseManagerConfig;

  constructor(deps: LeaseManagerDeps) {
    this.store = deps.store;
    this.engine = deps.engine;
    this.jobs = deps.jobs;
    this.clock = deps.clock ?? defaultClock;
    this.config = deps.config;
  }

  /**
   * §17.1 write-ahead lease: persisted as Requested with epoch 1 before any
   * provider call. The deterministic acquire token (leaseAcquireToken) keeps
   * retries from creating duplicate instances (AC8).
   */
  createWriteAhead(input: CreateLeaseInput): LeaseRecord {
    const now = this.clock();
    const ttl = input.ttl_seconds ?? this.config.leaseTtlSeconds ?? 3_600;
    const leaseId = newId("lease");
    const lease: LeaseRecord = {
      lease_id: leaseId,
      tenant: input.tenant ?? "default",
      epoch: 1,
      provider: input.provider,
      account: input.account ?? input.offer?.account ?? "",
      resource_class: input.resource_class ?? "elastic",
      resource_id: input.resource_id ?? null,
      region: input.region ?? input.offer?.region ?? null,
      zone: input.zone ?? (input.offer?.zone || null),
      failure_domain: null,
      isolation: input.isolation ?? "vm",
      enforcement: input.enforcement ?? "both",
      billing: input.billing ?? input.offer?.billing ?? "spot",
      state: "Requested",
      expires_at: addSeconds(now, ttl),
      idle_until: null,
      interruptible: input.interruptible ?? true,
      idempotency_key: input.idempotency_key ?? `lease:${leaseId}`,
      node_image: input.node_image ?? null,
      offer: input.offer ?? null,
      created_at: now,
      updated_at: now,
      last_error: null,
      ttl_seconds: ttl,
      deployment: this.config.deployment,
      purpose: input.purpose ?? "job",
    };
    this.store.insertLease(lease);
    return lease;
  }

  /** The deterministic provider client token for this lease (§17.1). */
  acquireToken(leaseId: string): string {
    return leaseAcquireToken(this.get(leaseId));
  }

  get(leaseId: string): LeaseRecord {
    const lease = this.store.getLease(leaseId);
    if (!lease) throw new EcfError("not_found", `lease not found: ${leaseId}`);
    return lease;
  }

  maybeGet(leaseId: string | null | undefined): LeaseRecord | undefined {
    if (!leaseId) return undefined;
    return this.store.getLease(leaseId);
  }

  list(filter: LeaseFilter = {}): LeaseRecord[] {
    return this.store.listLeases(filter);
  }

  /**
   * Acquire the resource for a write-ahead lease. The Requested→Acquiring
   * transition is persisted BEFORE engine.acquire runs (§17.1), so a crashed
   * control plane still leaves evidence of the attempt for the sweeper.
   */
  async acquire(leaseId: string, spec: LaunchSpec): Promise<AcquireResult> {
    const lease = this.get(leaseId);
    if (lease.state !== "Requested") {
      throw new EcfError("conflict", `acquire requires Requested lease, got ${lease.state}`, { lease_id: leaseId });
    }
    this.store.updateLease(leaseId, { state: "Acquiring" }, this.clock());
    return this.acquireFromAcquiring(this.get(leaseId), spec);
  }

  /**
   * ALLOC001 restart path: retry the SAME durable provider effect after a
   * process crash left the write-ahead lease in Acquiring. The lease id/epoch
   * (and therefore leaseAcquireToken) are preserved; no second lease row is
   * minted. Ordinary callers still use acquire(), whose Requested-only guard is
   * intentionally unchanged.
   */
  async resumeAcquire(leaseId: string, spec: LaunchSpec): Promise<AcquireResult> {
    const lease = this.get(leaseId);
    if (lease.state !== "Acquiring") {
      throw new EcfError("conflict", `resumeAcquire requires Acquiring lease, got ${lease.state}`, { lease_id: leaseId });
    }
    return this.acquireFromAcquiring(lease, spec);
  }

  private async acquireFromAcquiring(acquiring: LeaseRecord, spec: LaunchSpec): Promise<AcquireResult> {
    const leaseId = acquiring.lease_id;
    let result: AcquireResult;
    try {
      result = await this.engine.acquire(acquiring, spec);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.store.updateLease(leaseId, { state: "Failed", last_error: message }, this.clock());
      return { status: "failed", message };
    }

    const now = this.clock();
    switch (result.status) {
      case "acquired":
      case "already_exists": {
        // already_exists = provider deduped via the deterministic token (AC8).
        this.store.updateLease(
          leaseId,
          {
            state: "Bound",
            resource_id: result.resource_id ?? null,
            region: spec.region,
            zone: spec.zone ?? acquiring.zone,
            expires_at: result.expires_at ?? addSeconds(now, acquiring.ttl_seconds),
            last_error: null,
          },
          now,
        );
        break;
      }
      case "retry_later":
        // Stay Acquiring and surface the reason; a later tick can retry.
        this.store.updateLease(leaseId, { last_error: result.message ?? "provider asked to retry later" }, now);
        break;
      case "failed":
        this.store.updateLease(leaseId, { state: "Failed", last_error: result.message ?? "acquire failed" }, now);
        break;
    }
    return result;
  }

  /**
   * Bind a fixed-pool lease without any provider call (§8.1: the pool belongs
   * to the control plane — there is no external API to acquire). Walks the
   * §7.3 edges Requested→Acquiring→Bound so guards stay intact.
   */
  bindFixedPool(leaseId: string, opts: { resource_id: string; region?: string | null; zone?: string | null; expires_at?: Timestamp }): LeaseRecord {
    const lease = this.get(leaseId);
    if (lease.resource_class !== "fixed_pool") {
      throw new EcfError("conflict", `bindFixedPool requires a fixed_pool lease, got ${lease.resource_class}`, { lease_id: leaseId });
    }
    if (lease.state !== "Requested") {
      throw new EcfError("conflict", `bindFixedPool requires a Requested lease, got ${lease.state}`, { lease_id: leaseId });
    }
    const now = this.clock();
    this.store.updateLease(leaseId, { state: "Acquiring" }, now);
    const bound = this.store.updateLease(
      leaseId,
      {
        state: "Bound",
        resource_id: opts.resource_id,
        region: opts.region ?? lease.region,
        zone: opts.zone ?? lease.zone,
        expires_at: opts.expires_at ?? addSeconds(now, lease.ttl_seconds),
        last_error: null,
      },
      now,
    );
    if (!bound) throw new EcfError("internal", `lease vanished: ${leaseId}`);
    return bound;
  }

  /** First valid agent heartbeat: Bound→Active (§7.3). */
  markActive(leaseId: string, agentId: string, at?: Timestamp): LeaseRecord {    const now = at ?? this.clock();
    const lease = this.get(leaseId);
    if (lease.state === "Bound") {
      const updated = this.store.updateLease(leaseId, { state: "Active" }, now);
      if (!updated) throw new EcfError("internal", `lease vanished: ${leaseId}`);
      this.store.upsertAgent({
        agent_id: agentId,
        lease_id: leaseId,
        epoch: updated.epoch,
        token_hash: null,
        last_seen: now,
        state: "idle",
      });
      return updated;
    }
    this.store.upsertAgent({
      agent_id: agentId,
      lease_id: leaseId,
      epoch: lease.epoch,
      token_hash: null,
      last_seen: now,
      state: "idle",
    });
    return lease;
  }

  /**
   * §17.4 deadman switch: extend leases whose expiry is within the renew lead.
   * Providers without TTL support flip to local_reaper enforcement — the
   * bookkeeping expiry is extended anyway so the sweeper owns reclamation.
   */
  async renewDue(now?: Timestamp): Promise<RenewSummary> {
    const at = now ?? this.clock();
    const leadSeconds = this.config.renewLeadSeconds ?? 600;
    const summary: RenewSummary = { renewed: [], unsupported: [], failed: [], lost: [] };
    const candidates = this.store
      .listLeases({ states: ["Bound", "Active"] })
      .filter((l) => secondsBetween(at, l.expires_at) < leadSeconds);

    for (const lease of candidates) {
      const newExpiry = addSeconds(at, lease.ttl_seconds);
      if (lease.enforcement === "local_reaper") {
        // No provider deadman to renew; bookkeeping only.
        this.store.updateLease(lease.lease_id, { expires_at: newExpiry }, at);
        summary.renewed.push(lease.lease_id);
        continue;
      }
      let result;
      try {
        result = await this.engine.renew(lease, newExpiry);
      } catch (err) {
        this.store.updateLease(lease.lease_id, { last_error: err instanceof Error ? err.message : String(err) }, at);
        summary.failed.push(lease.lease_id);
        continue;
      }
      switch (result.status) {
        case "renewed":
          this.store.updateLease(lease.lease_id, { expires_at: result.expires_at ?? newExpiry, last_error: null }, at);
          summary.renewed.push(lease.lease_id);
          break;
        case "unsupported":
          // §17.4: provider has no TTL — sweeper/local reaper takes over.
          this.store.updateLease(
            lease.lease_id,
            { enforcement: "local_reaper", expires_at: newExpiry, last_error: result.message ?? "renew unsupported; local_reaper owns expiry" },
            at,
          );
          summary.unsupported.push(lease.lease_id);
          break;
        case "not_found":
          this.markGone(lease, "resource not found at renew", at);
          summary.lost.push(lease.lease_id);
          break;
        case "failed":
          this.store.updateLease(lease.lease_id, { last_error: result.message ?? "renew failed" }, at);
          summary.failed.push(lease.lease_id);
          break;
      }
    }
    return summary;
  }

  /**
   * Observe all Bound/Active leases and reconcile provider truth (P6):
   * not_found/stopped → Lost, interrupt_scheduled/interrupted → Interrupted
   * (§17.4). Attached jobs follow §8.4: external side effects never auto-retry;
   * none/idempotent may requeue with attempt+1 when policy allows.
   */
  async observeAll(now?: Timestamp): Promise<ObserveSummary> {
    const at = now ?? this.clock();
    const summary: ObserveSummary = { observed: 0, lost: [], interrupted: [], errors: [] };
    const leases = this.store.listLeases({ states: ["Bound", "Active"] });
    for (const lease of leases) {
      let result: ObserveResult;
      try {
        result = await this.engine.observe(lease);
      } catch (err) {
        summary.errors.push(`${lease.lease_id}: ${err instanceof Error ? err.message : String(err)}`);
        continue;
      }
      summary.observed += 1;
      switch (result.status) {
        case "not_found":
        case "stopped":
          this.markGone(lease, `observed ${result.status}${result.message ? `: ${result.message}` : ""}`, at);
          summary.lost.push(lease.lease_id);
          break;
        case "interrupt_scheduled":
        case "interrupted": {
          const wasActive = lease.state === "Active";
          if (wasActive && canTransitionLease(lease.state, "Interrupted")) {
            this.store.updateLease(
              lease.lease_id,
              { state: "Interrupted", last_error: result.message ?? result.status, idle_until: null },
              at,
            );
          } else {
            // Contracts have no Bound→Interrupted edge; park as Failed with reason.
            this.store.updateLease(lease.lease_id, { state: "Failed", last_error: `${result.status}: ${result.message ?? ""}` }, at);
          }
          this.handleAttachedJobs(lease.lease_id, result.status === "interrupt_scheduled" ? "interrupt scheduled" : "interrupted", at);
          summary.interrupted.push(lease.lease_id);
          break;
        }
        case "starting":
        case "running":
        case "unknown":
          // Healthy (or transient): nothing to reconcile; Active comes from heartbeats.
          break;
      }
    }
    return summary;
  }

  /**
   * Release a lease (§17.6). Idempotent: already-Released leases report
   * not_found-as-success; provider not_found counts as released (AC8).
   * Fixed-pool leases have no provider resource and finalize locally.
   */
  async release(leaseId: string): Promise<ReleaseResult> {
    const lease = this.get(leaseId);
    if (lease.state === "Released") {
      return { status: "not_found", message: "lease already released" };
    }
    const now = this.clock();
    if (lease.state !== "Releasing") {
      if (!canTransitionLease(lease.state, "Releasing")) {
        // Requested/Acquiring cannot go Releasing directly (§7.3): park as Failed first.
        this.store.updateLease(leaseId, { state: "Failed", last_error: "released before binding" }, now);
      }
      this.store.updateLease(leaseId, { state: "Releasing" }, now);
    }
    if (lease.resource_class === "fixed_pool") {
      this.store.updateLease(leaseId, { state: "Released", last_error: null }, now);
      // N002 F1: released lease → no live gate bindings may survive it.
      this.store.markLeaseEnforcementBindingsStale(leaseId, "lease released", now);
      return { status: "released", message: "fixed pool lease closed" };
    }
    const releasing = this.get(leaseId);
    let result: ReleaseResult;
    try {
      result = await this.engine.release(releasing);
    } catch (err) {
      result = { status: "failed", message: err instanceof Error ? err.message : String(err) };
    }
    if (releaseSucceeded(result)) {
      this.store.updateLease(leaseId, { state: "Released", last_error: null }, this.clock());
      // N002 F1: released lease → no live gate bindings may survive it.
      this.store.markLeaseEnforcementBindingsStale(leaseId, "lease released", this.clock());
    } else {
      this.store.updateLease(leaseId, { last_error: result.message ?? "release failed" }, this.clock());
    }
    return result;
  }

  /** §17.3 fencing: bumping the epoch invalidates every older agent token. */
  bumpEpoch(leaseId: string): LeaseRecord {
    const lease = this.get(leaseId);
    const updated = this.store.updateLease(leaseId, { epoch: lease.epoch + 1 }, this.clock());
    if (!updated) throw new EcfError("internal", `lease vanished: ${leaseId}`);
    return updated;
  }

  setIdleUntil(leaseId: string, idleUntil: Timestamp | null): LeaseRecord {
    const updated = this.store.updateLease(leaseId, { idle_until: idleUntil }, this.clock());
    if (!updated) throw new EcfError("not_found", `lease not found: ${leaseId}`);
    return updated;
  }

  // -- internals ---------------------------------------------------------------

  private markGone(lease: LeaseRecord, reason: string, at: Timestamp): void {
    // Active→Lost is legal; Bound→Lost is not (contracts) → park as Failed.
    const toState: LeaseState = canTransitionLease(lease.state, "Lost") ? "Lost" : "Failed";
    this.store.updateLease(lease.lease_id, { state: toState, last_error: reason }, at);
    this.handleAttachedJobs(lease.lease_id, reason, at);
  }

  /**
   * Reconcile jobs attached to a lease that went away (Lost/Interrupted).
   * §8.4: external side effects → terminal Interrupted, never auto-repeated;
   * none/idempotent → requeue attempt+1 (a fresh lease will be placed).
   */
  private handleAttachedJobs(leaseId: string, reason: string, at: Timestamp): void {
    if (!this.jobs) return;
    const attached = this.store.listJobsByLease(leaseId);
    for (const job of attached) {
      if (["Completed", "Failed", "Interrupted", "Cancelled"].includes(job.state)) continue;
      const retryable = canAutoRetry(job.spec) && (this.config.retryOnInterrupt ?? true);
      if (retryable) {
        this.jobs.requeueForRetry(job.job_id, { notBefore: at, reason: `lease ${leaseId}: ${reason}` });
        continue;
      }
      const result = {
        state: "Interrupted" as const,
        exit_code: null,
        message: `lease ${leaseId}: ${reason}`,
        artifacts: [],
        attempts: job.attempt,
        finished_at: at,
      };
      if (canTransitionJob(job.state, "Interrupted")) {
        this.jobs.transition(job.job_id, "Interrupted", { result, lease_id: null });
      } else {
        this.jobs.transition(job.job_id, "Failed", { result: { ...result, state: "Failed" }, lease_id: null });
      }
    }
  }
}
