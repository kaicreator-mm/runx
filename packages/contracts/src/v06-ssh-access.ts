/**
 * v0.6 SSH S1 — strictly scoped public-Gateway to private-instance admission.
 * These pure contracts do NOT issue grants, discover trusted host keys, or
 * supervise live OpenSSH sessions. Those effects remain CP/Gateway authority.
 */
import { isIP } from "node:net";
import { z } from "zod";
import { IdSchema, TimestampSchema } from "./common.ts";

const Ref = z.string().trim().min(1).max(256);
const Fingerprint = z.string().regex(/^SHA256:[A-Za-z0-9+/=]{32,88}$/);
const Generation = z.number().int().positive();
const GrantTtlMs = 10 * 60 * 1000;

export function isV06PrivateSshTarget(address: string): boolean {
  if (isIP(address) !== 4) return false;
  const octets = address.split(".").map(Number);
  const [a, second] = octets;
  return a === 10 || (a === 172 && second! >= 16 && second! <= 31) ||
    (a === 192 && second === 168);
}

export const V06SshAccessGrantSchema = z.object({
  grant_id: IdSchema,
  effective_tenant: Ref,
  deployment_id: Ref,
  principal_ref: Ref,
  instance_id: IdSchema,
  owner_id: IdSchema,
  generation: Generation,
  lease_id: IdSchema,
  epoch: Generation,
  agent_incarnation_id: Ref,
  gateway_id: IdSchema,
  gateway_key_fingerprint: Fingerprint,
  /** Fingerprint of the user's unique gateway-login public key, NOT private key. */
  client_gateway_key_fingerprint: Fingerprint,
  target_private_ip: z.string().refine(isV06PrivateSshTarget),
  target_ssh_port: z.literal(22),
  target_host_key_fingerprint: Fingerprint,
  issued_at: TimestampSchema,
  expires_at: TimestampSchema,
  state: z.enum(["ACTIVE", "REVOKED", "EXPIRED"]),
  revision: Generation,
}).strict().superRefine((grant, ctx) => {
  const issued = Date.parse(grant.issued_at);
  const expires = Date.parse(grant.expires_at);
  if (!Number.isFinite(issued) || !Number.isFinite(expires) ||
      expires <= issued || expires - issued > GrantTtlMs) {
    ctx.addIssue({
      code: "custom", path: ["expires_at"],
      message: "SSH grant must expire within ten minutes of issuance",
    });
  }
});
export type V06SshAccessGrant = z.infer<typeof V06SshAccessGrantSchema>;

/** Exact current CP/Agent proof, resolved from provider/lease; never caller IP. */
export const V06SshTargetSnapshotSchema = z.object({
  instance_id: IdSchema,
  owner_id: IdSchema,
  generation: Generation,
  lease_id: IdSchema,
  epoch: Generation,
  agent_incarnation_id: Ref,
  target_private_ip: z.string().refine(isV06PrivateSshTarget),
  target_ssh_port: z.literal(22),
  target_host_key_fingerprint: Fingerprint,
  /** Ordinary delivered instances must not have direct Internet ingress. */
  public_ip: z.literal(false),
}).strict();
export type V06SshTargetSnapshot = z.infer<typeof V06SshTargetSnapshotSchema>;

export type V06SshGrantAdmission =
  | { admitted: true; instance_id: string; grant_id: string }
  | { admitted: false; reason: "DENIED" | "STALE_TARGET" | "CP_UNAVAILABLE" };

/** Verify exactly one existing CP-issued grant against a FRESH current owner.
 * The caller's authentication facts must come from the trusted CP boundary,
 * not SSH custom headers, user-provided IP/port, or opaque public keys alone.
 */
export function admitV06SshGrant(input: {
  grant: unknown;
  /** Must be obtained from current trusted CP/Agent state for this request. */
  current: unknown;
  now: string;
  cp_currentness_available: boolean;
  authenticated_principal_ref: string;
  effective_tenant: string;
  deployment_id: string;
  gateway_id: string;
  gateway_key_fingerprint: string;
  client_gateway_key_fingerprint: string;
}): V06SshGrantAdmission {
  if (!input.cp_currentness_available) {
    return { admitted: false, reason: "CP_UNAVAILABLE" };
  }
  const grant = V06SshAccessGrantSchema.safeParse(input.grant);
  const current = V06SshTargetSnapshotSchema.safeParse(input.current);
  if (!grant.success || !current.success) return { admitted: false, reason: "DENIED" };
  const g = grant.data, c = current.data;
  const now = Date.parse(input.now);
  if (!Number.isFinite(now) || now < Date.parse(g.issued_at) ||
      now >= Date.parse(g.expires_at) || g.state !== "ACTIVE" ||
      g.effective_tenant !== input.effective_tenant ||
      g.deployment_id !== input.deployment_id ||
      g.principal_ref !== input.authenticated_principal_ref ||
      g.gateway_id !== input.gateway_id ||
      g.gateway_key_fingerprint !== input.gateway_key_fingerprint ||
      g.client_gateway_key_fingerprint !== input.client_gateway_key_fingerprint) {
    return { admitted: false, reason: "DENIED" };
  }
  if (g.instance_id !== c.instance_id ||
      g.owner_id !== c.owner_id ||
      g.generation !== c.generation ||
      g.lease_id !== c.lease_id ||
      g.epoch !== c.epoch ||
      g.agent_incarnation_id !== c.agent_incarnation_id ||
      g.target_private_ip !== c.target_private_ip ||
      g.target_ssh_port !== c.target_ssh_port ||
      g.target_host_key_fingerprint !== c.target_host_key_fingerprint) {
    return { admitted: false, reason: "STALE_TARGET" };
  }
  return { admitted: true, instance_id: g.instance_id, grant_id: g.grant_id };
}
