/**
 * M06 worker/temporary-builder orphan reconciliation.
 *
 * The historical Job orphan sweep stays in sweeper.ts. This adapter owns only
 * Worker/temporary-builder resources and their durable break-glass attachments:
 * a release response is never deletion proof; a later provider observation is.
 */
import {
  ComputeLeaseSchema,
  EcfLabel,
  isManagedBy,
  releaseSucceeded,
} from "@ecf/contracts";
import type {
  ComputeLease,
  LeaseState,
  ManagedResource,
  Provider,
  SshCloseSshInput,
  SshCloseSshResult,
  Timestamp,
} from "@ecf/contracts";
import type { LeaseRecord } from "./store/records.ts";
import type { Store } from "./store/sqlite.ts";

const LIVE_OR_RECOVERABLE: readonly LeaseState[] = [
  "Requested",
  "Acquiring",
  "Bound",
  "Active",
  "Releasing",
  "Interrupted",
];

const TEMPORARY_BUILDER_PURPOSES = new Set([
  "temporary-builder",
  "temporary_builder",
  "image-builder",
  "image_builder",
  "image-build",
]);

const IMAGE_KINDS = new Set(["image", "node_image", "registered_image", "archive", "image_archive"]);
const IMAGE_PURPOSES = new Set(["image", "node-image", "node_image", "registered-image", "image-archive", "archive"]);

export interface WorkerOrphanTunables {
  maxCandidates?: number;
  maxReleaseAttempts?: number;
  baseBackoffMs?: number;
  maxBackoffMs?: number;
  jitterRatio?: number;
  maxTtlSeconds?: number;
}

export interface WorkerOrphanOptions extends WorkerOrphanTunables {
  random?: () => number;
}

export interface WorkerOrphanConfig extends WorkerOrphanTunables {
  deployment: string;
  graceSeconds: number;
}

export interface ProviderManagedObservation {
  provider: Provider;
  resources: ManagedResource[];
  readFailed: boolean;
}

export interface WorkerOrphanReport {
  confirmedDeleted: string[];
  reportedOnly: ManagedResource[];
  errors: string[];
}

interface PendingRelease {
  provider: Provider;
  resource: ManagedResource;
  identity: string;
  attempts: number;
  notBeforeMs: number;
}

interface PendingAttachment {
  provider: Provider & SshCloseCapable;
  record: ReturnType<Store["listNonterminalBreakGlass"]>[number];
  attempts: number;
  notBeforeMs: number;
}

interface SshCloseCapable {
  closeSsh(input: SshCloseSshInput): Promise<SshCloseSshResult>;
}

interface Candidate {
  provider: Provider;
  resource: ManagedResource;
  lease: LeaseRecord | undefined;
  identity: string;
  observed: boolean;
}

const DEFAULTS = {
  maxCandidates: 64,
  maxReleaseAttempts: 4,
  baseBackoffMs: 30_000,
  maxBackoffMs: 15 * 60_000,
  jitterRatio: 0.2,
  maxTtlSeconds: 7 * 24 * 60 * 60,
} as const;

export function workerOrphanBackoffMs(
  attempt: number,
  options: WorkerOrphanTunables & { random?: () => number } = {},
): number {
  const base = options.baseBackoffMs ?? DEFAULTS.baseBackoffMs;
  const cap = options.maxBackoffMs ?? DEFAULTS.maxBackoffMs;
  const ratio = options.jitterRatio ?? DEFAULTS.jitterRatio;
  if (!Number.isInteger(attempt) || attempt < 1 || base <= 0 || cap < base || ratio < 0 || ratio > 1) {
    throw new Error("invalid worker orphan backoff configuration");
  }
  const exponential = Math.min(cap, base * 2 ** Math.min(30, attempt - 1));
  const random = options.random ?? Math.random;
  const sample = random();
  if (!Number.isFinite(sample) || sample < 0 || sample > 1) throw new Error("worker orphan jitter source is out of range");
  const jittered = exponential * (1 + (sample * 2 - 1) * ratio);
  return Math.round(Math.max(0, Math.min(cap, jittered)));
}

export function isTemporaryBuilderPurpose(purpose: string | undefined): boolean {
  return purpose != null && TEMPORARY_BUILDER_PURPOSES.has(purpose);
}

export function isWorkerOrphanPurpose(purpose: string | undefined): boolean {
  return purpose === "worker" || isTemporaryBuilderPurpose(purpose);
}

export function isLongLivedImageResource(resource: ManagedResource): boolean {
  const kind = resource.labels["ecf:resource_kind"] ?? resource.labels["ecf:kind"];
  return (kind != null && IMAGE_KINDS.has(kind)) || IMAGE_PURPOSES.has(resource.labels[EcfLabel.purpose] ?? "");
}

export function isWorkerOrphanResource(resource: ManagedResource, lease?: LeaseRecord): boolean {
  return isWorkerOrphanPurpose(resource.labels[EcfLabel.purpose]) ||
    (lease != null && isWorkerOrphanPurpose(lease.purpose));
}

export function registeredProviderImageIds(store: Store): Set<string> {
  const ids = new Set<string>();
  for (const revision of store.getNodeImageRegistrySnapshot().revisions) {
    for (const image of revision.images) ids.add(image.image_id);
  }
  return ids;
}

export class WorkerOrphanReconciler {
  private readonly store: Store;
  private readonly providers: readonly Provider[];
  private readonly config: Required<WorkerOrphanConfig>;
  private readonly random: () => number;
  private readonly pending = new Map<string, PendingRelease>();
  private readonly confirmed = new Map<string, string>();
  private readonly attachments = new Map<string, PendingAttachment>();

  constructor(deps: {
    store: Store;
    providers: readonly Provider[];
    config: WorkerOrphanConfig;
    options?: WorkerOrphanOptions;
  }) {
    this.store = deps.store;
    this.providers = deps.providers;
    this.config = {
      deployment: deps.config.deployment,
      graceSeconds: deps.config.graceSeconds,
      maxCandidates: deps.config.maxCandidates ?? deps.options?.maxCandidates ?? DEFAULTS.maxCandidates,
      maxReleaseAttempts: deps.config.maxReleaseAttempts ?? deps.options?.maxReleaseAttempts ?? DEFAULTS.maxReleaseAttempts,
      baseBackoffMs: deps.config.baseBackoffMs ?? deps.options?.baseBackoffMs ?? DEFAULTS.baseBackoffMs,
      maxBackoffMs: deps.config.maxBackoffMs ?? deps.options?.maxBackoffMs ?? DEFAULTS.maxBackoffMs,
      jitterRatio: deps.config.jitterRatio ?? deps.options?.jitterRatio ?? DEFAULTS.jitterRatio,
      maxTtlSeconds: deps.config.maxTtlSeconds ?? deps.options?.maxTtlSeconds ?? DEFAULTS.maxTtlSeconds,
    };
    if (!Number.isInteger(this.config.maxCandidates) || this.config.maxCandidates < 1 ||
        !Number.isInteger(this.config.maxReleaseAttempts) || this.config.maxReleaseAttempts < 1 ||
        !Number.isInteger(this.config.maxTtlSeconds) || this.config.maxTtlSeconds < 1 ||
        !Number.isFinite(this.config.graceSeconds) || this.config.graceSeconds < 0 ||
        !Number.isFinite(this.config.baseBackoffMs) || this.config.baseBackoffMs <= 0 ||
        !Number.isFinite(this.config.maxBackoffMs) || this.config.maxBackoffMs < this.config.baseBackoffMs ||
        !Number.isFinite(this.config.jitterRatio) || this.config.jitterRatio < 0 || this.config.jitterRatio > 1) {
      throw new Error("invalid worker orphan sweep bounds");
    }
    this.random = deps.options?.random ?? Math.random;
  }

  registeredImageIds(): Set<string> {
    return registeredProviderImageIds(this.store);
  }

  async reconcile(
    observations: readonly ProviderManagedObservation[],
    now: Timestamp,
    protectedImages: ReadonlySet<string>,
  ): Promise<WorkerOrphanReport> {
    const report: WorkerOrphanReport = { confirmedDeleted: [], reportedOnly: [], errors: [] };
    const atMs = Date.parse(now);
    if (!Number.isFinite(atMs)) throw new Error("invalid worker orphan reconciliation time");

    const candidates: Candidate[] = [];
    const seen = new Set<string>();
    for (const observation of observations) {
      if (observation.readFailed) {
        for (const pending of this.pending.values()) {
          if (pending.provider.name === observation.provider.name) report.reportedOnly.push(pending.resource);
        }
        continue;
      }
      for (const resource of observation.resources) {
        if (!isManagedBy(resource.labels, this.config.deployment) || protectedImages.has(resource.resource_id) ||
            isLongLivedImageResource(resource)) {
          this.pending.delete(this.key(observation.provider, resource.resource_id));
          continue;
        }
        let lease: LeaseRecord | undefined;
        const leaseId = resource.labels[EcfLabel.lease];
        if (!leaseId) continue;
        try {
          lease = this.store.getLease(leaseId);
        } catch (error) {
          report.errors.push(`worker orphan lease read ${leaseId}: ${message(error)}`);
          if (isWorkerOrphanResource(resource)) report.reportedOnly.push(resource);
          continue;
        }
        if (!isWorkerOrphanResource(resource, lease)) continue;
        const identity = resourceIdentity(resource, lease);
        const key = this.key(observation.provider, resource.resource_id);
        if (this.confirmed.get(key) === identity) continue;
        if (this.confirmed.has(key)) this.confirmed.delete(key);
        const pending = this.pending.get(key);
        if (pending != null && pending.identity !== identity) this.pending.delete(key);
        candidates.push({ provider: observation.provider, resource, lease, identity, observed: true });
        seen.add(key);
      }
    }

    // Pending resources need a provider observation even when a later managed
    // listing no longer contains them. Absence from a tag-filtered list alone is
    // NOT proof of physical deletion.
    for (const pending of this.pending.values()) {
      const key = this.key(pending.provider, pending.resource.resource_id);
      if (seen.has(key)) continue;
      const observation = observations.find((item) => item.provider.name === pending.provider.name);
      if (observation == null || observation.readFailed || protectedImages.has(pending.resource.resource_id)) {
        if (observation?.readFailed) report.reportedOnly.push(pending.resource);
        continue;
      }
      let lease: LeaseRecord | undefined;
      const leaseId = pending.resource.labels[EcfLabel.lease];
      try {
        lease = leaseId ? this.store.getLease(leaseId) : undefined;
      } catch (error) {
        report.errors.push(`worker orphan lease reread ${leaseId ?? "unknown"}: ${message(error)}`);
        report.reportedOnly.push(pending.resource);
        continue;
      }
      candidates.push({
        provider: pending.provider,
        resource: pending.resource,
        lease,
        identity: pending.identity,
        observed: false,
      });
    }

    candidates.sort((a, b) => a.resource.resource_id.localeCompare(b.resource.resource_id));
    let candidateBudget = 0;
    for (const candidate of candidates) {
      const key = this.key(candidate.provider, candidate.resource.resource_id);
      const eligibility = this.eligibility(candidate, atMs);
      if (eligibility !== null) {
        if (eligibility !== "live") report.reportedOnly.push(candidate.resource);
        this.pending.delete(key);
        continue;
      }
      if (candidateBudget >= this.config.maxCandidates) {
        report.reportedOnly.push(candidate.resource);
        continue;
      }
      candidateBudget += 1;
      await this.reconcileCandidate(candidate, now, atMs, report);
    }

    await this.reconcileAttachments(observations, now, atMs, report);
    report.reportedOnly = uniqueResources(report.reportedOnly);
    report.confirmedDeleted = [...new Set(report.confirmedDeleted)].sort();
    return report;
  }

  private async reconcileCandidate(
    candidate: Candidate,
    now: Timestamp,
    atMs: number,
    report: WorkerOrphanReport,
  ): Promise<void> {
    const { provider, resource, lease } = candidate;
    const key = this.key(provider, resource.resource_id);
    let pending = this.pending.get(key);
    if (pending == null) {
      if (this.pending.size >= this.config.maxCandidates * 4) {
        report.reportedOnly.push(resource);
        return;
      }
      pending = { provider, resource, identity: candidate.identity, attempts: 0, notBeforeMs: 0 };
      this.pending.set(key, pending);
    }

    if (pending.attempts > 0) {
      let observed;
      try {
        observed = await provider.observe(orphanLease(resource, provider.name, now, lease?.epoch));
      } catch (error) {
        report.errors.push(`worker orphan observe ${resource.resource_id}: ${message(error)}`);
        report.reportedOnly.push(resource);
        return;
      }
      if (observed.status === "not_found") {
        report.confirmedDeleted.push(resource.resource_id);
        this.confirmed.set(key, candidate.identity);
        while (this.confirmed.size > this.config.maxCandidates * 16) {
          const oldest = this.confirmed.keys().next().value;
          if (oldest == null) break;
          this.confirmed.delete(oldest);
        }
        this.pending.delete(key);
        return;
      }
      if (observed.status === "unknown") {
        report.reportedOnly.push(resource);
        return;
      }
      // A live provider object that vanished from the managed listing may have
      // lost/changed ownership labels. Never release it from stale metadata.
      if (!candidate.observed) {
        report.reportedOnly.push(resource);
        return;
      }
    }

    if (pending.attempts >= this.config.maxReleaseAttempts || atMs < pending.notBeforeMs) {
      report.reportedOnly.push(resource);
      return;
    }

    const nextNotBefore = atMs + workerOrphanBackoffMs(pending.attempts + 1, { ...this.config, random: this.random });
    pending.attempts += 1;
    try {
      const result = await provider.release(orphanLease(resource, provider.name, now, lease?.epoch));
      if (!releaseSucceeded(result)) {
        report.errors.push(`worker orphan release ${resource.resource_id}: ${result.message ?? result.status}`);
      }
    } catch (error) {
      report.errors.push(`worker orphan release ${resource.resource_id}: ${message(error)}`);
    }
    pending.notBeforeMs = nextNotBefore;
    pending.resource = resource;
    pending.identity = candidate.identity;
    report.reportedOnly.push(resource);
  }

  private eligibility(candidate: Candidate, atMs: number): string | null {
    const { provider, resource, lease } = candidate;
    if (resource.provider !== provider.name) return "provider identity mismatch";
    if (lease?.state != null && LIVE_OR_RECOVERABLE.includes(lease.state)) return "live";
    const resourcePurpose = resource.labels[EcfLabel.purpose];
    if (lease != null) {
      if (lease.deployment !== this.config.deployment || !isWorkerOrphanPurpose(lease.purpose) ||
          lease.provider !== provider.name || lease.tenant !== resource.labels[EcfLabel.tenant] ||
          (lease.resource_id != null && lease.resource_id !== resource.resource_id) ||
          (lease.region != null && lease.region !== resource.region)) {
        return "lease provenance mismatch";
      }
      const rawEpoch = resource.labels["ecf:epoch"];
      const epoch = epochLabel(resource);
      if (rawEpoch != null && epoch == null) return "invalid epoch";
      if (epoch != null && epoch !== lease.epoch) return "stale epoch";
      if (resourcePurpose != null && purposeFamily(resourcePurpose) !== purposeFamily(lease.purpose)) {
        return "purpose mismatch";
      }
    } else if (epochLabel(resource) == null) {
      return "missing lease epoch";
    }
    if ((resource.labels[EcfLabel.tenant] ?? "").trim() === "") return "missing tenant";
    const createdAt = resource.created_at ?? lease?.created_at ?? null;
    const expiresAt = resource.labels[EcfLabel.expiresAt] ?? resource.expires_at_hint ?? null;
    const createdMs = createdAt == null ? Number.NaN : Date.parse(createdAt);
    const expiresMs = expiresAt == null ? Number.NaN : Date.parse(expiresAt);
    if (!Number.isFinite(createdMs) || !Number.isFinite(expiresMs) || expiresMs < createdMs) return "missing/invalid TTL";
    if (expiresMs - createdMs > this.config.maxTtlSeconds * 1000) return "TTL exceeds bound";
    if (expiresMs + this.config.graceSeconds * 1000 >= atMs) return "within TTL/grace";
    return null;
  }

  private async reconcileAttachments(
    observations: readonly ProviderManagedObservation[],
    now: Timestamp,
    atMs: number,
    report: WorkerOrphanReport,
  ): Promise<void> {
    let records: ReturnType<Store["listNonterminalBreakGlass"]>;
    try {
      records = this.store.listNonterminalBreakGlass();
    } catch (error) {
      report.errors.push(`worker break-glass list: ${message(error)}`);
      return;
    }
    records = records.filter((record) => record.deployment === this.config.deployment)
      .sort((a, b) => a.operation_id.localeCompare(b.operation_id));

    let closeBudget = 0;
    for (const record of records) {
      const resource = attachmentResource(record);
      let lease: LeaseRecord | undefined;
      try {
        lease = this.store.getLease(record.lease_id);
      } catch (error) {
        report.errors.push(`worker break-glass lease read ${record.lease_id}: ${message(error)}`);
        report.reportedOnly.push(resource);
        continue;
      }
      if (lease == null) {
        report.reportedOnly.push(resource);
        continue;
      }
      if (LIVE_OR_RECOVERABLE.includes(lease.state)) {
        this.attachments.delete(record.operation_id);
        continue;
      }
      if (!isWorkerOrphanPurpose(lease.purpose) || lease.deployment !== this.config.deployment ||
          lease.provider !== record.provider || lease.resource_id !== record.instance_id ||
          Date.parse(lease.expires_at) + this.config.graceSeconds * 1000 >= atMs) {
        report.reportedOnly.push(resource);
        continue;
      }
      const provider = this.providers.find((item) => item.name === record.provider);
      if (provider == null || !hasCloseSsh(provider)) {
        report.reportedOnly.push(resource);
        continue;
      }
      const observation = observations.find((item) => item.provider.name === provider.name);
      if (observation == null || observation.readFailed) {
        report.reportedOnly.push(resource);
        continue;
      }

      let pending = this.attachments.get(record.operation_id);
      if (pending == null) {
        if (this.attachments.size >= this.config.maxCandidates * 4) {
          report.reportedOnly.push(resource);
          continue;
        }
        pending = { provider, record, attempts: 0, notBeforeMs: 0 };
        this.attachments.set(record.operation_id, pending);
      }
      if (pending.attempts >= this.config.maxReleaseAttempts || atMs < pending.notBeforeMs) {
        report.reportedOnly.push(resource);
        continue;
      }
      if (closeBudget >= this.config.maxCandidates) {
        report.reportedOnly.push(resource);
        continue;
      }
      closeBudget += 1;
      const nextNotBefore = atMs + workerOrphanBackoffMs(pending.attempts + 1, { ...this.config, random: this.random });
      pending.attempts += 1;
      try {
        const result = await provider.closeSsh({
          region: record.region,
          instanceId: record.instance_id,
          port: record.ssh_port,
          operationId: record.operation_id,
          allocationId: record.allocation_id,
          providerIdentity: record.provider_identity,
        });
        if (pending.attempts > 1 && result.outcome === "already_gone") {
          this.store.updateBreakGlassState(record.operation_id, "released", null, now);
          this.attachments.delete(record.operation_id);
          report.confirmedDeleted.push(resource.resource_id);
          continue;
        }
      } catch (error) {
        report.errors.push(`worker break-glass close ${record.operation_id}: ${message(error)}`);
      }
      pending.notBeforeMs = nextNotBefore;
      report.reportedOnly.push(resource);
    }
  }

  private key(provider: Provider, resourceId: string): string {
    return `${provider.name}:${resourceId}`;
  }
}

function purposeFamily(purpose: string): "worker" | "temporary-builder" | undefined {
  if (purpose === "worker") return "worker";
  if (isTemporaryBuilderPurpose(purpose)) return "temporary-builder";
  return undefined;
}

function epochLabel(resource: ManagedResource): number | null {
  const raw = resource.labels["ecf:epoch"];
  if (raw == null || !/^[1-9]\d*$/.test(raw)) return null;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

function resourceIdentity(resource: ManagedResource, lease?: LeaseRecord): string {
  return JSON.stringify({
    lease: resource.labels[EcfLabel.lease],
    tenant: resource.labels[EcfLabel.tenant],
    purpose: resource.labels[EcfLabel.purpose] ?? lease?.purpose ?? null,
    epoch: resource.labels["ecf:epoch"] ?? lease?.epoch ?? null,
    expires: resource.labels[EcfLabel.expiresAt] ?? resource.expires_at_hint ?? null,
  });
}

function orphanLease(resource: ManagedResource, providerName: string, at: Timestamp, epoch?: number): ComputeLease {
  return ComputeLeaseSchema.parse({
    lease_id: resource.labels[EcfLabel.lease] ?? `orphan:${resource.resource_id}`,
    tenant: resource.labels[EcfLabel.tenant] ?? "default",
    epoch: epochLabel(resource) ?? epoch ?? 1,
    provider: resource.provider || providerName,
    account: "",
    resource_class: "elastic",
    resource_id: resource.resource_id,
    region: resource.region,
    idempotency_key: `gc:${resource.resource_id}`,
    expires_at: resource.labels[EcfLabel.expiresAt] ?? resource.expires_at_hint ?? at,
    state: "Requested",
    created_at: resource.created_at ?? at,
    updated_at: at,
  });
}

function attachmentResource(record: ReturnType<Store["listNonterminalBreakGlass"]>[number]): ManagedResource {
  return {
    resource_id: `ssh:${record.operation_id}`,
    provider: record.provider,
    region: record.region,
    labels: {
      [EcfLabel.managed]: "true",
      [EcfLabel.deployment]: record.deployment,
      [EcfLabel.lease]: record.lease_id,
      [EcfLabel.purpose]: "worker-ssh",
    },
    created_at: record.created_at,
    expires_at_hint: null,
  };
}

function hasCloseSsh(provider: Provider): provider is Provider & SshCloseCapable {
  return typeof (provider as Partial<SshCloseCapable>).closeSsh === "function";
}

function uniqueResources(resources: readonly ManagedResource[]): ManagedResource[] {
  const byId = new Map<string, ManagedResource>();
  for (const resource of resources) byId.set(`${resource.provider}:${resource.resource_id}`, resource);
  return [...byId.values()];
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
