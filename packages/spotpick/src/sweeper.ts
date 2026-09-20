/**
 * Sweeper — independent GC for elastic resources (§17.5).
 *
 * Safety contract: GC deletes ONLY when
 *   managed AND deployment matches AND expired AND grace elapsed.
 * When the Lease DB is unavailable it is REPORT-ONLY and deletes nothing.
 *
 * The sweep runs in two phases so the "DB down → delete nothing" rule holds
 * globally regardless of resource order:
 *   1. classify every managed resource into keep / report / delete, doing all
 *      lease lookups up front (a thrown lookup marks the DB unavailable);
 *   2. if the DB was unavailable at any point, downgrade every planned delete
 *      to report-only, then execute the surviving deletes through the owning
 *      provider's release() with a synthetic lease (§17.6 idempotent).
 *
 * Decision sources follow the task rules exactly:
 *   (b) lease record exists  → keep iff lease.expires_at is in the future;
 *       an existing-but-expired lease is deferred to the control plane
 *       (report-only) so the sweeper never races fencing/rebind (§17.3).
 *   (c) lease missing        → delete iff the resource's own ecf:expires_at
 *       label is older than now-grace; without a parseable label we refuse to
 *       delete (report-only).
 *   (d) a resource not managed by this deployment is never touched, even if a
 *       buggy listManaged returned it (isManagedBy double-check).
 */
import {
  ComputeLeaseSchema,
  EcfLabel,
  isManagedBy,
  releaseSucceeded,
  supportsGc,
} from "@ecf/contracts";
import type { ComputeLease, GcSupport, LeaseState, ManagedResource, Provider } from "@ecf/contracts";
import { errMessage, isoFromClock, millisOf, systemClock, type Clock } from "./internal.ts";

/** The slice of lease state the sweeper needs (task: leaseId → {state, expires_at}). */
export interface LeaseRecord {
  state: LeaseState;
  expires_at: string;
}

export type LeaseLookup = (leaseId: string) => LeaseRecord | undefined | Promise<LeaseRecord | undefined>;

export interface SweeperOptions {
  providers: Provider[];
  leaseLookup: LeaseLookup;
  deployment: string;
  graceSeconds: number;
  clock?: Clock;
}

export interface SweepItem {
  provider: string;
  resource_id: string;
  region: string;
  lease_id?: string;
  reason: string;
}

export interface SweepError {
  provider: string;
  message: string;
  resource_id?: string;
}

export interface SweepReport {
  deployment: string;
  generated_at: string;
  deleted: SweepItem[];
  kept: SweepItem[];
  reportedOnly: SweepItem[];
  errors: SweepError[];
}

type Action = "delete" | "keep" | "report";

interface Plan {
  provider: Provider & GcSupport;
  resource: ManagedResource;
  action: Action;
  reason: string;
  leaseId?: string;
}

export class Sweeper {
  private readonly providers: Provider[];
  private readonly leaseLookup: LeaseLookup;
  private readonly deployment: string;
  private readonly graceSeconds: number;
  private readonly clock: Clock;

  constructor(options: SweeperOptions) {
    this.providers = options.providers;
    this.leaseLookup = options.leaseLookup;
    this.deployment = options.deployment;
    this.graceSeconds = options.graceSeconds;
    this.clock = options.clock ?? systemClock;
  }

  async sweep(region?: string): Promise<SweepReport> {
    const now = this.clock();
    const graceMs = this.graceSeconds * 1000;
    const plans: Plan[] = [];
    const errors: SweepError[] = [];
    let dbDown = false;

    for (const provider of this.providers) {
      if (!supportsGc(provider)) continue; // §17.5 guard: only GC-capable providers
      let resources: ManagedResource[];
      try {
        resources = await provider.listManaged(this.deployment, region);
      } catch (err) {
        errors.push({ provider: provider.name, message: `listManaged failed: ${errMessage(err)}` });
        continue;
      }

      for (const resource of resources) {
        // (d) never touch a resource that isn't ours, even if listManaged lied.
        if (!isManagedBy(resource.labels, this.deployment)) {
          plans.push({ provider, resource, action: "report", reason: "not managed by this deployment (guard)" });
          continue;
        }

        const leaseId = resource.labels[EcfLabel.lease];
        if (leaseId) {
          let record: LeaseRecord | undefined;
          try {
            record = await this.leaseLookup(leaseId);
          } catch (err) {
            // (a) DB unavailable → report-only for this resource, and suppress
            // every delete this sweep (applied after classification).
            dbDown = true;
            plans.push({
              provider,
              resource,
              leaseId,
              action: "report",
              reason: `lease lookup failed (DB unavailable): ${errMessage(err)}`,
            });
            continue;
          }
          if (record) {
            // (b) lease record exists.
            if (millisOf(record.expires_at) > now) {
              plans.push({ provider, resource, leaseId, action: "keep", reason: "lease active (not expired)" });
            } else {
              plans.push({
                provider,
                resource,
                leaseId,
                action: "report",
                reason: "lease record exists but expired; deferring to control plane (no race with fencing)",
              });
            }
            continue;
          }
          // record === undefined → lease missing → fall through to (c).
        }

        // (c) no lease: decide from the resource's own ecf:expires_at label.
        const expiresLabel = resource.labels[EcfLabel.expiresAt];
        const expiresMs = expiresLabel === undefined ? NaN : millisOf(expiresLabel);
        if (expiresLabel === undefined || Number.isNaN(expiresMs)) {
          plans.push({
            provider,
            resource,
            leaseId,
            action: "report",
            reason: "orphaned without a parseable ecf:expires_at label; refusing to delete",
          });
        } else if (expiresMs <= now - graceMs) {
          plans.push({ provider, resource, leaseId, action: "delete", reason: "orphaned and expired beyond grace" });
        } else {
          plans.push({ provider, resource, leaseId, action: "keep", reason: "orphaned but within grace" });
        }
      }
    }

    // (a) global safety: DB unavailable anywhere → delete nothing this sweep.
    if (dbDown) {
      for (const plan of plans) {
        if (plan.action === "delete") {
          plan.action = "report";
          plan.reason = `deletion suppressed (lease DB unavailable): ${plan.reason}`;
        }
      }
    }

    const deleted: SweepItem[] = [];
    const kept: SweepItem[] = [];
    const reportedOnly: SweepItem[] = [];

    for (const plan of plans) {
      if (plan.action === "keep") {
        kept.push(toItem(plan));
        continue;
      }
      if (plan.action === "report") {
        reportedOnly.push(toItem(plan));
        continue;
      }
      // delete
      const synthetic = this.syntheticLease(plan.resource, plan.leaseId);
      try {
        const result = await plan.provider.release(synthetic);
        if (releaseSucceeded(result)) {
          const note = result.status === "not_found" ? `${plan.reason} (already gone)` : plan.reason;
          deleted.push(toItem(plan, note));
        } else {
          errors.push({
            provider: plan.provider.name,
            resource_id: plan.resource.resource_id,
            message: `release failed: ${result.message ?? result.status}`,
          });
        }
      } catch (err) {
        errors.push({
          provider: plan.provider.name,
          resource_id: plan.resource.resource_id,
          message: `release threw: ${errMessage(err)}`,
        });
      }
    }

    return {
      deployment: this.deployment,
      generated_at: isoFromClock(this.clock),
      deleted,
      kept,
      reportedOnly,
      errors,
    };
  }

  /** Build a minimal, valid ComputeLease that points release() at the resource. */
  private syntheticLease(resource: ManagedResource, leaseId: string | undefined): ComputeLease {
    const nowIso = isoFromClock(this.clock);
    const expires = resource.labels[EcfLabel.expiresAt] ?? nowIso;
    return ComputeLeaseSchema.parse({
      lease_id: leaseId ?? `sweeper:${resource.resource_id}`,
      epoch: 1,
      provider: resource.provider,
      account: "",
      resource_class: "elastic",
      resource_id: resource.resource_id,
      region: resource.region,
      expires_at: Number.isNaN(millisOf(expires)) ? nowIso : expires,
      idempotency_key: `sweeper:${resource.resource_id}`,
      created_at: resource.created_at ?? nowIso,
      updated_at: nowIso,
      state: "Releasing",
    });
  }
}

function toItem(plan: Plan, reason: string = plan.reason): SweepItem {
  const item: SweepItem = {
    provider: plan.provider.name,
    resource_id: plan.resource.resource_id,
    region: plan.resource.region,
    reason,
  };
  if (plan.leaseId !== undefined) item.lease_id = plan.leaseId;
  return item;
}
