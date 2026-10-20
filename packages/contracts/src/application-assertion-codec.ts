/** Single source of truth for the historical Admin/CP assertion bytes.
 * Codec only: verification authority, key currentness, nonce, clock, tenants
 * and role admission remain in their original Admin/CP modules.
 */
import { createHmac } from "node:crypto";
import { stableStringify } from "./common.ts";
import type { ApplicationPrincipalSubject } from "./application-api.ts";

/**
 * Canonical serialization of the frozen payload over which the HMAC proof is
 * computed. Single shared byte representation used by the Admin signer and CP verifier;
 * any divergence fails the proof check closed.
 */
export function applicationAssertionSigningInput(payload: {
  method: string;
  path: string;
  body_sha256: string;
  tenant: string;
  role: string;
  issued_at: string;
  expires_at: string;
  nonce: string;
  operation_key: string;
}): string {
  return stableStringify({
    body_sha256: payload.body_sha256,
    expires_at: payload.expires_at,
    issued_at: payload.issued_at,
    method: payload.method,
    nonce: payload.nonce,
    operation_key: payload.operation_key,
    path: payload.path,
    role: payload.role,
    tenant: payload.tenant,
  });
}

/**
 * Domain-separation tag for the principal-subject binding (#214, PR #213
 * review F1): the subject extension of the HMAC input domain. The frozen S0
 * `ApplicationAssertionPayload` schema is `.strict()` and cannot carry a
 * subject field, so the subject is covered by extending the HMAC input domain
 * instead — the proof is computed over the canonical payload serialization,
 * a single `\n` separator (collision-free: stableStringify JSON-escapes
 * newlines inside strings) and this canonical subject line. The shared codec ensures identical signing and verification bytes.
 */
export const APPLICATION_SUBJECT_BINDING_DOMAIN = "application-assertion-subject-v1";

/**
 * Canonical serialization of the principal subject for HMAC coverage. Absent
 * subject ⇒ the fixed `:null` line (read-style flows signed before the subject
 * existed stay verifiable); a present subject ⇒ its full canonical identity
 * (kind + subject_id + username/credential_name, nullish display fields
 * normalized to null). Any on-the-wire alteration of any subject field
 * produces a different line and therefore fails the proof check closed.
 */
export function applicationSubjectBindingInput(subject: ApplicationPrincipalSubject | null | undefined): string {
  if (subject == null) {
    return `${APPLICATION_SUBJECT_BINDING_DOMAIN}:null`;
  }
  return `${APPLICATION_SUBJECT_BINDING_DOMAIN}:${stableStringify({
    credential_name: subject.kind === "machine" ? (subject.credential_name ?? null) : null,
    kind: subject.kind,
    subject_id: subject.subject_id,
    username: subject.kind === "user" ? (subject.username ?? null) : null,
  })}`;
}

/**
 * HMAC-SHA256 proof over the canonical payload PLUS the canonical principal
 * subject (#214 subject binding). `subject == null | undefined` signs the
 * canonical absent line; the verifier recomputes identically from the value
 * that actually rides the envelope, so a subject that was added, removed or
 * altered after signing fails the proof check closed.
 */
export function applicationAssertionProof(
  secret: string,
  payload: Parameters<typeof applicationAssertionSigningInput>[0],
  subject?: ApplicationPrincipalSubject | null,
): string {
  return createHmac("sha256", secret)
    .update(applicationAssertionSigningInput(payload))
    .update("\n")
    .update(applicationSubjectBindingInput(subject ?? null))
    .digest("hex");
}


