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
 * Pre-parse, lossless wire-shape guard (r2, #277 review 5479218190 F-01/F-02).
 *
 * Before ANY Zod normalization the untrusted wire input is projected, in one
 * authoritative pass, into a deep-frozen plain snapshot:
 * - values are copied from OWN data descriptors only; accessor getters are
 *   never invoked and Proxy `get` traps are never consulted (F-02);
 * - reserved own keys (`__proto__`/`constructor`/`prototype`), symbol keys,
 *   accessor/vanishing descriptors, non-index array keys, sparse arrays
 *   (density is checked against the authoritative wire `length`, so holes
 *   like `["echo", ,]` can never compact into a shorter dense alias — F-04),
 *   functions, cycles (F-01) and nesting beyond depth 64 fail closed;
 * - the snapshot is recursively revalidated (reserved/symbol/accessor-free,
 *   depth-bounded) and deep-frozen with seen-set memoized walks, so shared
 *   input sub-objects cost one validation/freeze per UNIQUE node, not one per
 *   logical occurrence (near-linear on shared DAGs — F-06); exactly ONE
 *   authoritative immutable plain wire snapshot feeds the Zod pipeline below —
 *   the untrusted original is never re-read afterwards;
 * - every anomaly inside the pipeline becomes a typed `invalid_request`
 *   denial; nothing escapes uncaught.
 * Valid requests keep their original identity version and fingerprint.
 */
const RESERVED_OWN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const MAX_WIRE_DEPTH = 64;
const WIRE_GUARD_ISSUE_MESSAGE = "reserved or unsupported own property in request";

/** Internal failure marker: converted to a typed Zod issue, never uncaught. */
class WireShapeError extends Error {}

function isDataValueDescriptor(
  own: PropertyDescriptor | undefined,
): own is PropertyDescriptor & { value: unknown } {
  return (
    own !== undefined &&
    !("get" in own && typeof own.get === "function") &&
    !("set" in own && typeof own.set === "function") &&
    "value" in own
  );
}

function ownWireEntry(input: object, key: PropertyKey, container: string): [string, unknown] {
  if (typeof key !== "string") throw new WireShapeError("symbol own key in request wire");
  if (RESERVED_OWN_KEYS.has(key)) {
    throw new WireShapeError(`reserved own property "${key}" in request wire`);
  }
  const own = Object.getOwnPropertyDescriptor(input, key);
  if (!isDataValueDescriptor(own)) {
    throw new WireShapeError(`accessor or vanishing own property in request wire ${container}`);
  }
  return [key, own.value];
}

function snapshotWireObject(
  input: object,
  path: WeakSet<object>,
  memo: WeakMap<object, unknown>,
  depth: number,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of Reflect.ownKeys(input)) {
    const [name, value] = ownWireEntry(input, key, "object");
    out[name] = snapshotWireValue(value, path, memo, depth + 1);
  }
  return out;
}

function snapshotWireArray(
  input: object,
  path: WeakSet<object>,
  memo: WeakMap<object, unknown>,
  depth: number,
): unknown[] {
  // F-04 (#287): the wire `length` is authoritative and density is checked
  // against it. A dense array owns one index property for EVERY index below
  // `length`, so any gap (hole, e.g. `["echo", ,]` whose own index keys are
  // only "0" while length is 2) means ownIndexCount !== length and must fail
  // closed BEFORE the snapshot is built — silently compacting it to a shorter
  // dense array would alias the clean request fingerprint and let a different
  // workload replay under the same idempotency key. The length is read from
  // its own property descriptor, so Proxy get traps stay unconsulted (F-02).
  const lengthOwn = Object.getOwnPropertyDescriptor(input, "length");
  if (
    !isDataValueDescriptor(lengthOwn) ||
    typeof lengthOwn.value !== "number" ||
    !Number.isSafeInteger(lengthOwn.value) ||
    lengthOwn.value < 0
  ) {
    throw new WireShapeError("array without a plain numeric own length in request wire");
  }
  const indexed: [number, unknown][] = [];
  for (const key of Reflect.ownKeys(input)) {
    if (key === "length") continue; // array bookkeeping; density is re-derived below
    const [name, value] = ownWireEntry(input, key, "array");
    if (!/^(0|[1-9][0-9]*)$/.test(name)) {
      throw new WireShapeError("non-index own property in request wire array");
    }
    const index = Number(name);
    if (index >= lengthOwn.value) {
      throw new WireShapeError("own index beyond array length in request wire");
    }
    indexed.push([index, value]);
  }
  if (indexed.length !== lengthOwn.value) {
    throw new WireShapeError("sparse array in request wire");
  }
  indexed.sort((a, b) => a[0] - b[0]);
  const out: unknown[] = [];
  let expected = 0;
  for (const [index, value] of indexed) {
    if (index !== expected) throw new WireShapeError("sparse array in request wire");
    out.push(snapshotWireValue(value, path, memo, depth + 1));
    expected++;
  }
  return out;
}

function snapshotWireValue(
  input: unknown,
  path: WeakSet<object>,
  memo: WeakMap<object, unknown>,
  depth: number,
): unknown {
  if (input === null || typeof input !== "object") {
    if (typeof input === "function") throw new WireShapeError("function value in request wire");
    return input;
  }
  if (depth > MAX_WIRE_DEPTH) {
    throw new WireShapeError("request wire nesting exceeds the depth limit");
  }
  if (path.has(input)) throw new WireShapeError("cyclic reference in request wire");
  const cached = memo.get(input);
  if (cached !== undefined) return cached;
  path.add(input);
  const snapshot = Array.isArray(input)
    ? snapshotWireArray(input, path, memo, depth)
    : snapshotWireObject(input, path, memo, depth);
  path.delete(input);
  memo.set(input, snapshot);
  return snapshot;
}

/**
 * Recursive revalidation of the built snapshot (defense in depth): the
 * authoritative snapshot must be plain, reserved/symbol/accessor-free and
 * depth-bounded before anything downstream may read it.
 *
 * F-06 (#287): the snapshot of a legitimately shared input is itself a DAG
 * (the snapshot memo maps equal inputs to equal snapshot nodes), so a naive
 * recursion re-walks shared subtrees once per occurrence — exponential in the
 * sharing fanout. The `seen` set makes the walk visit each unique node once
 * (near-linear in snapshot size). The depth check runs BEFORE the seen check,
 * so the depth<=64 semantics are byte-for-byte preserved: any node position
 * beyond depth 64 still fails closed exactly as before.
 */
function assertPlainWireSnapshot(value: unknown, seen: WeakSet<object>, depth = 0): void {
  if (value === null || typeof value !== "object") {
    if (typeof value === "function") throw new WireShapeError("function value in wire snapshot");
    return;
  }
  if (depth > MAX_WIRE_DEPTH) throw new WireShapeError("wire snapshot exceeds the depth limit");
  if (seen.has(value)) return; // shared-DAG node already fully validated
  seen.add(value);
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== "string" || RESERVED_OWN_KEYS.has(key)) {
      throw new WireShapeError("reserved or symbol key leaked into the wire snapshot");
    }
    const own = Object.getOwnPropertyDescriptor(value, key);
    if (!isDataValueDescriptor(own)) {
      throw new WireShapeError("accessor leaked into the wire snapshot");
    }
    assertPlainWireSnapshot(own.value, seen, depth + 1);
  }
}

/**
 * Deep-freezes the validated snapshot. Like the assertion above, the walk is
 * seen-set memoized (F-06): each unique node is frozen exactly once instead of
 * once per shared occurrence, and the seen set doubles as a cycle guard.
 */
function deepFreezeWireSnapshot(value: unknown, seen: WeakSet<object>): unknown {
  if (value !== null && typeof value === "object") {
    if (seen.has(value)) return value; // shared-DAG node already frozen
    seen.add(value);
    Object.freeze(value);
    for (const key of Object.keys(value)) {
      deepFreezeWireSnapshot((value as Record<string, unknown>)[key], seen);
    }
  }
  return value;
}

/**
 * The one authoritative wire projection: snapshot (own data descriptors only,
 * cycles/depth/symbols/accessors rejected), revalidate the snapshot, then
 * deep-freeze it. Throws WireShapeError — the pipeline below converts any
 * such failure into a typed issue.
 */
function authoritativeWireSnapshot(input: unknown): unknown {
  const snapshot = snapshotWireValue(input, new WeakSet(), new WeakMap(), 0);
  assertPlainWireSnapshot(snapshot, new WeakSet());
  return deepFreezeWireSnapshot(snapshot, new WeakSet());
}

type GuardedWire = { ok: true; value: unknown } | { ok: false };

/**
 * Composes any body schema with the pre-parse wire guard INSIDE the exported
 * pipeline: direct `.parse()` callers are guarded exactly like the typed
 * adapter. The untrusted input is evaluated ONCE into the guarded wrapper; a
 * failing snapshot adds a typed issue (z.custom rejects the wrapper), and the
 * pipe short-circuits so the body schema only ever receives the validated
 * immutable snapshot.
 */
function guardedWireSchema<S extends z.ZodType>(schema: S) {
  return z
    .unknown()
    .transform((input): GuardedWire => {
      try {
        return { ok: true, value: authoritativeWireSnapshot(input) };
      } catch {
        return { ok: false };
      }
    })
    .pipe(
      z.custom<Extract<GuardedWire, { ok: true }>>((guarded) => {
        return typeof guarded === "object" && guarded !== null && (guarded as GuardedWire).ok === true;
      }, WIRE_GUARD_ISSUE_MESSAGE),
    )
    .transform((accepted) => accepted.value)
    .pipe(schema);
}

export const JobFromRevisionRequestSchema = guardedWireSchema(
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
export const AcceptedJobIntentSchema = guardedWireSchema(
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
