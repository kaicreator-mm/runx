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
