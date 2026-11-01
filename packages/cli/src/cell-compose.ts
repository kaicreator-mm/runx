/**
 * v0.6.3 C05: one immutable Cell view shared by CLI and Admin composition.
 *
 * This module is deliberately pure. It does not create a second CP/lease
 * authority, fetch secrets, read the environment, or mutate a running lease.
 * C02/C03 own physical launch/ready; CP Store owns persisted lease snapshots.
 */
import {
  CellProfileSchema,
  buildWorkerLaunchPlan,
  effectiveCellRevision,
  redactCellProfileForEvidence,
  EcfError,
  type CellProfile,
  type WorkerLaunchPlan,
} from "@ecf/contracts";
import type { CliConfig } from "./config.ts";

export interface EffectiveCellComposition {
  readonly profile: CellProfile;
  readonly configRevision: string;
  readonly diagnostics: Readonly<Record<string, unknown>>;
  /** This is the immutable policy for a *new* lease, not a live worker patch. */
  forNewLease(leaseId: string): WorkerLaunchPlan;
}

/**
 * Never use an inert standalone Admin's memory-store state to deduce CP
 * authority. Only the trusted CliConfig source decides the Cell revision.
 * The captured profile is re-parsed and copied, so config reloads cannot
 * retroactively alter an existing lease launch plan.
 */
function deepFreezeValue<T>(input: T): T {
  if (input !== null && typeof input === "object" && !Object.isFrozen(input)) {
    for (const value of Object.values(input as object)) deepFreezeValue(value);
    Object.freeze(input);
  }
  return input;
}

export function resolveEffectiveCell(config: CliConfig): EffectiveCellComposition | null {
  if (config.cell == null) return null;
  const profile = deepFreezeValue(CellProfileSchema.parse(config.cell));

  // These legacy CP settings still have direct effects. A contradictory Cell
  // must fail before either Admin or CP composes, not silently allow a split
  // brain from two independently parsed configuration groups.
  if (profile.topology.publicIp !== config.network.publicIp) {
    throw new EcfError(
      "validation",
      "Cell topology.publicIp and legacy network.publicIp disagree; migrate explicitly before activation",
    );
  }
  if (config.tuning.leaseTtlSeconds != null &&
      config.tuning.leaseTtlSeconds !== profile.scaling.leaseTtlSeconds) {
    throw new EcfError(
      "validation",
      "Cell scaling.leaseTtlSeconds conflicts with legacy tuning.leaseTtlSeconds; no implicit clock override",
    );
  }
  if (profile.provider === "fake" && !config.providers.fake) {
    throw new EcfError("validation", "effective fake Cell requires providers.fake, not an implicit dev backend");
  }
  if (profile.provider === "aliyun" && config.providers.aliyun == null) {
    throw new EcfError("validation", "effective aliyun Cell requires providers.aliyun");
  }
  if (profile.provider === "tencent" && config.providers.tencent == null) {
    throw new EcfError("validation", "effective tencent Cell requires providers.tencent");
  }

  const configRevision = effectiveCellRevision(profile);
  const diagnostics = deepFreezeValue({
    ...redactCellProfileForEvidence(profile),
    configRevision,
  });
  return Object.freeze({
    profile,
    configRevision,
    diagnostics,
    forNewLease(leaseId: string) {
      if (!leaseId || leaseId.trim() !== leaseId) {
        throw new EcfError("validation", "new Cell lease requires a valid non-empty lease ID");
      }
      return buildWorkerLaunchPlan({ profile, leaseId });
    },
  });
}

/**
 * Strict clock identity: only these three durations are present in the
 * currently frozen Cell schema. Acquire timeout, ready timeout, reconcile
 * window and failure backoff have distinct semantics and must NEVER be
 * auto-derived from lease TTL/idle timeout here. Their separate plumbing is
 * a downstream integration gate, not a hidden fallback.
 */
export function configuredCellClocks(cell: EffectiveCellComposition): Readonly<{
  leaseTtlSeconds: number;
  idleTimeoutSeconds: number;
  scaleIntervalMs: number;
}> {
  const p = cell.profile.scaling;
  return Object.freeze({
    leaseTtlSeconds: p.leaseTtlSeconds,
    idleTimeoutSeconds: p.idleTimeoutSeconds,
    scaleIntervalMs: p.scaleIntervalMs,
  });
}
