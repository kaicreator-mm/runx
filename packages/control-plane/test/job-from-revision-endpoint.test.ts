/**
 * C02 (#281) — Subject-bound signed JobFromRevision internal CP invoke
 * (v0.5.1 W2, leaf endpoint module; S0 intact).
 *
 * Fail-first oracle matrix over src/job-from-revision-endpoint.ts using
 * GENUINE same-repository signer and verifier primitives only: the API002
 * HMAC mechanics (applicationAssertionProof signer mirror +
 * createHmacApplicationAssertionVerifier with single-use anti-replay nonce),
 * the frozen C01 typed successor contract (parseJobFromRevisionRequest /
 * jobFromRevisionAcceptedResult) and K01's persisted single-transaction
 * claim (JobService.submitForRevision over the SqliteStore).
 *
 * Negatives — tampered method/path/body-sha/operation-key/nonce/time/role/
 * subject/tenant, nonce replay, missing verifier secret (unconfigured or
 * wrong channel), wrong key identity, missing subject (a bare CP bearer
 * token is NOT a subject), forged body tenant/privilege key, forged query
 * string, viewer role, wrong effective deployment tenant — are EACH denied
 * with ZERO Job/binding/reference store mutations.
 *
 * Positives — a verified READY Revision delegates EXACTLY ONCE to K01's
 * persisted single-transaction claim and returns the typed accepted result
 * only after the Store commit; a duplicate verified request (fresh nonce,
 * same idempotency key + canonical intent) returns the SAME job truthfully
 * as created=false replay, never a second Job.
 *
 * The frozen S0 route matcher/action union and the current CP jobs API are
 * untouched: this module carries its own versioned internal invoke path and
 * operation key outside the frozen ApplicationAction union.
 */
import { describe, expect, it } from "vitest";
import {
  BuildRequestSchema,
  JOB_FROM_REVISION_CONTRACT_VERSION,
  JobFromRevisionResultSchema,
  ManifestDigestSchema,
  ManifestMediaTypeSchema,
  RuntimeRevisionRecordSchema,
  buildInputFingerprint,
  sha256Hex,
} from "@ecf/contracts";
import type {
  ApplicationAssertionVerifier,
  ApplicationPrincipalSubject,
  BuildBackendCapability,
  BuildRequest,
  Timestamp,
} from "@ecf/contracts";
import {
  APPLICATION_ASSERTION_KEY_ID,
  APPLICATION_ASSERTION_TTL_SECONDS,
  applicationAssertionProof,
  createHmacApplicationAssertionVerifier,
} from "../src/application-gateway.ts";
import {
  JOB_FROM_REVISION_INVOKE_PATH,
  JOB_FROM_REVISION_OPERATION_KEY,
  createJobFromRevisionEndpoint,
} from "../src/job-from-revision-endpoint.ts";
import type { JobFromRevisionEndpoint } from "../src/job-from-revision-endpoint.ts";
import { JobService } from "../src/jobs.ts";
import { RuntimeRevisionService } from "../src/runtime-revisions.ts";
import type {
  RuntimeManifestVerificationInput,
  RuntimeManifestVerificationResult,
  RuntimeManifestVerifier,
} from "../src/runtime-revisions.ts";
import { SqliteStore } from "../src/store/sqlite.ts";

const NOW: Timestamp = "2026-10-11T08:00:00Z";
const SECRET = "c02-jfr-shared-channel-secret-0123456789abcdef";
const OTHER_SECRET = `${SECRET}-rotated-away`;
const TENANT = "tenant-c02-pinned";
const TENANT_FOREIGN = "tenant-c02-foreign";
const SUBJECT: ApplicationPrincipalSubject = { kind: "user", subject_id: "42", username: "operator-c02" };
const DIGEST_A = ManifestDigestSchema.parse(`sha256:${"a".repeat(64)}`);
const DIGEST_B = ManifestDigestSchema.parse(`sha256:${"b".repeat(64)}`);
const MEDIA = ManifestMediaTypeSchema.parse("application/vnd.oci.image.manifest.v1+json");
const REPOSITORY = "registry.example.test/runx/runtime";
const PLATFORM = "linux/amd64";
const CAPABILITY: BuildBackendCapability = {
  backend_id: "buildkit-c02-test",
  backend_version: "0.26.0",
  frontend: "dockerfile.v1",
  secret_references: true,
  supported_platforms: [PLATFORM],
};

let seq = 0;
function nextId(prefix: string): string {
  seq += 1;
  return `${prefix}-${seq.toString(36).padStart(4, "0")}`;
}

// ---------------------------------------------------------------------------
// READY-Revision fixture — the REAL K01/C01 build-and-publish path (no fake
// downstream Job): a published READY row is the only positive-admission target.
// ---------------------------------------------------------------------------

class FakeBackend {
  async execute(request: BuildRequest, capability: BuildBackendCapability): Promise<unknown> {
    return {
      kind: "SUCCEEDED_PUBLISHED",
      repository: REPOSITORY,
      manifest_digest: DIGEST_A,
      manifest_media_type: MEDIA,
      platform: request.platform,
      input_fingerprint: buildInputFingerprint({
        context_hash: request.source.context_hash,
        dockerfile_path: request.source.dockerfile_path,
        target: request.target ?? null,
        args: request.args,
        platform: request.platform,
        backend_id: capability.backend_id,
        frontend: capability.frontend,
      }),
      provenance_ref: "provenance/c02.json",
      log_ref: "logs/c02.txt",
    };
  }
}

class FakeManifestVerifier implements RuntimeManifestVerifier {
  async verify(input: RuntimeManifestVerificationInput): Promise<RuntimeManifestVerificationResult> {
    return {
      verified: true,
      repository: input.repository,
      manifest_digest: input.manifest_digest,
      manifest_media_type: input.manifest_media_type,
      platform: input.platform,
      evidence_ref: "verify/c02-ok.txt",
    };
  }
}

function buildRequest(requestId: string, tenant: string): BuildRequest {
  return BuildRequestSchema.parse({
    request_id: requestId,
    source: {
      source_id: `source-${requestId}`,
      tenant,
      context_ref: `contexts/${requestId}.tar`,
      context_hash: `context-hash-${requestId}`,
      dockerfile_path: "Dockerfile",
      uploaded_by: "user:42",
      source_revision: "git-c02",
    },
    target: null,
    args: { NODE_ENV: "production" },
    platform: PLATFORM,
    secrets: [],
  });
}

interface Fixture {
  store: SqliteStore;
  runtime: RuntimeRevisionService;
  jobs: JobService;
  jobsCounts: Map<string, number>;
  endpoint: JobFromRevisionEndpoint;
}

function fixture(options: { verifier?: ApplicationAssertionVerifier; effectiveTenant?: string } = {}): Fixture {
  let next = 0;
  const base = Math.floor(Math.random() * 1_000_000) * 1000;
  const nextFixtureId = () => base + ++next;
  const store = new SqliteStore(":memory:");
  const runtime = new RuntimeRevisionService({
    store,
    backend: new FakeBackend(),
    capability: CAPABILITY,
    verifier: new FakeManifestVerifier(),
    now: () => NOW,
    operationId: () => `op-${nextFixtureId()}`,
    operationToken: () => `token-${nextFixtureId()}`,
    revisionId: (operationId) => `revision-${operationId}`,
  });
  const jobs = new JobService({ store, clock: () => NOW });
  const jobsCounts = new Map<string, number>();
  const countedJobs = new Proxy(jobs, {
    get(actual, property, receiver) {
      const value = Reflect.get(actual, property, receiver);
      if (typeof value === "function") {
        return (...args: unknown[]) => {
          jobsCounts.set(String(property), (jobsCounts.get(String(property)) ?? 0) + 1);
          return value.apply(actual, args);
        };
      }
      return value;
    },
  });
  const endpoint = createJobFromRevisionEndpoint({
    // explicit undefined (missing sign key) must stay undefined — fail-closed.
    verifier: "verifier" in options ? options.verifier : createHmacApplicationAssertionVerifier({ secret: SECRET, now: () => NOW }),
    jobs: countedJobs,
    effectiveTenant: options.effectiveTenant ?? TENANT,
    now: () => NOW,
  });
  return { store, runtime, jobs, jobsCounts, endpoint };
}

/** Publishes one verified READY revision through the REAL build path. */
async function publishReady(fx: Fixture, tenant = TENANT): Promise<string> {
  const operation = await fx.runtime.requestBuild({
    principal: { tenant, isAdmin: false },
    requestKey: `c02-req-${nextId("k")}`,
    request: buildRequest(nextId("src"), tenant),
  });
  expect(operation.state).toBe("VERIFYING");
  const outcome = await fx.runtime.verifyAndCommitReady({ tenant, isAdmin: false }, operation.operation_id);
  expect(outcome.kind).toBe("ready");
  return (outcome as { kind: "ready"; revision: { revision_id: string } }).revision.revision_id;
}

/** Direct READY prebuilt row (used for foreign-tenant visibility oracles). */
function insertReadyRow(fx: Fixture, tenant: string): { revision_id: string } {
  return fx.store.insertPrebuiltReady(
    RuntimeRevisionRecordSchema.parse({
      contract_version: "0.4.0-rt001-r1",
      revision_id: `rev-${nextId("prebuilt")}`,
      tenant,
      source_kind: "prebuilt",
      prebuilt_index: "index-linux-amd64",
      platform: PLATFORM,
      repository: REPOSITORY,
      manifest_digest: DIGEST_B,
      manifest_media_type: MEDIA,
      state: "READY",
      publication: { complete: true, platform_verified: true, verified_at: NOW },
      created_at: NOW,
    }),
  );
}

/** Raw Job/binding/reference row counts — the zero-mutation proof surface.
 * Test-only oracle: routes through the store's single shared Unit of Work. */
function counts(store: SqliteStore, tenant: string, revisionId: string) {
  const uow = (store as unknown as {
    uow: { all: (sql: string, ...p: unknown[]) => Record<string, unknown>[] };
  }).uow;
  const all = uow.all.bind(uow);
  return {
    jobs: all(`SELECT * FROM jobs WHERE tenant = ?`, tenant),
    bindings: all(`SELECT * FROM job_revision_bindings WHERE tenant = ? AND revision_id = ?`, tenant, revisionId),
    refs: all(
      `SELECT * FROM runtime_consumer_references WHERE tenant = ? AND revision_id = ? AND consumer_kind = 'job'`,
      tenant,
      revisionId,
    ),
  };
}

function expectZeroMutations(store: SqliteStore, tenant: string, revisionId: string): void {
  const rows = counts(store, tenant, revisionId);
  expect(rows.jobs, "jobs rows must stay untouched").toHaveLength(0);
  expect(rows.bindings, "binding rows must stay untouched").toHaveLength(0);
  expect(rows.refs, "reference rows must stay untouched").toHaveLength(0);
}

// ---------------------------------------------------------------------------
// Signed-invoke builder — the SIGNED canonical request and the WIRE facts are
// independent knobs so every tamper shape is a direct construction against the
// genuine signer primitive (applicationAssertionProof).
// ---------------------------------------------------------------------------

interface SignOptions {
  method?: "GET" | "POST";
  path?: string;
  /** Exact body bytes that are SIGNED (defaults to the C01 wire for revisionId). */
  body?: string;
  /** Body bytes riding the envelope when the wire body was swapped post-signing. */
  wireBody?: string;
  tenant?: string;
  role?: "viewer" | "operator" | "admin";
  /** Subject covered by the proof (null = sign the canonical absent line). */
  signedSubject?: ApplicationPrincipalSubject | null;
  /** Subject riding the envelope (defaults to the signed one; null = stripped). */
  wireSubject?: ApplicationPrincipalSubject | null;
  operationKey?: string;
  secret?: string;
  keyId?: string;
  issuedAt?: Timestamp;
  expiresAt?: Timestamp;
  nonce?: string;
  /** Post-signing wire tamper knobs (payload/envelope fields swapped on the wire). */
  wireNonce?: string;
  wirePath?: string;
  wireMethod?: "GET" | "POST";
  wireRole?: "viewer" | "operator" | "admin";
  wireTenant?: string;
  /** Omit the assertion entirely (bare CP bearer model). */
  omitAssertion?: boolean;
}

/** C01 wire request factory — the exact frozen successor-contract surface. */
function jfrWire(revisionId: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    api_version: JOB_FROM_REVISION_CONTRACT_VERSION,
    revision_id: revisionId,
    idempotency_key: "c02-idem-1",
    compute: { cpu: 2, memory_gib: 4, max_seconds: 1800 },
    execution: {
      command: ["pnpm", "test"],
      timeout_seconds: 900,
      side_effects: "none",
      env: { CI: "1" },
      workdir: null,
    },
    ...overrides,
  };
}

function signedInvoke(revisionId: string, options: SignOptions = {}): Record<string, unknown> {
  const method = options.method ?? "POST";
  const path = options.path ?? JOB_FROM_REVISION_INVOKE_PATH;
  const tenant = options.tenant ?? TENANT;
  const role = options.role ?? "operator";
  const signedBody = options.body ?? JSON.stringify(jfrWire(revisionId));
  const signedSubject = options.signedSubject === undefined ? SUBJECT : options.signedSubject;
  const wireSubject = "wireSubject" in options ? options.wireSubject : signedSubject;
  const issuedAt = options.issuedAt ?? NOW;
  const expiresAt =
    options.expiresAt ?? new Date(Date.parse(issuedAt) + APPLICATION_ASSERTION_TTL_SECONDS * 1000).toISOString();
  const payload = {
    method,
    path,
    body_sha256: sha256Hex(signedBody),
    tenant,
    role,
    issued_at: issuedAt,
    expires_at: expiresAt,
    nonce: options.nonce ?? nextId("nonce"),
    operation_key: options.operationKey ?? JOB_FROM_REVISION_OPERATION_KEY,
  };
  const wirePayload: Record<string, unknown> = { ...payload };
  if (options.wireNonce != null) wirePayload["nonce"] = options.wireNonce;
  if (options.wirePath != null) wirePayload["path"] = options.wirePath;
  if (options.wireRole != null) wirePayload["role"] = options.wireRole;
  const assertion: Record<string, unknown> = {
    key_id: options.keyId ?? APPLICATION_ASSERTION_KEY_ID,
    payload: wirePayload,
    proof: applicationAssertionProof(options.secret ?? SECRET, payload, signedSubject),
  };
  const envelope: Record<string, unknown> = {
    principal: {
      tenant: options.wireTenant ?? tenant,
      role: options.wireRole ?? role,
      ...(wireSubject != null ? { subject: wireSubject } : {}),
    },
    request: {
      method: options.wireMethod ?? method,
      path: options.wirePath ?? path,
      body: options.wireBody ?? signedBody,
    },
  };
  if (options.omitAssertion !== true) envelope["assertion"] = assertion;
  return envelope;
}

type InvokeFailure = { code: string; message: string };

function failureOf(result: { ok: boolean; failure?: InvokeFailure; result?: unknown }): InvokeFailure {
  expect(result.ok, `expected rejection, got: ${JSON.stringify(result)}`).toBe(false);
  return result.failure as InvokeFailure;
}

// ---------------------------------------------------------------------------
// S1 — admission tamper matrix: every tampered dimension is rejected with
// zero Job/binding/reference store mutations.
// ---------------------------------------------------------------------------

describe("C02 S1 — signed-request tamper matrix (zero store mutations)", () => {
  it("C02-T01: admits a genuine same-repo signer+verifier request end to end (positive control before tampering)", async () => {
    const fx = fixture();
    const revisionId = await publishReady(fx);
    const result = await fx.endpoint.handle(signedInvoke(revisionId));
    expect(result.ok, JSON.stringify(result)).toBe(true);
    expect(fx.jobsCounts.get("submitForRevision")).toBe(1);
  });

  const tamperCases: { name: string; expectedCode: string; build: (revisionId: string) => Record<string, unknown> }[] = [
    {
      name: "method swapped after signing (POST -> GET)",
      expectedCode: "forbidden",
      build: (revisionId) => signedInvoke(revisionId, { wireMethod: "GET" }),
    },
    {
      name: "path swapped after signing (invoke path -> foreign path)",
      expectedCode: "forbidden",
      build: (revisionId) => signedInvoke(revisionId, { wirePath: "/v1/other/invoke" }),
    },
    {
      // F298-01: only the envelope transport path changes; the valid HMAC
      // assertion payload/path/proof is left byte-identical.
      name: "forwarded request.path swapped while signed assertion remains valid",
      expectedCode: "forbidden",
      build: (revisionId) => {
        const envelope = signedInvoke(revisionId);
        (envelope["request"] as Record<string, unknown>)["path"] = "/v1/other/invoke";
        return envelope;
      },
    },
    {
      name: "body swapped after signing (body_sha256 no longer matches)",
      expectedCode: "forbidden",
      build: (revisionId) =>
        signedInvoke(revisionId, {
          body: JSON.stringify(jfrWire(revisionId)),
          wireBody: JSON.stringify(jfrWire(revisionId, { idempotency_key: "swapped" })),
        }),
    },
    {
      name: "wrong operation key signed (foreign S0 vocabulary)",
      expectedCode: "forbidden",
      build: (revisionId) => signedInvoke(revisionId, { operationKey: "environment:create" }),
    },
    {
      name: "nonce altered after signing (proof mismatch)",
      expectedCode: "unauthenticated",
      build: (revisionId) => signedInvoke(revisionId, { wireNonce: nextId("forged-nonce") }),
    },
    {
      name: "expired assertion window (time tamper)",
      expectedCode: "unauthenticated",
      build: (revisionId) =>
        signedInvoke(revisionId, {
          issuedAt: "2026-10-10T00:00:00Z",
          expiresAt: "2026-10-10T00:02:00Z",
        }),
    },
    {
      name: "issued in the future (time tamper)",
      expectedCode: "unauthenticated",
      build: (revisionId) =>
        signedInvoke(revisionId, {
          issuedAt: "2026-10-12T00:00:00Z",
          expiresAt: "2026-10-12T00:02:00Z",
        }),
    },
    {
      name: "role elevated after signing (operator -> admin)",
      expectedCode: "unauthenticated",
      build: (revisionId) => signedInvoke(revisionId, { wireRole: "admin" }),
    },
    {
      name: "subject swapped after signing (user:42 -> user:999)",
      expectedCode: "unauthenticated",
      build: (revisionId) =>
        signedInvoke(revisionId, { wireSubject: { kind: "user", subject_id: "999", username: "operator-c02" } }),
    },
    {
      name: "subject kind swapped after signing (user -> machine)",
      expectedCode: "unauthenticated",
      build: (revisionId) =>
        signedInvoke(revisionId, { wireSubject: { kind: "machine", subject_id: "42", credential_name: "operator-c02" } }),
    },
    {
      name: "subject stripped after signing (bearer-shaped envelope)",
      expectedCode: "forbidden",
      build: (revisionId) => signedInvoke(revisionId, { wireSubject: null }),
    },
    {
      name: "tenant swapped after signing (pinned -> foreign)",
      expectedCode: "forbidden",
      build: (revisionId) => signedInvoke(revisionId, { wireTenant: TENANT_FOREIGN }),
    },
    {
      name: "wrong channel secret (verifier holds a rotated key)",
      expectedCode: "unauthenticated",
      build: (revisionId) => signedInvoke(revisionId, { secret: OTHER_SECRET }),
    },
    {
      name: "wrong key identity (key_id not configured)",
      expectedCode: "unauthenticated",
      build: (revisionId) => signedInvoke(revisionId, { keyId: "other-assertion-v9" }),
    },
  ];

  for (const tamper of tamperCases) {
    it(`C02-TAMPER: rejects ${tamper.name} as ${tamper.expectedCode} with zero Job/binding/ref mutations`, async () => {
      const fx = fixture();
      const revisionId = await publishReady(fx);
      const result = await fx.endpoint.handle(tamper.build(revisionId));
      const failure = failureOf(result);
      expect(failure.code).toBe(tamper.expectedCode);
      expect(failure.message.length).toBeGreaterThan(0);
      expect(fx.jobsCounts.get("submitForRevision") ?? 0).toBe(0);
      expectZeroMutations(fx.store, TENANT, revisionId);
    });
  }

  it("C02-F298-01: a path-only forged transport route does not consume a valid nonce", async () => {
    const fx = fixture();
    const revisionId = await publishReady(fx);
    const envelope = signedInvoke(revisionId, { nonce: "c02-path-only-replay-nonce" });
    const request = envelope["request"] as Record<string, unknown>;
    const signedPath = request["path"];
    request["path"] = "/v1/other/invoke";
    const denied = await fx.endpoint.handle(envelope);
    expect(failureOf(denied).code).toBe("forbidden");
    expect(fx.jobsCounts.get("submitForRevision") ?? 0).toBe(0);
    expectZeroMutations(fx.store, TENANT, revisionId);
    // Restore only the wire path; the unchanged signed assertion/nonce should
    // still be valid because the denied request never reached the verifier.
    request["path"] = signedPath;
    const admitted = await fx.endpoint.handle(envelope);
    expect(admitted.ok, JSON.stringify(admitted)).toBe(true);
    expect(fx.jobsCounts.get("submitForRevision")).toBe(1);
  });

  it("C02-T02: rejects the exact replay of an already-used nonce (same signed bytes resent) with zero new mutations", async () => {
    const fx = fixture();
    const revisionId = await publishReady(fx);
    const envelope = signedInvoke(revisionId, { nonce: "c02-fixed-nonce-1" });
    const first = await fx.endpoint.handle(envelope);
    expect(first.ok, JSON.stringify(first)).toBe(true);
    const rowsAfterFirst = counts(fx.store, TENANT, revisionId);
    expect(rowsAfterFirst.jobs).toHaveLength(1);

    const replay = await fx.endpoint.handle(envelope);
    const failure = failureOf(replay);
    expect(failure.code).toBe("unauthenticated");
    const rowsAfterReplay = counts(fx.store, TENANT, revisionId);
    expect(rowsAfterReplay.jobs).toHaveLength(1);
    expect(rowsAfterReplay.bindings).toHaveLength(1);
    expect(rowsAfterReplay.refs).toHaveLength(1);
    expect(fx.jobsCounts.get("submitForRevision")).toBe(1);
  });

  it("C02-T03: fail-closes with unavailable when the verifier is unconfigured (missing sign key), zero mutations", async () => {
    const fx = fixture({ verifier: undefined });
    const revisionId = await publishReady(fx);
    const result = await fx.endpoint.handle(signedInvoke(revisionId));
    const failure = failureOf(result);
    expect(failure.code).toBe("unavailable");
    expect(fx.jobsCounts.get("submitForRevision") ?? 0).toBe(0);
    expectZeroMutations(fx.store, TENANT, revisionId);
  });

  it("C02-T04: rejects a subject-less principal (bare CP bearer token is NOT a subject) with zero mutations", async () => {
    const fx = fixture();
    const revisionId = await publishReady(fx);
    // The assertion itself is genuinely signed — but over the ABSENT subject:
    // without a bound user assertion the bearer identity is not a principal.
    const result = await fx.endpoint.handle(signedInvoke(revisionId, { signedSubject: null, wireSubject: null }));
    const failure = failureOf(result);
    expect(failure.code).toBe("forbidden");
    expect(failure.message).toMatch(/bearer|subject/i);
    expect(fx.jobsCounts.get("submitForRevision") ?? 0).toBe(0);
    expectZeroMutations(fx.store, TENANT, revisionId);
  });

  it("C02-T05: rejects an invoke without any signed assertion (bare bearer envelope shape) as invalid_request, zero mutations", async () => {
    const fx = fixture();
    const revisionId = await publishReady(fx);
    const result = await fx.endpoint.handle(signedInvoke(revisionId, { omitAssertion: true }));
    const failure = failureOf(result);
    expect(failure.code).toBe("invalid_request");
    expect(fx.jobsCounts.get("submitForRevision") ?? 0).toBe(0);
    expectZeroMutations(fx.store, TENANT, revisionId);
  });

  it("C02-T06: rejects a forged client-asserted tenant key in the request body as invalid_request, zero mutations", async () => {
    const fx = fixture();
    const revisionId = await publishReady(fx);
    const forged = JSON.stringify(jfrWire(revisionId, { tenant: TENANT_FOREIGN }));
    const result = await fx.endpoint.handle(signedInvoke(revisionId, { body: forged }));
    const failure = failureOf(result);
    expect(failure.code).toBe("invalid_request");
    expect(fx.jobsCounts.get("submitForRevision") ?? 0).toBe(0);
    expectZeroMutations(fx.store, TENANT, revisionId);
  });

  it("C02-T07: rejects a forged client-asserted isAdmin privilege key in the request body as invalid_request, zero mutations", async () => {
    const fx = fixture();
    const revisionId = await publishReady(fx);
    const forged = JSON.stringify(jfrWire(revisionId, { isAdmin: true }));
    const result = await fx.endpoint.handle(signedInvoke(revisionId, { body: forged }));
    const failure = failureOf(result);
    expect(failure.code).toBe("invalid_request");
    expect(fx.jobsCounts.get("submitForRevision") ?? 0).toBe(0);
    expectZeroMutations(fx.store, TENANT, revisionId);
  });

  it("C02-T08: rejects a query string on the invoke path (client-selected query parameters) as invalid_request, zero mutations", async () => {
    const fx = fixture();
    const revisionId = await publishReady(fx);
    const result = await fx.endpoint.handle(
      signedInvoke(revisionId, { path: `${JOB_FROM_REVISION_INVOKE_PATH}?tenant=${TENANT_FOREIGN}` }),
    );
    const failure = failureOf(result);
    expect(failure.code).toBe("invalid_request");
    expect(fx.jobsCounts.get("submitForRevision") ?? 0).toBe(0);
    expectZeroMutations(fx.store, TENANT, revisionId);
  });

  it("C02-T09: rejects a viewer-role principal (below operator) with zero mutations", async () => {
    const fx = fixture();
    const revisionId = await publishReady(fx);
    const result = await fx.endpoint.handle(signedInvoke(revisionId, { role: "viewer" }));
    const failure = failureOf(result);
    expect(failure.code).toBe("forbidden");
    expect(failure.message).toMatch(/operator|admin|viewer/i);
    expect(fx.jobsCounts.get("submitForRevision") ?? 0).toBe(0);
    expectZeroMutations(fx.store, TENANT, revisionId);
  });

  it("C02-T10: rejects a request whose verified tenant is not the configured effective deployment tenant, zero mutations", async () => {
    const fx = fixture({ effectiveTenant: "tenant-c02-deployment" });
    const revisionId = await publishReady(fx);
    // Genuinely signed for TENANT — but the deployment is pinned elsewhere.
    const result = await fx.endpoint.handle(signedInvoke(revisionId, { tenant: TENANT }));
    const failure = failureOf(result);
    expect(failure.code).toBe("forbidden");
    expect(failure.message).toMatch(/effective deployment tenant/i);
    expect(fx.jobsCounts.get("submitForRevision") ?? 0).toBe(0);
    expectZeroMutations(fx.store, TENANT, revisionId);
  });
});

// ---------------------------------------------------------------------------
// S2 — positive admission: verified READY revision delegates EXACTLY ONCE to
// K01's persisted single-transaction claim; duplicate returns truthful replay.
// ---------------------------------------------------------------------------

describe("C02 S2 — verified request delegates exactly once to the K01 persisted claim", () => {
  it("C02-T11: verified READY revision -> created=true, typed accepted result, one Queued Job + one binding + one retained reference, exactly one submitForRevision call", async () => {
    const fx = fixture();
    const revisionId = await publishReady(fx);
    const result = await fx.endpoint.handle(signedInvoke(revisionId));
    expect(result.ok, JSON.stringify(result)).toBe(true);
    if (!result.ok) return;
    const accepted = JobFromRevisionResultSchema.parse(result.result);
    expect(accepted.api_version).toBe(JOB_FROM_REVISION_CONTRACT_VERSION);
    expect(accepted.revision_id).toBe(revisionId);
    expect(accepted.idempotency_key).toBe("c02-idem-1");
    expect(accepted.created).toBe(true);
    expect(accepted.accepted_at).toBe(NOW);

    const persisted = fx.store.getJobByIdempotencyKey(TENANT, "c02-idem-1");
    expect(persisted).toBeTruthy();
    expect(accepted.job_id).toBe(persisted!.job_id);
    expect(persisted!.state).toBe("Queued");
    const revision = fx.store.getRevision(revisionId)!;
    expect(persisted!.spec.runtime).toEqual({ image: revision.repository, digest: revision.manifest_digest });
    expect(persisted!.spec.job.tenant).toBe(TENANT);

    const rows = counts(fx.store, TENANT, revisionId);
    expect(rows.jobs).toHaveLength(1);
    expect(rows.bindings).toHaveLength(1);
    expect(rows.refs).toHaveLength(1);
    expect(rows.refs[0]!["certainty"]).toBe("retained");
    expect(rows.refs[0]!["consumer_id"]).toBe(persisted!.job_id);
    expect(fx.jobsCounts.get("submitForRevision")).toBe(1);
  });

  it("C02-T12: duplicate verified request (fresh nonce, same idempotency key + canonical intent) -> truthful created=false replay of the SAME job, never a second Job", async () => {
    const fx = fixture();
    const revisionId = await publishReady(fx);
    const first = await fx.endpoint.handle(signedInvoke(revisionId, { nonce: nextId("nonce") }));
    expect(first.ok, JSON.stringify(first)).toBe(true);
    if (!first.ok) return;
    const firstAccepted = JobFromRevisionResultSchema.parse(first.result);
    expect(firstAccepted.created).toBe(true);

    // A NEW genuine signed request with the SAME idempotency key + intent —
    // the anti-replay nonce is fresh, so admission passes and the K01 claim
    // reconciles the duplicate as a replay.
    const second = await fx.endpoint.handle(signedInvoke(revisionId, { nonce: nextId("nonce") }));
    expect(second.ok, JSON.stringify(second)).toBe(true);
    if (!second.ok) return;
    const secondAccepted = JobFromRevisionResultSchema.parse(second.result);
    expect(secondAccepted.created).toBe(false);
    expect(secondAccepted.job_id).toBe(firstAccepted.job_id);

    const rows = counts(fx.store, TENANT, revisionId);
    expect(rows.jobs).toHaveLength(1);
    expect(rows.bindings).toHaveLength(1);
    expect(rows.refs).toHaveLength(1);
    expect(fx.jobsCounts.get("submitForRevision")).toBe(2);
    const persisted = fx.store.getJob(firstAccepted.job_id)!;
    expect(persisted.state).toBe("Queued");
    expect(persisted.attempt).toBe(1);
  });

  it("C02-T13: same key with a changed canonical intent -> typed conflict, zero new rows (K01 semantics preserved through the endpoint)", async () => {
    const fx = fixture();
    const revisionId = await publishReady(fx);
    const first = await fx.endpoint.handle(signedInvoke(revisionId));
    expect(first.ok, JSON.stringify(first)).toBe(true);

    const changed = JSON.stringify(
      jfrWire(revisionId, {
        execution: {
          command: ["pnpm", "run", "build"],
          timeout_seconds: 900,
          side_effects: "none",
          env: { CI: "1" },
          workdir: null,
        },
      }),
    );
    const conflict = await fx.endpoint.handle(signedInvoke(revisionId, { body: changed }));
    const failure = failureOf(conflict);
    expect(failure.code).toBe("conflict");
    const rows = counts(fx.store, TENANT, revisionId);
    expect(rows.jobs).toHaveLength(1);
    expect(rows.bindings).toHaveLength(1);
    expect(rows.refs).toHaveLength(1);
  });

  it("C02-T14: foreign-tenant READY revision -> not_visible with zero rows (existence hiding preserved through the endpoint)", async () => {
    const fx = fixture();
    const foreign = insertReadyRow(fx, TENANT_FOREIGN);
    const result = await fx.endpoint.handle(signedInvoke(foreign.revision_id));
    const failure = failureOf(result);
    expect(failure.code).toBe("not_visible");
    expectZeroMutations(fx.store, TENANT, foreign.revision_id);
    // the foreign revision itself is untouched and still owned by its tenant
    expect(fx.store.getRevision(foreign.revision_id)!.tenant).toBe(TENANT_FOREIGN);
    const allJobs = fx.store.listJobs({ tenant: TENANT });
    expect(allJobs).toHaveLength(0);
  });

  it("C02-T15: unknown revision id -> not_visible with zero rows (no existence leak)", async () => {
    const fx = fixture();
    const result = await fx.endpoint.handle(signedInvoke("rev-never-existed"));
    const failure = failureOf(result);
    expect(failure.code).toBe("not_visible");
    expectZeroMutations(fx.store, TENANT, "rev-never-existed");
  });
});
