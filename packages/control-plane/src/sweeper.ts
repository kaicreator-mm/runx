/**
 * Sweeper — independent GC loop (§17.5, AC7).
 *
 * (a) expired leases past grace → idempotent release (Bound/Active/
 *     Interrupted plus stuck `Releasing`, which re-runs the idempotent release);
 * (a2) F-C02 abandoned-state GC: expired-past-grace leases that never bound a
 *     resource (Requested/Acquiring/Failed, resource_id null) are finalized
 *     locally — a Requested lease provably has no provider effect (write-ahead
 *     §17.1) and an Acquiring lease's unconfirmed effect stays bounded by its
 *     own provider labels; leases with a live attached Job are left to the
 *     AcquireCoordinator's recovery (no GC under a recoverable authority);
 * (b) orphan GC: provider-side managed resources of THIS deployment whose
 *     lease row is gone — or whose lease row reached a terminal/parked state
 *     (Released/Failed/Lost, F-C02) — AND whose label expiry + grace elapsed
 *     → released; unprovable expiry stays report-only;
 * (c) lease-store read errors → report-only mode: nothing is deleted;
 * (d) resources of other deployments are never touched (isManagedBy gate).
 */
import {
  ComputeLeaseSchema,
  EcfLabel,
  isManagedBy,
  releaseSucceeded,
  supportsGc,
} from "@ecf/contracts";
import type { ComputeLease, LeaseState, ManagedResource, Provider, Timestamp } from "@ecf/contracts";
import { defaultClock } from "./config.ts";
import type { Clock } from "./config.ts";
import type { LeaseManager } from "./leases.ts";
import type { Store } from "./store/sqlite.ts";
import {
  isLongLivedImageResource,
  isWorkerOrphanPurpose,
  isWorkerOrphanResource,
  WorkerOrphanReconciler,
} from "./worker-orphan-reconcile.ts";
import type {
  ProviderManagedObservation,
  WorkerOrphanOptions,
  WorkerOrphanTunables,
} from "./worker-orphan-reconcile.ts";

export interface SweeperConfig {
  deployment: string;
  graceSeconds: number;
  workerOrphan?: WorkerOrphanTunables;
}

export interface SweeperDeps {
  store: Store;
  leases: LeaseManager;
  providers: Provider[];
  config: SweeperConfig;
  clock?: Clock;
  workerOrphan?: WorkerOrphanOptions;
}

export interface SweepReport {
  /** Leases released because they expired past grace. */
  expiredReleased: string[];
  /** F-C02: expired resource-less abandoned leases finalized locally. */
  finalizedAbandoned: string[];
  /** Orphaned provider resources deleted. */
  deleted: string[];
  /** Orphan candidates reported but NOT deleted (store degraded / unprovable expiry). */
  reportedOnly: ManagedResource[];
  errors: string[];
}

/** Lease states whose row still shields labeled resources from orphan GC. */
const LIVE_OR_RECOVERABLE_LEASE_STATES: readonly LeaseState[] = [
  "Requested",
  "Acquiring",
  "Bound",
  "Active",
  "Releasing",
  "Interrupted",
];

/** F-C02: terminal/parked rows no longer exercise authority over resources. */
const TERMINAL_LEASE_ROW_STATES: readonly LeaseState[] = ["Released", "Failed", "Lost"];

export class Sweeper {
  private readonly store: Store;
  private readonly leases: LeaseManager;
  private readonly providers: Provider[];
  private readonly config: SweeperConfig;
  private readonly clock: Clock;
  private readonly workerOrphans: WorkerOrphanReconciler;

  constructor(deps: SweeperDeps) {
    this.store = deps.store;
    this.leases = deps.leases;
    this.providers = deps.providers;
    this.config = deps.config;
    this.clock = deps.clock ?? defaultClock;
    this.workerOrphans = new WorkerOrphanReconciler({
      store: deps.store,
      providers: deps.providers,
      config: {
        deployment: deps.config.deployment,
        graceSeconds: deps.config.graceSeconds,
        ...deps.config.workerOrphan,
      },
      ...(deps.workerOrphan == null ? {} : { options: deps.workerOrphan }),
    });
  }

  async tick(now?: Timestamp): Promise<SweepReport> {
    const at = now ?? this.clock();
    const report: SweepReport = { expiredReleased: [], finalizedAbandoned: [], deleted: [], reportedOnly: [], errors: [] };
    const graceMs = this.config.graceSeconds * 1000;
    const observations: ProviderManagedObservation[] = [];
    const workerResources: ManagedResource[] = [];
    let storeDegraded = false;

    // (a) Expired leases: Bound/Active/Interrupted past expires_at + grace,
    // plus stuck Releasing rows (release is idempotent, §17.6).
    const expired = this.store
      .listLeases({ states: ["Bound", "Active", "Interrupted", "Releasing"] })
      .filter((l) => Date.parse(l.expires_at) + graceMs < Date.parse(at));
    for (const lease of expired) {
      try {
        const result = await this.leases.release(lease.lease_id); // idempotent (§17.6)
        if (releaseSucceeded(result)) {
          report.expiredReleased.push(lease.lease_id);
        } else {
          report.errors.push(`release ${lease.lease_id}: ${result.message ?? result.status}`);
        }
      } catch (err) {
        report.errors.push(`release ${lease.lease_id}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    // (a2) F-C02: abandoned resource-less lease states past grace — explicit
    // GC semantics instead of the previous silent abandonment.
    const abandoned = this.store
      .listLeases({ states: ["Requested", "Acquiring", "Failed"] })
      .filter((l) => !l.resource_id)
      .filter((l) => Date.parse(l.expires_at) + graceMs < Date.parse(at))
      .filter((l) => !this.hasLiveAttachedJob(l.lease_id));
    for (const lease of abandoned) {
      try {
        if (this.leases.finalizeExpiredWithoutResource(lease.lease_id)) {
          report.finalizedAbandoned.push(lease.lease_id);
        }
      } catch (err) {
        report.errors.push(`finalize ${lease.lease_id}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    // (b) Orphan GC across GC-capable providers. Pass 1 collects candidates
    // (all lease-store reads happen here); any store error degrades the whole
    // tick to report-only — we delete nothing we cannot cross-check (§17.5).
    // M06: registered/long-lived images are excluded before either the legacy
    // Job GC or the Worker/temp-builder reconciler can select them.
    let protectedImages = new Set<string>();
    try {
      protectedImages = this.workerOrphans.registeredImageIds();
    } catch (err) {
      storeDegraded = true;
      report.errors.push(`node image registry read failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    const orphans: { provider: Provider; resource: ManagedResource }[] = [];
    const unreadable: ManagedResource[] = [];
    for (const provider of this.providers) {
      if (!supportsGc(provider)) continue;
      let managed: ManagedResource[];
      try {
        managed = await provider.listManaged(this.config.deployment);
        observations.push({ provider, resources: managed, readFailed: false });
      } catch (err) {
        observations.push({ provider, resources: [], readFailed: true });
        report.errors.push(`listManaged ${provider.name}: ${err instanceof Error ? err.message : String(err)}`);
        continue;
      }
      for (const resource of managed) {
        // (d) Never touch other deployments — even if the provider listed them.
        if (!isManagedBy(resource.labels, this.config.deployment)) continue;
        if (protectedImages.has(resource.resource_id) || isLongLivedImageResource(resource)) continue;
        const leaseId = resource.labels[EcfLabel.lease];
        if (!leaseId) {
          if (isWorkerOrphanPurpose(resource.labels[EcfLabel.purpose])) report.reportedOnly.push(resource);
          continue; // not lease-bound: not an orphan by definition
        }
        let leaseRow: ReturnType<Store["getLease"]>;
        try {
          leaseRow = this.store.getLease(leaseId);
        } catch (err) {
          storeDegraded = true;
          unreadable.push(resource);
          report.errors.push(`lease store read failed for ${leaseId}: ${err instanceof Error ? err.message : String(err)}`);
          continue;
        }
        if (isWorkerOrphanResource(resource, leaseRow)) {
          workerResources.push(resource);
          continue;
        }
        const declaredPurpose = resource.labels[EcfLabel.purpose];
        if (declaredPurpose != null && declaredPurpose !== "job" && declaredPurpose !== "woodpecker") {
          report.reportedOnly.push(resource);
          continue;
        }
        if (leaseRow) {
          if (LIVE_OR_RECOVERABLE_LEASE_STATES.includes(leaseRow.state)) continue;
          // F-C02: a terminal/parked row (Released/Failed/Lost) no longer
          // exercises authority — the labeled resource becomes an orphan
          // candidate gated by its own expiry + grace below.
        }
        const expiresHint = resource.labels[EcfLabel.expiresAt] ?? resource.expires_at_hint ?? null;
        if (expiresHint === null || Date.parse(expiresHint) + graceMs >= Date.parse(at)) {
          // Expiry unproven or grace not elapsed → report only.
          report.reportedOnly.push(resource);
          continue;
        }
        orphans.push({ provider, resource });
      }
    }

    if (storeDegraded) {
      // §17.5: lease DB missing → report only, do not delete.
      report.reportedOnly.push(...unreadable, ...orphans.map((o) => o.resource), ...workerResources);
      return report;
    }

    // Pass 2: delete proven orphans via a synthetic lease (§17.6: providers
    // verify ownership labels before deleting).
    for (const { provider, resource } of orphans) {
      const synthetic = syntheticLease(resource, provider.name, at);
      try {
        const result = await provider.release(synthetic);
        if (releaseSucceeded(result)) {
          report.deleted.push(resource.resource_id);
        } else {
          report.errors.push(`orphan release ${resource.resource_id}: ${result.message ?? result.status}`);
        }
      } catch (err) {
        report.errors.push(`orphan release ${resource.resource_id}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    const workerReport = await this.workerOrphans.reconcile(observations, at, protectedImages);
    report.deleted.push(...workerReport.confirmedDeleted);
    report.reportedOnly.push(...workerReport.reportedOnly);
    report.errors.push(...workerReport.errors);
    return report;
  }

  /**
   * A lease with a live (non-terminal) attached Job is recovery-owned: the
   * AcquireCoordinator drives it, the cancellation reaper owns cancelled jobs
   * — the sweeper must not GC the authority out from under either.
   */
  private hasLiveAttachedJob(leaseId: string): boolean {
    try {
      return this.store.listJobsByLease(leaseId).some((j) => j.state !== "Completed" && j.state !== "Failed" && j.state !== "Interrupted" && j.state !== "Cancelled");
    } catch {
      return true; // unprovable → never GC
    }
  }
}

function syntheticLease(resource: ManagedResource, providerName: string, at: Timestamp): ComputeLease {
  return ComputeLeaseSchema.parse({
    lease_id: resource.labels[EcfLabel.lease] ?? `orphan:${resource.resource_id}`,
    tenant: resource.labels[EcfLabel.tenant] ?? "default",
    epoch: 1,
    provider: resource.provider || providerName,
    account: "",
    resource_class: "elastic",
    resource_id: resource.resource_id,
    region: resource.region,
    idempotency_key: `gc:${resource.resource_id}`,
    expires_at: resource.labels[EcfLabel.expiresAt] ?? resource.expires_at_hint ?? at,
    state: "Requested",
    created_at: at,
    updated_at: at,
  });
}
