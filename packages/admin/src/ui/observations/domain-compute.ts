/** CQ06B compute: mechanically moved pure domain projector (no owner I/O). */
import type { ConsoleObservation, ReadOutcome } from "./types.ts";
import { projectReadOutcome, resolveFreshness, incompleteWindowObservation } from "./core.ts";

// ---------------------------------------------------------------------------
// 资源→计算 — lease cost (modeled on `LeaseLike.offer` + measured usage)
// ---------------------------------------------------------------------------

export interface ComputeCostSource {
  lease_id: string;
  offer?: { instance_type?: string; price_per_hour?: number; currency?: string } | null;
  /** Real measured spending, when the owner actually accounted it. */
  usage: { measured_hours: number; amount: number; currency: string } | null;
  observedAt?: string;
}

export interface ComputeCostValue {
  lease_id: string;
  instance_type: string | null;
  offered_price_per_hour: number | null;
  offered_currency: string | null;
  spent_cost: { amount: number; currency: string; measured_hours: number } | null;
  spent_cost_measurement: "measured" | "not_measured";
}

export interface ComputeCostProjectionInput {
  objectId: string;
  tenant: string | null;
  outcome: ReadOutcome<ComputeCostSource>;
  now?: Date | string;
  maxAgeSeconds?: number;
}

/**
 * Compute cost projection: the offered price is a snapshot from the lease
 * offer; real spent cost exists only from measured usage. The offer NEVER
 * fills the spent-cost field.
 */
export function projectComputeCostObservation(
  input: ComputeCostProjectionInput,
): ConsoleObservation<ComputeCostValue | null> {
  const source = "control-plane:/v1/leases";
  // F296-P2-2: a half-declared window (maxAgeSeconds without now, or vice
  // versa) is incomplete — success reads fail closed to UNKNOWN with the
  // caller expiry preserved; failed reads keep UNAVAILABLE/DENIED.
  const { freshness, incomplete } = resolveFreshness(input.now, input.maxAgeSeconds);
  if (incomplete && input.outcome.kind === "ok") {
    return incompleteWindowObservation<ComputeCostValue>(
      input.objectId,
      "compute",
      source,
      input.tenant,
      input.outcome.observedAt,
      "owner_api",
    );
  }
  if (input.outcome.kind !== "ok") {
    return projectReadOutcome<ComputeCostSource>({
      objectId: input.objectId,
      ownerDomain: "compute",
      source,
      tenant: input.tenant,
      outcome: input.outcome,
      freshness,
    }) as ConsoleObservation<ComputeCostValue | null>;
  }
  const raw = input.outcome.value;
  const value: ComputeCostValue = {
    lease_id: raw.lease_id,
    instance_type: raw.offer?.instance_type ?? null,
    offered_price_per_hour: raw.offer?.price_per_hour ?? null,
    offered_currency: raw.offer?.currency ?? null,
    spent_cost: raw.usage ? { amount: raw.usage.amount, currency: raw.usage.currency, measured_hours: raw.usage.measured_hours } : null,
    spent_cost_measurement: raw.usage ? "measured" : "not_measured",
  };
  return projectReadOutcome<ComputeCostValue>({
    objectId: input.objectId,
    ownerDomain: "compute",
    source,
    tenant: input.tenant,
    outcome: { kind: "ok", value, observedAt: input.outcome.observedAt },
    freshness,
  });
}

