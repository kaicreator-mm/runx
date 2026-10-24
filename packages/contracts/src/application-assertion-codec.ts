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
 *
 * T02 (#605): a payload authenticated as carrying a canonical query adds the
 * dedicated `query_sha256` digest field (never concatenated with body/path
 * bytes — a distinct, strictly named JSON field). Payloads WITHOUT the field
 * serialize to exactly the historical bytes.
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
  query_sha256?: string;
}): string {
  return stableStringify({
    body_sha256: payload.body_sha256,
    expires_at: payload.expires_at,
    issued_at: payload.issued_at,
    method: payload.method,
    nonce: payload.nonce,
    operation_key: payload.operation_key,
    ...(payload.query_sha256 == null ? {} : { query_sha256: payload.query_sha256 }),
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
 * Domain-separation tag for the canonical authenticated query (T02, #605):
 * the query extension of the HMAC input domain, mirroring the subject binding
 * above. The query NEVER rides the proof concatenated with body/path bytes —
 * its canonical-query sha256 is covered by its own domain line, and a payload
 * without `query_sha256` proves exactly the historical bytes (no query line,
 * no query field).
 */
export const APPLICATION_QUERY_BINDING_DOMAIN = "application-assertion-query-v1";

/**
 * Canonical serialization of the query binding for HMAC coverage. Absent
 * query ⇒ the fixed `:null` line; a present query ⇒ its signed canonical
 * digest. The digest itself also rides the payload as the dedicated
 * `query_sha256` field, so the binding comparison at admission and the proof
 * input domain agree on the same value.
 */
export function applicationQueryBindingInput(querySha256: string | null | undefined): string {
  return `${APPLICATION_QUERY_BINDING_DOMAIN}:${querySha256 ?? "null"}`;
}

/**
 * HMAC-SHA256 proof over the canonical payload PLUS the canonical principal
 * subject (#214 subject binding) PLUS — only when the payload carries
 * `query_sha256` — the canonical query binding line (T02, #605). `subject ==
 * null | undefined` signs the canonical absent line; a payload without
 * `query_sha256` produces byte-identical output to the historical codec. The
 * verifier recomputes identically from the values that actually ride the
 * envelope, so a query added, removed or altered after signing fails the
 * proof check closed.
 */
export function applicationAssertionProof(
  secret: string,
  payload: Parameters<typeof applicationAssertionSigningInput>[0],
  subject?: ApplicationPrincipalSubject | null,
): string {
  const hmac = createHmac("sha256", secret)
    .update(applicationAssertionSigningInput(payload))
    .update("\n")
    .update(applicationSubjectBindingInput(subject ?? null));
  if (payload.query_sha256 != null) {
    hmac.update("\n").update(applicationQueryBindingInput(payload.query_sha256));
  }
  return hmac.digest("hex");
}


