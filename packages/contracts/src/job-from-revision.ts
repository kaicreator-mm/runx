/**
 * C01 (#262) — Typed successor Job-from-Revision contract (v0.5.1, S0 intact).
 *
 * L2 §8 A02 / §9 F255-02: the Console successor workload request enumerates
 * ONLY the frozen JobSpec building blocks — required `revision_id`,
 * `idempotency_key`, `compute`, `execution`, optional `network`, `storage` —
 * and strictly rejects `tenant`, `runtime`, `image`, `digest`, `repository`,
 * `publication`, `role`, `isAdmin` and any unknown top-level key. Effective
 * tenant, published Revision authority and OCI runtime/digest derivation
 * belong to the CP runtime; the verified principal is supplied by the
 * authenticated adapter, never by this body.
 *
 * This module is a standalone, additive v0.5.1 contract: it reuses the frozen
 * building-block schemas from compute.ts/job.ts/network.ts/io.ts verbatim (no
 * duplicated compute/execution/network model), does NOT use the frozen S0
 * `ApplicationActionSchema` enum/matcher, and introduces no scheduler, HTTP
 * route, signing (the HMAC successor is C02/A01), store or provider effect.
 *
 * Canonicalization rule (F255-02): one owner function projects the
 * parsed/default-filled workload into the canonical accepted intent; the
 * fingerprint over that intent must NOT collapse semantically distinct
 * command/argv order, env values, side effects, compute, network or storage,
 * while semantically equivalent defaults (omitted vs `{}` vs explicit
 * default values, nullish vs absent) must replay identically.
 */
import { z } from "zod";
import {
  IdSchema,
  TimestampSchema,
  sanitizeErrorText,
  sha256Hex,
  stableStringify,
  type Timestamp,
} from "./common.ts";
import { ComputeRequirementSchema } from "./compute.ts";
import { NetworkSpecSchema } from "./network.ts";
import { StorageRefsSchema } from "./io.ts";
import { ExecutionSpecSchema } from "./job.ts";

/** Versioned wire identity of this successor contract (v0.5.1 C01). */
export const JOB_FROM_REVISION_CONTRACT_VERSION = "0.5.1-jfr001-r1" as const;

/**
 * Identity version mixed into every fingerprint: a future breaking change to
 * the canonical projection must change this so old fingerprints never collide
 * with new ones.
 */
export const JOB_FROM_REVISION_IDENTITY_VERSION = 1 as const;

// ---------------------------------------------------------------------------
// Request — the only browser/consumer-authorable surface.
// ---------------------------------------------------------------------------

/**
 * Pre-parse, lossless wire-shape guard. Zod's frozen nested record parser can
 * silently omit reserved own keys before we fingerprint an accepted workload.
 * Inspect OWN properties before any projection, including non-enumerable keys.
 * Accessor/proxy/unsupported shapes fail closed without invoking their getters.
 * Valid requests keep their original identity version and fingerprint.
 */
const RESERVED_OWN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
function hasUnsafeOwnKey(input: unknown, seen = new WeakSet<object>(), depth = 0): boolean {
  if (input === null || typeof input !== "object") return false;
  if (depth > 64) return true;
  if (seen.has(input)) return false;
  seen.add(input);
  for (const key of Reflect.ownKeys(input)) {
    if (typeof key !== "string" || RESERVED_OWN_KEYS.has(key)) return true;
    const own = Object.getOwnPropertyDescriptor(input, key);
    if (!own || !("value" in own) || hasUnsafeOwnKey(own.value, seen, depth + 1)) return true;
  }
  return false;
}

const rejectUnsafeOwnKeys = z.unknown().superRefine((input, ctx) => {
  let unsafe = true;
  try {
    unsafe = hasUnsafeOwnKey(input);
  } catch {
    // A hostile Proxy or malformed non-JSON object must never bypass the guard.
  }
  if (unsafe) {
    ctx.addIssue({ code: "custom", message: "reserved or unsupported own property in request" });
  }
});

export const JobFromRevisionRequestSchema = rejectUnsafeOwnKeys.pipe(
  z
  .object({
    api_version: z.literal(JOB_FROM_REVISION_CONTRACT_VERSION),
    /** Published, immutable RuntimeRevision identity (CP revalidates it). */
    revision_id: IdSchema,
    idempotency_key: z.string().min(1),
    compute: ComputeRequirementSchema,
    execution: ExecutionSpecSchema,
    network: NetworkSpecSchema.prefault({}),
    storage: StorageRefsSchema.prefault({}),
  })
  .strict(),
);
export type JobFromRevisionRequest = z.infer<typeof JobFromRevisionRequestSchema>;

// ---------------------------------------------------------------------------
// Canonical accepted-intent projection (one owner function, F255-02).
// ---------------------------------------------------------------------------

/**
 * The CP-accepted workload identity for K01 binding/fingerprinting: the
 * published Revision plus the four default-filled frozen workload blocks.
 * Deliberately excludes `idempotency_key`/`api_version` (lookup identity, not
 * intent) and everything the client may not assert.
 */
export const AcceptedJobIntentSchema = rejectUnsafeOwnKeys.pipe(
  z
  .object({
    revision_id: IdSchema,
    compute: ComputeRequirementSchema,
    execution: ExecutionSpecSchema,
    network: NetworkSpecSchema.prefault({}),
    storage: StorageRefsSchema.prefault({}),
  })
  .strict(),
);
export type AcceptedJobIntent = z.infer<typeof AcceptedJobIntentSchema>;

/** Lowercase sha256 hex of the canonical accepted-intent projection. */
export const JobFromRevisionFingerprintSchema = z.string().regex(/^[0-9a-f]{64}$/);
export type JobFromRevisionFingerprint = z.infer<typeof JobFromRevisionFingerprintSchema>;

/**
 * Deeply drops null/undefined object entries. In the frozen building blocks
 * every nullish field means "not set", so `null` vs absent is never a
 * semantic distinction; arrays keep their order (argv/order-sensitive) and
 * records keep their values (key order is normalized by stableStringify).
 */
function omitNullish<T>(value: T): T {
  if (Array.isArray(value)) return value.map(omitNullish) as T;
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      if (entry === null || entry === undefined) continue;
      out[key] = omitNullish(entry);
    }
    return out as T;
  }
  return value;
}

/**
 * Owner function: revalidates the request workload through the frozen
 * building-block schemas (defaults filled) and projects the canonical
 * accepted intent. No semantic distinction may be lost here.
 */
export function canonicalJobFromRevisionIntent(request: JobFromRevisionRequest): AcceptedJobIntent {
  // Validate the ORIGINAL object before nested frozen schemas can drop own keys.
  // Direct typed callers must not be able to bypass the wire-entry guard.
  const checked = JobFromRevisionRequestSchema.parse(request);
  return AcceptedJobIntentSchema.parse({
    revision_id: checked.revision_id,
    compute: omitNullish(ComputeRequirementSchema.parse(checked.compute)),
    execution: omitNullish(ExecutionSpecSchema.parse(checked.execution)),
    network: omitNullish(NetworkSpecSchema.parse(checked.network)),
    storage: omitNullish(StorageRefsSchema.parse(checked.storage)),
  });
}

/**
 * Fingerprint over one canonical accepted intent, versioned by
 * JOB_FROM_REVISION_IDENTITY_VERSION. Deterministic across processes
 * (stableStringify sorts object keys; array order preserved).
 */
export function acceptedJobIntentFingerprint(intent: AcceptedJobIntent): JobFromRevisionFingerprint {
  const canonical = omitNullish(AcceptedJobIntentSchema.parse(intent));
  return sha256Hex(
    stableStringify({ identity_version: JOB_FROM_REVISION_IDENTITY_VERSION, intent: canonical }),
  );
}

/** Convenience: fingerprint of a request's canonical accepted intent. */
export function jobFromRevisionIntentFingerprint(
  request: JobFromRevisionRequest,
): JobFromRevisionFingerprint {
  return acceptedJobIntentFingerprint(canonicalJobFromRevisionIntent(request));
}

// ---------------------------------------------------------------------------
// Typed failure + request parse denial.
// ---------------------------------------------------------------------------

export const JobFromRevisionFailureCodeSchema = z.enum(["invalid_request", "fingerprint_conflict"]);
export type JobFromRevisionFailureCode = z.infer<typeof JobFromRevisionFailureCodeSchema>;

export const JobFromRevisionFailureSchema = z
  .object({
    api_version: z.literal(JOB_FROM_REVISION_CONTRACT_VERSION),
    code: JobFromRevisionFailureCodeSchema,
    message: z.string().min(1).max(300),
  })
  .strict();
export type JobFromRevisionFailure = z.infer<typeof JobFromRevisionFailureSchema>;

export type JobFromRevisionParseResult =
  | { ok: true; request: JobFromRevisionRequest }
  | { ok: false; failure: JobFromRevisionFailure };

/**
 * Strict, fail-closed request parse: any missing/invalid field or any
 * extra-privilege/OCI/tenant/principal key produces a typed denial — never a
 * passthrough, never a thrown raw zod error.
 */
export function parseJobFromRevisionRequest(input: unknown): JobFromRevisionParseResult {
  const parsed = JobFromRevisionRequestSchema.safeParse(input);
  if (parsed.success) {
    return { ok: true, request: parsed.data };
  }
  const first = parsed.error.issues[0];
  const where = first && first.path.length > 0 ? first.path.map(String).join(".") : "(top level)";
  const message = sanitizeErrorText(
    `invalid job-from-revision request: ${where}: ${first?.message ?? "schema mismatch"}`,
    280,
  );
  return {
    ok: false,
    failure: {
      api_version: JOB_FROM_REVISION_CONTRACT_VERSION,
      code: "invalid_request",
      message,
    },
  };
}

// ---------------------------------------------------------------------------
// Versioned accepted result (what the CP transactional owner reports).
// ---------------------------------------------------------------------------

/**
 * Persisted acceptance report (L2 §8 A02/A03): the CP-owned Job identity,
 * binding fingerprint and created-vs-replay disposition. Every field is
 * CP-derived; the client never supplies any of them.
 */
export const JobFromRevisionResultSchema = z
  .object({
    api_version: z.literal(JOB_FROM_REVISION_CONTRACT_VERSION),
    revision_id: IdSchema,
    idempotency_key: z.string().min(1),
    /** CP-persisted Job identity (A03: created once per key+intent). */
    job_id: IdSchema,
    fingerprint: JobFromRevisionFingerprintSchema,
    /** true = new admission; false = exact-intent replay of the binding. */
    created: z.boolean(),
    accepted_at: TimestampSchema,
  })
  .strict();
export type JobFromRevisionResult = z.infer<typeof JobFromRevisionResultSchema>;

/**
 * Builds the versioned accepted result for a request from CP-persisted facts.
 * The fingerprint is re-derived from the request intent itself, so a reported
 * result can never claim a different workload than the request carried.
 */
export function jobFromRevisionAcceptedResult(
  request: JobFromRevisionRequest,
  persisted: { job_id: string; created: boolean; accepted_at: Timestamp },
): JobFromRevisionResult {
  return JobFromRevisionResultSchema.parse({
    api_version: JOB_FROM_REVISION_CONTRACT_VERSION,
    revision_id: request.revision_id,
    idempotency_key: request.idempotency_key,
    job_id: persisted.job_id,
    fingerprint: jobFromRevisionIntentFingerprint(request),
    created: persisted.created,
    accepted_at: persisted.accepted_at,
  });
}

// ---------------------------------------------------------------------------
// Accept / replay / conflict verdict (pure; no repository runtime facts).
// ---------------------------------------------------------------------------

export type JobFromRevisionIdempotencyVerdict =
  | { kind: "admit_new" }
  | { kind: "replay_existing"; fingerprint: JobFromRevisionFingerprint }
  | {
      kind: "conflict";
      failure: JobFromRevisionFailure;
      existing_fingerprint: string;
      request_fingerprint: JobFromRevisionFingerprint;
    };

/**
 * Pure accept/replay/conflict decision over the caller's stored binding under
 * the request's idempotency key. Same key + equal canonical intent ⇒ replay;
 * same key + any changed revision/compute/execution (command, env, timeout,
 * side effects)/network/storage ⇒ typed conflict with zero new refs implied.
 * A stored record whose key differs from the request key fails closed as a
 * conflict (caller lookup misuse is never an admission).
 */
export function resolveJobFromRevisionIdempotency(
  existing: Pick<JobFromRevisionResult, "idempotency_key" | "fingerprint"> | undefined,
  request: JobFromRevisionRequest,
): JobFromRevisionIdempotencyVerdict {
  const requestFingerprint = jobFromRevisionIntentFingerprint(request);
  if (existing == null) {
    return { kind: "admit_new" };
  }
  if (existing.idempotency_key !== request.idempotency_key) {
    return {
      kind: "conflict",
      failure: {
        api_version: JOB_FROM_REVISION_CONTRACT_VERSION,
        code: "fingerprint_conflict",
        message: "job-from-revision idempotency lookup key does not match the request key",
      },
      existing_fingerprint: existing.fingerprint,
      request_fingerprint: requestFingerprint,
    };
  }
  if (existing.fingerprint === requestFingerprint) {
    return { kind: "replay_existing", fingerprint: requestFingerprint };
  }
  return {
    kind: "conflict",
    failure: {
      api_version: JOB_FROM_REVISION_CONTRACT_VERSION,
      code: "fingerprint_conflict",
      message: "job-from-revision idempotency key reuse with a different canonical accepted intent",
    },
    existing_fingerprint: existing.fingerprint,
    request_fingerprint: requestFingerprint,
  };
}
