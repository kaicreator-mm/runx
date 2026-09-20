/**
 * Sweeper — independent GC loop (§17.5, AC7).
 *
 * (a) expired leases past grace → idempotent release;
 * (b) orphan GC: provider-side managed resources of THIS deployment whose
 *     lease row is gone AND whose label expiry + grace elapsed → released;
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
import type { ComputeLease, ManagedResource, Provider, Timestamp } from "@ecf/contracts";
import { defaultClock } from "./config.ts";
import type { Clock } from "./config.ts";
import type { LeaseManager } from "./leases.ts";
import type { Store } from "./store/sqlite.ts";

export interface SweeperConfig {
  deployment: string;
  graceSeconds: number;
}

export interface SweeperDeps {
  store: Store;
  leases: LeaseManager;
  providers: Provider[];
  config: SweeperConfig;
  clock?: Clock;
}

export interface SweepReport {
  /** Leases released because they expired past grace. */
  expiredReleased: string[];
  /** Orphaned provider resources deleted. */
  deleted: string[];
  /** Orphan candidates reported but NOT deleted (store degraded / unprovable expiry). */
  reportedOnly: ManagedResource[];
  errors: string[];
}

export class Sweeper {
  private readonly store: Store;
  private readonly leases: LeaseManager;
  private readonly providers: Provider[];
  private readonly config: SweeperConfig;
  private readonly clock: Clock;

  constructor(deps: SweeperDeps) {
    this.store = deps.store;
    this.leases = deps.leases;
    this.providers = deps.providers;
    this.config = deps.config;
    this.clock = deps.clock ?? defaultClock;
  }

  async tick(now?: Timestamp): Promise<SweepReport> {
    const at = now ?? this.clock();
    const report: SweepReport = { expiredReleased: [], deleted: [], reportedOnly: [], errors: [] };
    const graceMs = this.config.graceSeconds * 1000;

    // (a) Expired leases: Bound/Active/Interrupted past expires_at + grace.
    const expired = this.store
      .listLeases({ states: ["Bound", "Active", "Interrupted"] })
      .filter((l) => Date.parse(l.expires_at) + graceMs < Date.parse(at));
    for (const lease of expired) {
      try {
        await this.leases.release(lease.lease_id); // idempotent (§17.6)
        report.expiredReleased.push(lease.lease_id);
      } catch (err) {
        report.errors.push(`release ${lease.lease_id}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    // (b) Orphan GC across GC-capable providers. Pass 1 collects candidates
    // (all lease-store reads happen here); any store error degrades the whole
    // tick to report-only — we delete nothing we cannot cross-check (§17.5).
    const orphans: { provider: Provider; resource: ManagedResource }[] = [];
    const unreadable: ManagedResource[] = [];
    let storeDegraded = false;
    for (const provider of this.providers) {
      if (!supportsGc(provider)) continue;
      let managed: ManagedResource[];
      try {
        managed = await provider.listManaged(this.config.deployment);
      } catch (err) {
        report.errors.push(`listManaged ${provider.name}: ${err instanceof Error ? err.message : String(err)}`);
        continue;
      }
      for (const resource of managed) {
        // (d) Never touch other deployments — even if the provider listed them.
        if (!isManagedBy(resource.labels, this.config.deployment)) continue;
        const leaseId = resource.labels[EcfLabel.lease];
        if (!leaseId) continue; // not lease-bound: not an orphan by definition
        let leaseExists: boolean;
        try {
          leaseExists = this.store.getLease(leaseId) !== undefined;
        } catch (err) {
          storeDegraded = true;
          unreadable.push(resource);
          report.errors.push(`lease store read failed for ${leaseId}: ${err instanceof Error ? err.message : String(err)}`);
          continue;
        }
        if (leaseExists) continue;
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
      report.reportedOnly.push(...unreadable, ...orphans.map((o) => o.resource));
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
    return report;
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
