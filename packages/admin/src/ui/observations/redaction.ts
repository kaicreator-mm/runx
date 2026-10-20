/** CQ06A: one secret scrubber plus a bounded transport error taxonomy. */
// ---------------------------------------------------------------------------
// Secret hygiene (no credential echo)
// ---------------------------------------------------------------------------

const SECRET_KEY_PATTERN =
  /token|secret|password|passwd|authorization|cookie|private[-_]?key|api[-_]?key|credential|signature/i;

/**
 * F289-02: a projected map KEY is an output field like any other and must
 * never echo credential material (e.g. `by_state["token=<secret>"]` — the
 * r1–r3 scrubbers cleaned values under secret-like keys but copied keys
 * verbatim). A bare standard field name ("api_key", "ssh_private_key")
 * survives as a key with its value redacted; a key that EMBEDS a value
 * shape (separator/pair material beyond the bare identifier, e.g.
 * "token=…", "DB_PASSWORD: …") is dropped to a fixed bucket and echoes
 * nothing.
 */
const BARE_IDENTIFIER_KEY = /^[A-Za-z0-9_-]+$/;

function sanitizeProjectedKey(key: string): string {
  if (SECRET_KEY_PATTERN.test(key) && !BARE_IDENTIFIER_KEY.test(key)) return "[REDACTED_KEY]";
  return redactCredentialMaterial(key);
}

/**
 * Deep-copy `value` replacing values under secret-like keys with
 * "[REDACTED]", scrubbing credential material from string leaves AND from
 * every projected map KEY (F289-02). Key-based, conservative, and never
 * echoes the original material anywhere in a projection.
 */
export function redactSecretMaterial<T>(value: T): T {
  return walkSecrets(value, new WeakSet<object>()) as T;
}

function walkSecrets(raw: unknown, seen: WeakSet<object>): unknown {
  // F284-01: string leaves are credential-scrubbed too — credential material
  // can ride under a non-secret key ("description": "Authorization: Bearer …").
  if (typeof raw === "string") return redactCredentialMaterial(raw);
  if (typeof raw !== "object" || raw === null) return raw;
  if (raw instanceof Date) return raw;
  if (seen.has(raw)) return "[circular]";
  seen.add(raw);
  if (Array.isArray(raw)) return raw.map((item) => walkSecrets(item, seen));
  const out: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(raw as Record<string, unknown>)) {
    // F289-02: the key path is sanitized at the same boundary as the values.
    out[sanitizeProjectedKey(key)] = SECRET_KEY_PATTERN.test(key) ? "[REDACTED]" : walkSecrets(child, seen);
  }
  return out;
}

/**
 * F273-01 + F284-01: string-level credential scrubber applied to EVERY
 * projected free text (detail lines, object_id, provenance source/tenant/
 * observed_at and every string leaf inside projected values). Scrubs URL
 * query credentials, Authorization/Bearer challenges, `key=value`/`key:
 * value` secret pairs (including env-style keys like `DB_PASSWORD=`), bare
 * credential keywords followed by a token-shaped value, and userinfo in
 * URLs. Non-secret text is preserved.
 */
export function redactCredentialMaterial(text: string): string {
  return text
    // URL query parameters carrying credentials: ?token=...&api_key=...
    .replace(
      /([?&][A-Za-z0-9_.-]*(?:token|secret|password|passwd|api[-_]?key|access[-_]?key|credential|auth|signature|sid|bearer)[A-Za-z0-9_.-]*=)[^&\s]+/gi,
      "$1[REDACTED]",
    )
    // Authorization-style header/challenge: "Authorization: Bearer xxx"
    .replace(/(authorization[ \t]*[:=][ \t]*)\S+(?:[ \t]+\S+)?/gi, "$1[REDACTED]")
    // F284-01: bare Bearer challenges with or without the header prefix
    // ("...:Bearer xxx", "Bearer xxx"). The credential must be token-shaped
    // (8+ token characters including a digit) so ordinary prose survives.
    .replace(
      /\b(bearer)[ \t]+(?=[A-Za-z0-9._~+/=-]{8,})(?=[A-Za-z0-9._~+/=-]*[0-9])([A-Za-z0-9._~+/=-]+)/gi,
      "$1 [REDACTED]",
    )
    // key=value / key: value pairs whose KEY contains a credential keyword:
    // "token=abc", "DB_PASSWORD: xyz", "x-api-key=...". F284-01: containment
    // match (the r2 exact-keyword form missed env-style keys); the value must
    // be token-shaped with a digit so uppercase diagnostic codes followed by
    // prose ("TELEMETRY_AUTHORITY_UNPROVEN: telemetry ...") are not mangled.
    .replace(
      /([A-Za-z0-9_.-]*(?:token|secret|password|passwd|api[-_]?key|access[-_]?key|credential|auth|signature|sid|bearer)[A-Za-z0-9_.-]*)([ \t]*[:=][ \t]*)(?=[^\s&]{8,})(?=[^\s&]*[0-9])[^\s&]+/gi,
      "$1$2[REDACTED]",
    )
    // F284-01: credential keyword followed by a token-shaped value even
    // without a separator ("token abc123...", "apikey sk-...").
    .replace(
      /\b(access[_-]?token|auth[_-]?token|refresh[_-]?token|session[_-]?token|api[-_]?key|apikey|token|secret|password|passwd|credential|cookie|sid)[ \t]+(?=[A-Za-z0-9._~+/=-]{8,})(?=[A-Za-z0-9._~+/=-]*[0-9])([A-Za-z0-9._~+/=-]+)/gi,
      "$1 [REDACTED]",
    )
    // userinfo in URLs: https://user:pass@host
    .replace(/([a-z][a-z0-9+.-]*:\/\/)([^/\s:@]+):([^/\s@]+)@/gi, "$1[REDACTED]:[REDACTED]@");
}

/**
 * F273-01 + F284-01: bounded non-sensitive transport error taxonomy. The
 * allow-list is strictly FINITE — there is deliberately no wildcard arm
 * (the former `ERR_[A-Z0-9_]{3,30}` let an attacker-controlled message mint
 * codes like `ERR_<credential>`); an unrecognized error name, including any
 * unknown `ERR_*` shape, falls back to the generic `transport_error` code.
 * The raw transport message (which can embed URLs, headers or credentials)
 * is never echoed either way.
 */
const TRANSPORT_ERROR_CODE_PATTERN =
  /\b(ECONNREFUSED|ECONNRESET|ECONNABORTED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|ENETRESET|EPROTO|EPIPE|EACCES|ABORT_ERR|CERT_HAS_EXPIRED|DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT_IN_CHAIN|UNABLE_TO_VERIFY_LEAF_SIGNATURE|ERR_TLS_CERT_ALTNAME_INVALID)\b/;

export function transportErrorCode(message: string): string {
  const match = TRANSPORT_ERROR_CODE_PATTERN.exec(String(message ?? ""));
  return match?.[1] ?? "transport_error";
}

