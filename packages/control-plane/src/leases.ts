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
  bindWorkerSshToLaunchPlan,
  leaseAcquireToken,
  newId,
  releaseSucceeded,
  isCellNetworkProvider,
  stableStringify,
  validateWorkerSshPublicKey,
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
  Provider,
  WorkerLaunchPlan,
} from "@ecf/contracts";
import { addSeconds, defaultClock, secondsBetween } from "./config.ts";
import type { Clock } from "./config.ts";
import { committedAcquireResourceId, isDefinitiveAcquireError } from "./acquire-recovery.ts";
import type { AgentBootPublisher } from "./agent-boot.ts";
import type { JobService } from "./jobs.ts";
import type { LeaseFilter, LeaseRecord, Store } from "./store/sqlite.ts";
import { compileCellProxyLaunchPlanFromWorkerPlan, parseWorkerLaunchPlanSnapshot } from "./cell-network.ts";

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
  /**
   * M05: optional per-worker SSH admission key. Caller-supplied PUBLIC key
   * line already validated by WorkerOperations; it is bound into the
   * immutable persisted WorkerLaunchPlan (with a recomputed plan revision)
   * BEFORE any provider call, so retries replay the same snapshot.
   */
  ssh?: { authorized_key: string };
}

function freezeWorkerLaunchPlan<T>(value: T): T {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    for (const nested of Object.values(value as unknown as Record<string, unknown>)) {
      freezeWorkerLaunchPlan(nested);
    }
    Object.freeze(value);
  }
  return value;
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
  providers?: readonly Provider[];
  workerLaunchPlanFactory?: (leaseId: string) => WorkerLaunchPlan;
  clock?: Clock;
  config: LeaseManagerConfig;
  /** #830: publish the Cell agent-boot manifest once the provider id is Bound. */
  agentBoot?: AgentBootPublisher;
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
  private readonly providers: readonly Provider[];
  private readonly workerLaunchPlanFactory: ((leaseId: string) => WorkerLaunchPlan) | undefined;
  private readonly clock: Clock;
  private readonly config: LeaseManagerConfig;
  private readonly agentBoot: AgentBootPublisher | undefined;

  constructor(deps: LeaseManagerDeps) {
    this.store = deps.store;
    this.engine = deps.engine;
    this.jobs = deps.jobs;
    this.providers = deps.providers ?? [];
    this.workerLaunchPlanFactory = deps.workerLaunchPlanFactory;
    this.clock = deps.clock ?? defaultClock;
    this.config = deps.config;
    this.agentBoot = deps.agentBoot;
  }

  /**
   * Read-only preview of the trusted effective Cell plan for admission.
   * The placeholder identity is never persisted or used for provider effects;
   * createWriteAhead() builds a fresh immutable plan bound to the real lease id.
   */
  previewWorkerLaunchPlan(): WorkerLaunchPlan | null {
    if (this.workerLaunchPlanFactory == null) return null;
    const previewLeaseId = "lease-worker-preview";
    return freezeWorkerLaunchPlan(
      parseWorkerLaunchPlanSnapshot(this.workerLaunchPlanFactory(previewLeaseId), previewLeaseId),
    );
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
    // Woodpecker workers also consume the immutable Cell bootstrap snapshot.
    // Fixed-pool leases persist it for trusted worker env only; they do not call
    // LeaseManager.acquire and therefore never enter provider SG reconciliation.
    let workerLaunchPlan = this.workerLaunchPlanFactory == null
      ? null
      : freezeWorkerLaunchPlan(parseWorkerLaunchPlanSnapshot(this.workerLaunchPlanFactory(leaseId), leaseId));
    // M05: bind the caller-validated per-worker SSH admission key into the
    // immutable snapshot BEFORE the write-ahead persist. The recomputed plan
    // revision covers the key, so persisted digest, replay comparison and the
    // bootstrap envelope all agree on exactly one admission identity.
    if (input.ssh != null && workerLaunchPlan != null) {
      const key = validateWorkerSshPublicKey(input.ssh.authorized_key);
      if (key == null) {
        throw new EcfError("validation", "worker SSH admission key failed structural validation");
      }
      workerLaunchPlan = freezeWorkerLaunchPlan(bindWorkerSshToLaunchPlan(workerLaunchPlan, key));
    } else if (input.ssh != null && workerLaunchPlan == null) {
      throw new EcfError("validation", "worker SSH admission requires a trusted WorkerLaunchPlan");
    }
    const fixedPool = input.resource_class === "fixed_pool";
    if (input.purpose === "woodpecker" && workerLaunchPlan != null &&
        !workerLaunchPlan.proxies?.some((proxy) => proxy.purpose === "https")) {
      throw new EcfError("validation", "Woodpecker Cell WorkerLaunchPlan requires an HTTPS proxy endpoint for C03 readiness");
    }
    if (workerLaunchPlan != null && !fixedPool && workerLaunchPlan.backend !== input.provider) {
      throw new EcfError("validation", "trusted Cell plan backend conflicts with the selected lease provider");
    }
    const requestedRegion = input.region ?? input.offer?.region ?? null;
    const requestedZone = input.zone ?? (input.offer?.zone || null);
    if (workerLaunchPlan != null &&
        requestedRegion != null && requestedRegion !== workerLaunchPlan.topology.region) {
      throw new EcfError("validation", "trusted Cell plan region conflicts with the selected lease offer");
    }
    if (workerLaunchPlan != null &&
        (requestedZone != null || fixedPool) &&
        requestedZone !== (workerLaunchPlan.topology.zone ?? null)) {
      throw new EcfError("validation", "trusted Cell plan zone conflicts with the selected lease offer");
    }
    const region = requestedRegion ?? workerLaunchPlan?.topology.region ?? null;
    const zone = requestedZone ?? workerLaunchPlan?.topology.zone ?? null;
    const lease: LeaseRecord = {
      lease_id: leaseId,
      tenant: input.tenant ?? "default",
      epoch: 1,
      provider: input.provider,
      account: input.account ?? input.offer?.account ?? "",
      resource_class: input.resource_class ?? "elastic",
      resource_id: input.resource_id ?? null,
      region,
      zone,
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
      cell_id: workerLaunchPlan?.cellId ?? null,
      cell_config_revision: workerLaunchPlan?.configRevision ?? null,
      worker_launch_plan_revision: workerLaunchPlan?.planRevision ?? null,
      worker_launch_plan_digest: workerLaunchPlan?.planRevision ?? null,
      worker_launch_plan: workerLaunchPlan,
    };
    this.store.insertLease(lease);
    return lease;
  }

  /**
   * Bind a worker's selected elastic offer to its already-persisted Requested
   * lease. The request reservation and idempotency identity exist before any
   * asynchronous offer/stock lookup; this synchronous CAS-like operation
   * makes concurrent retries converge on the same immutable placement.
   */
  bindWorkerOfferWithImage(
    leaseId: string,
    input: { offer: ComputeOffer; nodeImage: NodeImageRevisionRef },
  ): LeaseRecord {
    const lease = this.get(leaseId);
    if (lease.purpose !== "worker" || lease.resource_class !== "elastic") {
      throw new EcfError("conflict", "worker offer binding requires an elastic worker-purpose lease");
    }
    const plan = lease.worker_launch_plan;
    const offer = input.offer;
    const billingAllowed = lease.interruptible
      ? offer.billing === "spot" || offer.billing === "on_demand"
      : offer.billing === "on_demand";
    if (plan == null ||
        offer.resource_class !== "elastic" ||
        !billingAllowed ||
        offer.vcpu < plan.resources.cpuCount ||
        offer.memory_gib < plan.resources.memoryGib ||
        offer.arch !== plan.arch ||
        offer.isolation !== "vm" ||
        offer.provider !== plan.backend ||
        offer.provider !== lease.provider ||
        offer.region !== plan.topology.region ||
        (plan.topology.zone != null && offer.zone !== plan.topology.zone)) {
      throw new EcfError("validation", "selected worker offer conflicts with the trusted Cell provider/region/zone or elastic resource class");
    }
    if (input.nodeImage.revision_id.trim() === "" || (input.nodeImage.provider_image_id ?? "").trim() === "") {
      throw new EcfError("validation", "worker offer binding requires a pinned NodeImageRevision reference");
    }
    if (lease.offer != null) {
      const sameOffer = stableStringify(lease.offer) === stableStringify(offer);
      const sameImage = lease.node_image?.revision_id === input.nodeImage.revision_id &&
        lease.node_image?.provider_image_id === input.nodeImage.provider_image_id;
      if (sameOffer && sameImage) return lease;
      throw new EcfError("conflict", "worker lease already has a different immutable offer/image binding");
    }
    if (lease.state !== "Requested") {
      throw new EcfError("conflict", `worker offer binding requires Requested lease, got ${lease.state}`, { lease_id: leaseId });
    }
    if (lease.node_image == null ||
        lease.node_image.revision_id !== input.nodeImage.revision_id ||
        lease.node_image.provider_image_id !== input.nodeImage.provider_image_id) {
      throw new EcfError("conflict", "selected worker image must exactly match the prevalidated write-ahead revision");
    }
    const updated = this.store.updateLease(leaseId, {
      provider: offer.provider,
      account: offer.account,
      billing: offer.billing,
      offer,
      node_image: input.nodeImage,
      region: offer.region,
      zone: offer.zone === "" ? null : offer.zone,
    }, this.clock());
    if (!updated) throw new EcfError("internal", `worker lease vanished while binding offer: ${leaseId}`);
    return updated;
  }

  /**
   * Close a Requested worker lease when admission definitively finds no
   * eligible capacity. A racing acquire wins; this method never overwrites a
   * state that has already advanced to Acquiring/Bound.
   */
  failRequestedBeforeAcquire(leaseId: string, message: string): LeaseRecord {
    if (this.get(leaseId).purpose !== "worker") {
      throw new EcfError("conflict", "only worker-purpose leases can be failed by worker admission");
    }
    const failed = this.patchLeaseIfState(leaseId, ["Requested"], {
      state: "Failed",
      last_error: message.slice(0, 2048),
    });
    return failed ?? this.get(leaseId);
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
   * Launch-material validation happens before any new provider effect. A
   * Requested lease is therefore definitively failed; an Acquiring lease may
   * already have an indeterminate provider effect and must remain recoverable.
   */
  recordLaunchMaterialError(leaseId: string, message: string): void {
    const requested = this.patchLeaseIfState(leaseId, ["Requested"], {
      state: "Failed",
      last_error: `launch material validation failed before provider acquire: ${message}`,
    });
    if (requested) return;
    this.patchLeaseIfState(leaseId, ["Acquiring"], {
      last_error: `launch material validation failed; provider effect remains indeterminate: ${message}`,
    });
  }

  /**
   * Reconcile only the immutable Cell-owned proxy ingress intent before the
   * provider acquire. A proxy-enabled Cell without the optional capability
   * fails closed; no caller can supply or override this plan.
   */
  private async reconcileCellNetworkBeforeAcquire(lease: LeaseRecord): Promise<void> {
    // Fixed-pool networking is pre-provisioned and must never trigger provider
    // SG reconciliation, even if an accidental caller routes it through acquire().
    if (lease.resource_class === "fixed_pool") return;
    if (lease.cell_id == null) return;
    const plan = lease.worker_launch_plan;
    if (plan == null || plan.cellId !== lease.cell_id || plan.leaseId !== lease.lease_id) {
      throw new EcfError("validation", "Cell lease has no valid lease-bound WorkerLaunchPlan snapshot");
    }
    const proxyPlan = compileCellProxyLaunchPlanFromWorkerPlan(plan, lease.lease_id);
    if (proxyPlan == null) return;
    if (plan.backend !== lease.provider) {
      throw new EcfError("validation", "Cell proxy plan provider does not match the write-ahead lease");
    }
    const matches = this.providers.filter((provider) =>
      provider.name === lease.provider && (lease.account === "" || provider.account === lease.account));
    const cellNetworkProvider = matches[0];
    if (matches.length !== 1 || cellNetworkProvider == null || !isCellNetworkProvider(cellNetworkProvider)) {
      throw new EcfError("validation", "proxy-enabled Cell requires exactly one provider with CellNetworkProvider capability");
    }
    const regionId = plan.topology.region;
    const vpcId = plan.topology.vpcId;
    const securityGroupId = proxyPlan.sgPlan.securityGroupId;
    if (!regionId || !vpcId || !securityGroupId) {
      throw new EcfError("validation", "proxy-enabled Cell snapshot is missing region/VPC/security-group identity");
    }
    const diff = await cellNetworkProvider.reconcileCellSecurityGroupIngress({
      regionId,
      vpcId,
      deployment: lease.deployment,
      securityGroupId,
      cellId: plan.cellId,
      plan: proxyPlan.sgPlan,
    });
    if (diff.marker !== `ecf-cell-proxy:${plan.cellId}` ||
        !Array.isArray(diff.authorize) || !Array.isArray(diff.revoke)) {
      throw new EcfError("validation", "CellNetworkProvider returned malformed or wrong-owner reconcile evidence");
    }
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
    try {
      await this.reconcileCellNetworkBeforeAcquire(acquiring);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (isDefinitiveAcquireError(err)) {
        this.patchLeaseIfState(leaseId, ["Acquiring"], {
          state: "Failed",
          last_error: `Cell network reconciliation failed before provider acquire: ${message}`,
        });
        return { status: "failed", message };
      }
      this.patchLeaseIfState(leaseId, ["Acquiring"], {
        last_error: `Cell network reconciliation outcome unknown: ${message}`,
      });
      return { status: "retry_later", message };
    }

    let result: AcquireResult;
    try {
      result = await this.engine.acquire(acquiring, spec);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (isDefinitiveAcquireError(err)) {
        // Caller/config validation — no provider call was attempted: definitive.
        this.patchLeaseIfState(leaseId, ["Acquiring"], { state: "Failed", last_error: message });
        return { status: "failed", message };
      }
      // F-C04: transport/response loss is INDETERMINATE — the provider effect
      // may exist. The lease stays Acquiring (recoverable); resumeAcquire
      // retries the SAME durable token, so no second effect is possible.
      this.patchLeaseIfState(leaseId, ["Acquiring"], { last_error: `indeterminate acquire outcome: ${message}` });
      return { status: "retry_later", message };
    }

    const now = this.clock();
    const committedId = committedAcquireResourceId(result);
    if (committedId !== null) {
      // acquired/already_exists WITH the exact owned resource id (AC8: the
      // provider deduped via the deterministic token). Expected-state guard:
      // a lease that left Acquiring mid-flight is never overwritten.
      this.patchLeaseIfState(
        leaseId,
        ["Acquiring"],
        {
          state: "Bound",
          resource_id: committedId,
          region: spec.region,
          zone: spec.zone ?? acquiring.zone,
          expires_at: result.expires_at ?? addSeconds(now, acquiring.ttl_seconds),
          last_error: null,
        },
      );
      // #830: the provider id is persistently Bound — publish the Cell
      // agent-boot manifest for this exact instance (idempotent; covers the
      // delayed Acquiring reconciliation path too, which re-enters here).
      // A publish failure keeps the lease Bound and records the traceable
      // error: the guest fails closed on its own boot budget without it.
      this.publishAgentBootForBoundLease(leaseId, committedId);
      return result;
    }
    if (result.status === "acquired" || result.status === "already_exists") {
      // F-C03/F-C04: resource-ID-less success is unrepresentable — never bind.
      // Indeterminate: the effect may exist; stay Acquiring and recoverable.
      const message = result.message ?? "provider reported acquire success without a resource id";
      this.patchLeaseIfState(leaseId, ["Acquiring"], { last_error: `indeterminate acquire outcome: ${message}` });
      return { status: "retry_later", message };
    }
    switch (result.status) {
      case "retry_later":
        // Stay Acquiring and surface the reason; a later tick can retry.
        this.patchLeaseIfState(leaseId, ["Acquiring"], { last_error: result.message ?? "provider asked to retry later" });
        break;
      case "failed":
        this.patchLeaseIfState(leaseId, ["Acquiring"], { state: "Failed", last_error: result.message ?? "acquire failed" });
        break;
    }
    return result;
  }

  /**
   * #830: publish `/cell/agent-boot/<instance_id>.json` for an image-pinned
   * Bound lease. Never moves lease state and never throws into the acquire
   * path — the binding is already durable; every failure (including store
   * hiccups in the error recorder itself) is contained here.
   */
  private publishAgentBootForBoundLease(leaseId: string, instanceId: string): void {
    if (this.agentBoot == null) return;
    try {
      const lease = this.maybeGet(leaseId);
      if (lease == null || lease.node_image == null) return;
      // M05: the per-request PUBLIC management key was frozen into the
      // persisted WorkerLaunchPlan BEFORE acquire — the manifest installs
      // exactly that key for this instance (never a request-time value).
      const planSshKey = (lease.worker_launch_plan as { ssh?: { authorized_key?: unknown } } | null | undefined)
        ?.ssh?.authorized_key;
      const outcome = this.agentBoot.publish({
        instanceId,
        leaseId,
        nodeImageRevisionId: lease.node_image.revision_id,
        epoch: lease.epoch,
        ...(lease.purpose != null ? { purpose: lease.purpose } : {}),
        ...(typeof planSshKey === "string" && planSshKey !== "" ? { sshPublicKey: planSshKey } : {}),
      });
      if (!outcome.published) {
        this.patchLeaseIfState(leaseId, ["Bound", "Active"], {
          last_error: `agent-boot manifest not published: ${outcome.message}`,
        });
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      try {
        this.patchLeaseIfState(leaseId, ["Bound", "Active"], {
          last_error: `agent-boot manifest publish failed: ${message}`,
        });
      } catch {
        // the binding is durable; observability must never break acquire
      }
    }
  }

  /**
   * Bind a fixed-pool lease without any provider call (§8.1: the pool belongs
   * to the control plane — there is no external API to acquire). Walks the
   * §7.3 edges Requested→Acquiring→Bound so guards stay intact.
   *
   * #830: fixed-pool binds intentionally publish NO agent-boot manifest —
   * pool machines are provisioned by the operator and boot the node agent
   * through the legacy user-data path, not the #825 manifest image entry.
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
        this.patchLeaseIfState(lease.lease_id, ["Bound", "Active"], { last_error: err instanceof Error ? err.message : String(err) });
        summary.failed.push(lease.lease_id);
        continue;
      }
      // F-C07: the state may have moved while renew was in flight — only a
      // still-live lease bookkeeping-writes, never a terminal one.
      if (!LeaseManager.isLiveState(this.maybeGet(lease.lease_id)?.state ?? "Released")) continue;
      switch (result.status) {
        case "renewed":
          this.patchLeaseIfState(lease.lease_id, ["Bound", "Active"], { expires_at: result.expires_at ?? newExpiry, last_error: null });
          summary.renewed.push(lease.lease_id);
          break;
        case "unsupported":
          // §17.4: provider has no TTL — sweeper/local reaper takes over.
          this.patchLeaseIfState(
            lease.lease_id,
            ["Bound", "Active"],
            { enforcement: "local_reaper", expires_at: newExpiry, last_error: result.message ?? "renew unsupported; local_reaper owns expiry" },
          );
          summary.unsupported.push(lease.lease_id);
          break;
        case "not_found":
          if (this.markGone(lease, "resource not found at renew", at)) summary.lost.push(lease.lease_id);
          break;
        case "failed":
          this.patchLeaseIfState(lease.lease_id, ["Bound", "Active"], { last_error: result.message ?? "renew failed" });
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
          if (this.markGone(lease, `observed ${result.status}${result.message ? `: ${result.message}` : ""}`, at)) {
            summary.lost.push(lease.lease_id);
          }
          break;
        case "interrupt_scheduled":
        case "interrupted": {
          // F-C07: re-read before writing — a lease released while the observe
          // was in flight stays Released (terminal invariants hold).
          const current = this.store.getLease(lease.lease_id);
          if (!current || current.state === "Released") break;
          const wasActive = current.state === "Active";
          if (wasActive && canTransitionLease(current.state, "Interrupted")) {
            this.patchLeaseIfState(
              lease.lease_id,
              ["Active"],
              { state: "Interrupted", last_error: result.message ?? result.status, idle_until: null },
            );
          } else {
            // Contracts have no Bound→Interrupted edge; park as Failed with reason.
            this.patchLeaseIfState(lease.lease_id, ["Bound", "Active"], { state: "Failed", last_error: `${result.status}: ${result.message ?? ""}` });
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
   * Fixed-pool leases have no provider resource and finalize locally, as do
   * leases with no bound resource id (F-C04: nothing addressable to delete).
   * An elastic `Acquiring` lease is REFUSED (F-C07): a provider effect may
   * exist — reconcile the acquire (same token) before releasing.
   */
  async release(leaseId: string): Promise<ReleaseResult> {
    const lease = this.get(leaseId);
    if (lease.state === "Released") {
      return { status: "not_found", message: "lease already released" };
    }
    if (lease.state === "Acquiring" && lease.resource_class !== "fixed_pool") {
      return {
        status: "failed",
        message: `lease ${leaseId} is Acquiring: a provider effect may exist — resume/reconcile the acquire (same lease/token) before release (§17.1/§17.6)`,
      };
    }
    const now = this.clock();
    if (lease.state !== "Releasing") {
      if (!canTransitionLease(lease.state, "Releasing")) {
        // Requested/Acquiring cannot go Releasing directly (§7.3): park as Failed first.
        this.patchLeaseIfState(leaseId, [lease.state], { state: "Failed", last_error: "released before binding" });
      }
      this.patchLeaseIfState(leaseId, ["Requested", "Bound", "Active", "Interrupted", "Lost", "Failed", "Releasing"], { state: "Releasing" });
    }
    if (lease.resource_class === "fixed_pool") {
      const done = this.patchLeaseIfState(leaseId, ["Releasing"], { state: "Released", last_error: null });
      if (done) {
        // N002 F1: released lease → no live gate bindings may survive it.
        this.store.markLeaseEnforcementBindingsStale(leaseId, "lease released", this.clock());
      }
      return { status: "released", message: "fixed pool lease closed" };
    }
    if (!lease.resource_id) {
      // F-C04: no provider resource was ever addressable under this lease —
      // finalize locally instead of pretending a provider deletion happened.
      const done = this.patchLeaseIfState(leaseId, ["Releasing"], { state: "Released", last_error: null });
      if (done) {
        this.store.markLeaseEnforcementBindingsStale(leaseId, "lease released (no bound resource)", this.clock());
      }
      return { status: "released", message: "lease finalized locally (no provider resource was ever bound)" };
    }
    const releasing = this.get(leaseId);
    let result: ReleaseResult;
    try {
      result = await this.engine.release(releasing);
    } catch (err) {
      result = { status: "failed", message: err instanceof Error ? err.message : String(err) };
    }
    if (releaseSucceeded(result)) {
      // F-C07: only the Releasing owner finalizes — a raced terminal write wins.
      const done = this.patchLeaseIfState(leaseId, ["Releasing"], { state: "Released", last_error: null });
      if (done) {
        // N002 F1: released lease → no live gate bindings may survive it.
        this.store.markLeaseEnforcementBindingsStale(leaseId, "lease released", this.clock());
        // #830: idempotent TTL/release cleanup — the manifest and handler ACK
        // of the released instance never outlive their lease.
        if (this.agentBoot != null && releasing.resource_id != null) {
          this.agentBoot.cleanup(releasing.resource_id);
        }
      }
    } else {
      this.patchLeaseIfState(leaseId, ["Releasing"], { last_error: result.message ?? "release failed" });
    }
    return result;
  }

  /**
   * F-C02 sweeper GC (§17.5): finalize an expired lease that has no bound
   * provider resource (Requested/Acquiring/Failed — nothing addressable to
   * delete) by walking the §7.3 edges to Released locally. A `Requested`
   * lease provably has no provider effect (write-ahead §17.1); an
   * `Acquiring` lease is only finalized once its expiry + grace have elapsed,
   * so any unconfirmed effect is bounded by its own provider-side labels and
   * remains orphan-GC-eligible. Returns false when the lease is not
   * finalizable in this state (live job ownership, addressable resource, or a
   * racing terminal write).
   */
  finalizeExpiredWithoutResource(leaseId: string): boolean {
    const lease = this.maybeGet(leaseId);
    if (!lease || lease.resource_id) return false;
    if (lease.state !== "Requested" && lease.state !== "Acquiring" && lease.state !== "Failed") return false;
    const now = this.clock();
    this.patchLeaseIfState(leaseId, [lease.state], { state: "Failed", last_error: "expired without a bound resource (sweeper GC)" });
    if (!this.patchLeaseIfState(leaseId, ["Failed"], { state: "Releasing" })) return false;
    const done = this.patchLeaseIfState(leaseId, ["Releasing"], { state: "Released", last_error: null });
    if (done) {
      this.store.markLeaseEnforcementBindingsStale(leaseId, "lease finalized by sweeper GC (expired, no bound resource)", now);
    }
    return done !== undefined;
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

  /**
   * M05 Worker SSH: resolve the PROVIDER-OBSERVED private IPv4 address of the
   * resource bound to a live worker-purpose lease. The observation runs
   * through the canonical lease engine at read time — never a caller-supplied
   * address and never a cached provider fact. RFC1918 validation belongs to
   * the caller (contracts isV06PrivateSshTarget); a lease without a bound
   * resource or of a non-worker purpose yields a private_ip of null.
   */
  async observeWorkerPrivateIp(leaseId: string): Promise<
    { status: "ok"; private_ip: string | null } | { status: "unavailable"; message: string }
  > {
    const lease = this.get(leaseId);
    if (lease.purpose !== "worker") {
      return { status: "ok", private_ip: null };
    }
    if (!lease.resource_id) {
      return { status: "ok", private_ip: null }; // nothing addressable is ever observable
    }
    let result: ObserveResult;
    try {
      result = await this.engine.observe(lease);
    } catch (err) {
      // Provider/transport faults are CP_UNAVAILABLE, not "no address".
      return {
        status: "unavailable",
        message: `worker lease observe failed: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
    return { status: "ok", private_ip: result.private_ip ?? null };
  }

  // -- internals ---------------------------------------------------------------

  /**
   * F-C07 expected-state guard: re-read the CURRENT durable state and apply
   * the patch only when the lease is still in one of `expected`. Store writes
   * are synchronous, so the read-check-write pair is atomic in-process — an
   * async operation that raced us (observe/release/renew/cancel) can never be
   * overwritten by a stale snapshot.
   */
  private patchLeaseIfState(leaseId: string, expected: readonly LeaseState[], patch: Partial<LeaseRecord>): LeaseRecord | undefined {
    const current = this.store.getLease(leaseId);
    if (!current || !expected.includes(current.state)) return undefined;
    return this.store.updateLease(leaseId, patch, this.clock());
  }

  /** The lease is still in one of the live, non-terminal states. */
  private static isLiveState(state: LeaseState): boolean {
    return state === "Bound" || state === "Active";
  }

  private markGone(lease: LeaseRecord, reason: string, at: Timestamp): boolean {
    // F-C07: re-read the current state — a release that completed while the
    // observe/renew result was in flight already proved success; a Released
    // lease is terminal and must never be resurrected into Lost/Failed.
    const current = this.store.getLease(lease.lease_id);
    if (!current || current.state === "Released") return false;
    // Active→Lost is legal; Bound→Lost is not (contracts) → park as Failed.
    const toState: LeaseState = canTransitionLease(current.state, "Lost") ? "Lost" : "Failed";
    this.patchLeaseIfState(lease.lease_id, [current.state], { state: toState, last_error: reason });
    // #830: the provider resource is observably gone — its Cell manifest and
    // handler ACK must not outlive the lease (best-effort, never blocks).
    if (this.agentBoot != null && lease.resource_id != null) {
      try {
        this.agentBoot.cleanup(lease.resource_id);
      } catch {
        // observe/renew reconciliation must never fail on NFS cleanup
      }
    }
    this.handleAttachedJobs(lease.lease_id, reason, at);
    return true;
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
