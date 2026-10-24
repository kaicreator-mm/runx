/**
 * runx v0.6 E01 — Service STOP/EXECUTE control over existing Environment
 * ownership. CP and agent have one operation/allocator; this is a narrow
 * exact-owner command boundary, NOT a service scheduler.
 *
 * Route eligibility is revoked before drain/kill. Failed revocation or
 * ambiguous termination never claims STOPPED / replacement readiness.
 */
import {
  V06ServiceSchema, V06ServiceExecutionControlSchema, admitV06ServiceStop,
} from "../../contracts/src/v06-service.ts";
import type { V06Service, V06ServiceExecutionControl } from "../../contracts/src/v06-service.ts";
import type { SqliteStore } from "./store/sqlite.ts";

export interface V06ServiceObservedOwner {
  execution_id: string;
  lease_id: string;
  epoch: number;
  generation: number;
  owner_id: string;
  agent_incarnation_id: string;
}
export interface V06ServiceControlPorts {
  getCurrentOwner: (envId: string) => Promise<V06ServiceObservedOwner | null>;
  /** Must synchronously invalidate future route admissions; provider withdrawal alone is insufficient. */
  revokeIngress: (serviceId: string, owner: V06ServiceObservedOwner) => Promise<boolean>;
  /** Existing Environment EXECUTE owner channel with exact tuple; no alternate executor. */
  drainAndStop: (command: V06ServiceExecutionControl) => Promise<"TERMINATED" | "DRAINING" | "AMBIGUOUS">;
  /** Confirms exact container and gate/holder teardown; not merely command ack. */
  verifyTerminated: (command: V06ServiceExecutionControl) => Promise<boolean>;
}
export type V06StopDisposition =
  | { state: "STOPPED"; control_key: string }
  | { state: "DRAINING" | "AMBIGUOUS" | "BLOCKED"; reason: string };

export async function stopV06Service(input: {
  service: V06Service;
  control: V06ServiceExecutionControl;
}, ports: V06ServiceControlPorts): Promise<V06StopDisposition> {
  const service = V06ServiceSchema.parse(input.service);
  const control = V06ServiceExecutionControlSchema.parse(input.control);
  if (service.service_id !== control.service_id || control.operation !== "DRAIN_AND_STOP") {
    return { state: "BLOCKED", reason: "service control is not a stop intent" };
  }
  if (service.observed_health === "STOPPED") {
    // Idempotent observation only when the very same execution is already
    // terminal. This does not issue a second stop or mark a new owner terminal.
    if (service.execution_id === control.execution_id &&
        service.admitted_owner_lease_id === control.lease_id &&
        service.admitted_owner_epoch === control.epoch) {
      return { state: "STOPPED", control_key: control.control_key };
    }
    return { state: "BLOCKED", reason: "terminal observation does not match current owner" };
  }
  const owner = await ports.getCurrentOwner(control.env_id);
  if (owner == null || owner.generation !== control.generation ||
      owner.owner_id !== control.owner_id ||
      owner.agent_incarnation_id !== control.agent_incarnation_id ||
      !admitV06ServiceStop({
        control, service, current_execution_id: owner.execution_id,
        current_lease_id: owner.lease_id, current_epoch: owner.epoch,
      })) {
    return { state: "BLOCKED", reason: "service owner is stale or unavailable" };
  }
  // No drain/terminate happens until local ingress currentness denies every
  // new request; a cloud route withdraw request/receipt is insufficient.
  if (!await ports.revokeIngress(control.service_id, owner)) {
    return { state: "BLOCKED", reason: "route revocation unavailable" };
  }
  const disposition = await ports.drainAndStop(control);
  if (disposition === "AMBIGUOUS") return { state: "AMBIGUOUS", reason: "stop outcome uncertain" };
  if (disposition === "DRAINING") return { state: "DRAINING", reason: "exact execution still draining" };
  // Termination only counts when the same owner is no longer alive.
  const after = await ports.getCurrentOwner(control.env_id);
  if (after != null && (after.execution_id !== owner.execution_id ||
      after.lease_id !== owner.lease_id || after.epoch !== owner.epoch ||
      after.agent_incarnation_id !== owner.agent_incarnation_id)) {
    return { state: "AMBIGUOUS", reason: "owner changed during termination verification" };
  }
  if (!await ports.verifyTerminated(control)) {
    return { state: "AMBIGUOUS", reason: "exact execution teardown not proven" };
  }
  return { state: "STOPPED", control_key: control.control_key };
}

/**
 * Durable idempotency for Service STOP. Existing K01 product projections are
 * only a journal: the Environment/Lease and physical agent remain authorities.
 * A claimed but interrupted effect becomes AMBIGUOUS and cannot be replayed
 * blindly. No second Service scheduler, no new schema.
 */
export async function stopV06ServiceOnce(input: {
  service: V06Service;
  control: V06ServiceExecutionControl;
  effective_tenant: string;
  now: () => string;
}, ports: V06ServiceControlPorts, store: Pick<SqliteStore,
  "createV06ProductRecord" | "compareAndSwapV06ProductRecord" | "getV06ProductRecord"
>): Promise<V06StopDisposition> {
  const service = V06ServiceSchema.parse(input.service);
  const control = V06ServiceExecutionControlSchema.parse(input.control);
  const selector = {
    effective_tenant: input.effective_tenant,
    record_kind: "effect_receipt" as const,
    record_id: `service-stop:${control.control_key}`,
  };
  const payload = {
    service_id: service.service_id, env_id: control.env_id,
    execution_id: control.execution_id, owner_id: control.owner_id,
    generation: control.generation, lease_id: control.lease_id, epoch: control.epoch,
    agent_incarnation_id: control.agent_incarnation_id,
    operation: control.operation, desired_revision: control.desired_revision,
  };
  // K01 makes (tenant,kind,record_id) + request key immutable. A mismatched
  // replay is a conflict; even a matching concurrent replay must lose CAS.
  const entry = store.createV06ProductRecord({
    ...selector, state: "ADMITTED", payload,
    create_request_key: selector.record_id,
    created_at: input.now(), updated_at: input.now(),
  });
  // #537: before accepting any replay, compare the immutable receipt payload
  // against this exact control; a same-key record for a different intent is
  // never reconciled or advanced.
  const receipt = entry.payload;
  if (receipt == null || typeof receipt !== "object" || Array.isArray(receipt) ||
      Object.keys(receipt).length !== Object.keys(payload).length ||
      !Object.entries(payload).every(([key, value]) =>
        (receipt as Record<string, unknown>)[key] === value)) {
    return { state: "AMBIGUOUS", reason: "stop receipt intent does not match exact control" };
  }
  if (entry.state === "STOPPED") return { state: "STOPPED", control_key: control.control_key };
  if (entry.state === "DRAINING") {
    // DRAINING is not a terminal receipt: STOP was already issued, so a
    // same-key retry must never send another command. It only observes the
    // exact owner and the actual container/gate teardown. RevokeIngress
    // already succeeded before the original DRAINING receipt was written.
    try {
      const owner = await ports.getCurrentOwner(control.env_id);
      if (owner != null && (owner.execution_id !== control.execution_id ||
          owner.owner_id !== control.owner_id || owner.generation !== control.generation ||
          owner.lease_id !== control.lease_id || owner.epoch !== control.epoch ||
          owner.agent_incarnation_id !== control.agent_incarnation_id)) {
        return { state: "AMBIGUOUS", reason: "Service owner drift during stop reconciliation" };
      }
      if (!await ports.verifyTerminated(control)) {
        return { state: "DRAINING", reason: "exact execution still draining" };
      }
      store.compareAndSwapV06ProductRecord({
        ...selector, expected_revision: entry.revision, next_state: "STOPPED",
        next_payload: payload, updated_at: input.now(),
      });
      return { state: "STOPPED", control_key: control.control_key };
    } catch {
      return { state: "AMBIGUOUS", reason: "stop reconciliation unavailable or raced" };
    }
  }
  // BLOCKED is a pre-effect refusal (no STOP command was issued): a retry may
  // claim a new attempt and re-verify owner and ingress. CLAIMED/AMBIGUOUS
  // records may hold issued-but-unverified external effects and are never
  // blindly replayed.
  if (!(entry.revision === 1 && entry.state === "ADMITTED") &&
      entry.state !== "BLOCKED") {
    return { state: "AMBIGUOUS", reason: "previous stop attempt requires reconciliation" };
  }
  let claimRevision: number;
  try {
    const claimed = store.compareAndSwapV06ProductRecord({
      ...selector, expected_revision: entry.revision, next_state: "CLAIMED",
      next_payload: payload, updated_at: input.now(),
    });
    claimRevision = claimed.revision;
  } catch {
    return { state: "AMBIGUOUS", reason: "concurrent or interrupted stop must be reconciled" };
  }
  let outcome: V06StopDisposition;
  try {
    outcome = await stopV06Service({ service, control }, ports);
  } catch {
    outcome = { state: "AMBIGUOUS", reason: "stop handler failed after durable claim" };
  }
  try {
    store.compareAndSwapV06ProductRecord({
      ...selector, expected_revision: claimRevision, next_state: outcome.state,
      next_payload: payload, updated_at: input.now(),
    });
  } catch {
    // External termination may have succeeded; loss of durable outcome
    // must not report STOPPED to a caller or automatically run again.
    return { state: "AMBIGUOUS", reason: "stop outcome persistence unverified" };
  }
  return outcome;
}
