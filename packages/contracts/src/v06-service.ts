/**
 * v0.6 C05 — stable Service intent and fail-closed Exposure routing contracts.
 *
 * P0 Service runs on existing admitted Docker/OCI Environment EXECUTE with
 * one current Lease/epoch, never a second allocator or operation scheduler.
 * The Cell ingress guard is an enforcement component, not identity authority.
 * These pure checks do not claim physical ingress route fencing is installed.
 */
import { z } from "zod";
import { IdSchema, TimestampSchema } from "./common.ts";

export const V06_SERVICE_CONTRACT_VERSION = "0.6.0-c05-r0" as const;
const Ref = z.string().trim().min(1).max(256);
const Generation = z.number().int().positive();

export const V06ServiceSchema = z.object({
  service_id: IdSchema,
  desired_state: z.enum(["RUNNING", "STOPPED"]),
  environment_id: IdSchema,
  /** P0 long-running service is Docker gated OCI only. */
  oci_runtime_revision_ref: Ref,
  execution_id: IdSchema.nullable(),
  owner_id: IdSchema.nullable(),
  generation: Generation.nullable(),
  admitted_owner_lease_id: IdSchema.nullable(),
  admitted_owner_epoch: Generation.nullable(),
  agent_incarnation_id: Ref.nullable(),
  observed_health: z.enum(["UNKNOWN", "READY", "UNHEALTHY", "DRAINING", "STOPPED", "AMBIGUOUS"]),
}).strict();
export type V06Service = z.infer<typeof V06ServiceSchema>;

export const V06ServiceExecutionControlSchema = z.object({
  service_id: IdSchema,
  env_id: IdSchema,
  execution_id: IdSchema,
  owner_id: IdSchema,
  generation: Generation,
  lease_id: IdSchema,
  epoch: Generation,
  agent_incarnation_id: Ref,
  operation: z.enum(["DRAIN_AND_STOP", "VERIFY_TERMINATED"]),
  control_key: Ref,
  desired_revision: Ref,
  drain_deadline: TimestampSchema,
}).strict();
export type V06ServiceExecutionControl = z.infer<typeof V06ServiceExecutionControlSchema>;

export const V06ExposureRoutePlanSchema = z.object({
  exposure_id: IdSchema,
  service_id: IdSchema,
  effective_tenant: Ref,
  deployment_id: Ref,
  visibility: z.enum(["private", "authenticated", "public"]),
  protocol: z.enum(["https", "http"]),
  public_visibility_approved: z.boolean(),
  policy_revision: Ref,
  generation: Generation,
  lease_id: IdSchema,
  epoch: Generation,
  owner_id: IdSchema,
  agent_incarnation_id: Ref,
  execution_id: IdSchema,
  /** External route always terminates at the approved Cell ingress guard. */
  route_target: z.literal("cell_ingress_guard"),
  approved_cell_ingress_identity: Ref,
  private_target_ref: z.string().regex(/^cell-private:[a-zA-Z0-9._-]+$/),
  route_generation: Generation,
  expires_at: TimestampSchema,
  receipt_nonce: Ref,
}).strict().superRefine((route, ctx) => {
  if (route.visibility === "public" && !route.public_visibility_approved) {
    ctx.addIssue({ code: "custom", path: ["public_visibility_approved"], message: "public exposure requires explicit authorization" });
  }
});
export type V06ExposureRoutePlan = z.infer<typeof V06ExposureRoutePlanSchema>;

export const V06ExposureRouteReceiptSchema = z.object({
  exposure_id: IdSchema,
  route_generation: Generation,
  owner_id: IdSchema,
  lease_id: IdSchema,
  epoch: Generation,
  agent_incarnation_id: Ref,
  observed_cell_ingress_identity: Ref,
  verified_target_ref: Ref,
  active_until: TimestampSchema,
  observed_health: z.enum(["healthy", "unknown", "failed"]),
}).strict();
export type V06ExposureRouteReceipt = z.infer<typeof V06ExposureRouteReceiptSchema>;

export type V06IngressAdmission =
  | { admitted: true; exposure_id: string; route_generation: number }
  | { admitted: false; reason: "CP_UNAVAILABLE"|"STALE_ROUTE"|"ROUTE_EXPIRED"|"POLICY_DENIED"|"GUARD_UNVERIFIED" };

/**
 * Called for EACH new externally admitted request/connection, not only during
 * provider ensure/withdraw. CP must provide a strongly current owner tuple;
 * an unbounded cached tuple or cloudflared process health is insufficient.
 */
export function admitV06IngressRequest(input: {
  route: V06ExposureRoutePlan;
  now: string;
  cp_currentness_available: boolean;
  cell_guard_enforcing: boolean;
  current: Pick<V06ExposureRoutePlan,
    "exposure_id"|"service_id"|"effective_tenant"|"deployment_id"|
    "visibility"|"protocol"|"public_visibility_approved"|"policy_revision"|
    "generation"|"lease_id"|"epoch"|"owner_id"|"agent_incarnation_id"|
    "execution_id"|"approved_cell_ingress_identity"|"private_target_ref"|"route_generation">;
}): V06IngressAdmission {
  const { route: r, current: c } = input;
  if (!input.cp_currentness_available) return { admitted: false, reason: "CP_UNAVAILABLE" };
  if (!input.cell_guard_enforcing || r.route_target !== "cell_ingress_guard") {
    return { admitted: false, reason: "GUARD_UNVERIFIED" };
  }
  if (Number.isNaN(Date.parse(input.now)) || Date.parse(r.expires_at) <= Date.parse(input.now)) {
    return { admitted: false, reason: "ROUTE_EXPIRED" };
  }
  if (r.visibility === "public" && !r.public_visibility_approved) {
    return { admitted: false, reason: "POLICY_DENIED" };
  }
  if (r.exposure_id !== c.exposure_id || r.service_id !== c.service_id ||
      r.effective_tenant !== c.effective_tenant || r.deployment_id !== c.deployment_id ||
      r.visibility !== c.visibility || r.protocol !== c.protocol ||
      r.public_visibility_approved !== c.public_visibility_approved ||
      r.policy_revision !== c.policy_revision) {
    return { admitted: false, reason: "POLICY_DENIED" };
  }
  if (r.approved_cell_ingress_identity !== c.approved_cell_ingress_identity) {
    return { admitted: false, reason: "GUARD_UNVERIFIED" };
  }
  if (r.generation !== c.generation || r.lease_id !== c.lease_id ||
      r.epoch !== c.epoch || r.owner_id !== c.owner_id ||
      r.agent_incarnation_id !== c.agent_incarnation_id ||
      r.execution_id !== c.execution_id || r.route_generation !== c.route_generation ||
      r.private_target_ref !== c.private_target_ref) {
    return { admitted: false, reason: "STALE_ROUTE" };
  }
  return { admitted: true, exposure_id: r.exposure_id, route_generation: r.route_generation };
}

export function admitV06ServiceStop(input: {
  control: V06ServiceExecutionControl;
  service: V06Service;
  current_execution_id: string;
  current_lease_id: string;
  current_epoch: number;
}): boolean {
  const { service: s, control: c } = input;
  return s.service_id === c.service_id && s.environment_id === c.env_id &&
    s.execution_id === c.execution_id && s.owner_id === c.owner_id &&
    s.generation === c.generation &&
    s.admitted_owner_lease_id === c.lease_id && s.admitted_owner_epoch === c.epoch &&
    s.agent_incarnation_id === c.agent_incarnation_id &&
    input.current_execution_id === c.execution_id &&
    input.current_lease_id === c.lease_id && input.current_epoch === c.epoch;
}
