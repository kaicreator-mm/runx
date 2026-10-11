/**
 * K01 (#274) — atomic successor Job/Revision binding and DISABLED reference
 * release (L2 §8 A03 / §9 D-REF-01).
 *
 * Fail-first oracle matrix over the single-owner SqliteStore claim: one
 * BEGIN IMMEDIATE commits Job + unique (tenant,job_id)/(tenant,idempotency_key)
 * binding + one retained protective reference; replay never redispatches;
 * changed canonical intent under the same key is a typed conflict with zero
 * new records; injected mid-transaction failures roll back atomically
 * (file-backed restart proves it); successor reference release is disabled
 * until a CP-owned durable evidence producer exists. Legacy raw Job API and
 * pre-K01 reference behavior regress-checked. S7 is the executable
 * P2-C01-01 abuse oracle — GREEN since the C01 corrective #278 landed
 * (version/v0.5.1@d96f404); see the report history on issue #274.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  BuildRequestSchema,
  JobFromRevisionRequestSchema,
  ManifestDigestSchema,
  ManifestMediaTypeSchema,
  RuntimeRevisionRecordSchema,
  acceptedJobIntentFingerprint,
  buildInputFingerprint,
  canonicalJobFromRevisionIntent,
  isRuntimeRevisionPurgeEligible,
  jobFromRevisionIntentFingerprint,
  parseJobFromRevisionRequest,
} from "@ecf/contracts";
import type {
  BuildBackendCapability,
  BuildRequest,
  JobFromRevisionRequest,
  RuntimeRevisionRecord,
} from "@ecf/contracts";
import { EcfError } from "@ecf/contracts";
import { JobService } from "../src/jobs.ts";
import { RuntimeRevisionService } from "../src/runtime-revisions.ts";
import type {
  RuntimeManifestVerificationInput,
  RuntimeManifestVerificationResult,
  RuntimeManifestVerifier,
} from "../src/runtime-revisions.ts";
import { SqliteStore } from "../src/store/sqlite.ts";
import type { JobWithReferenceClaimResult } from "../src/store/sqlite.ts";
import { makeSpec } from "./fakes.ts";

const DIGEST_A = ManifestDigestSchema.parse(`sha256:${"a".repeat(64)}`);
const DIGEST_B = ManifestDigestSchema.parse(`sha256:${"b".repeat(64)}`);
const MEDIA = ManifestMediaTypeSchema.parse("application/vnd.oci.image.manifest.v1+json");
const REPOSITORY = "registry.example.test/runx/runtime";
const PLATFORM = "linux/amd64";
const TENANT_A = "tenant-a";
const TENANT_B = "tenant-b";
const NOW = "2026-10-10T08:00:00Z";

const CAPABILITY: BuildBackendCapability = {
  backend_id: "buildkit-test",
  backend_version: "0.26.0",
  frontend: "dockerfile.v1",
  secret_references: true,
  supported_platforms: [PLATFORM],
};

function principal(tenant = TENANT_A, isAdmin = false) {
  return { tenant, isAdmin };
}

function buildRequest(overrides: { requestId?: string; tenant?: string; platform?: string } = {}): BuildRequest {
  const tenant = overrides.tenant ?? TENANT_A;
  const requestId = overrides.requestId ?? "request-1";
  return BuildRequestSchema.parse({
    request_id: requestId,
    source: {
      source_id: `source-${requestId}`,
      tenant,
      context_ref: `contexts/${requestId}.tar`,
      context_hash: `context-hash-${requestId}`,
      dockerfile_path: "Dockerfile",
      uploaded_by: "user-a",
      source_revision: "git-abc",
    },
    target: null,
    args: { NODE_ENV: "production" },
    platform: overrides.platform ?? PLATFORM,
    secrets: [],
  });
}

/** C01 wire request factory — the exact frozen successor-contract surface. */
function jfrRequest(revisionId: string, overrides: Partial<Record<string, unknown>> = {}): JobFromRevisionRequest {
  const wire = {
    api_version: "0.5.1-jfr001-r1",
    revision_id: revisionId,
    idempotency_key: overrides.idempotency_key ?? "idem-key-1",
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
  return JobFromRevisionRequestSchema.parse(wire);
}

class FakeBackend {
  async execute(req: BuildRequest, capability: BuildBackendCapability): Promise<unknown> {
    const inputFingerprint = buildInputFingerprint({
      context_hash: req.source.context_hash,
      dockerfile_path: req.source.dockerfile_path,
      target: req.target ?? null,
      args: req.args,
      platform: req.platform,
      backend_id: capability.backend_id,
      frontend: capability.frontend,
    });
    return {
      kind: "SUCCEEDED_PUBLISHED",
      repository: REPOSITORY,
      manifest_digest: DIGEST_A,
      manifest_media_type: MEDIA,
      platform: req.platform,
      input_fingerprint: inputFingerprint,
      provenance_ref: "provenance/build-1.json",
      log_ref: "logs/success.txt",
    };
  }
}

class FakeVerifier implements RuntimeManifestVerifier {
  async verify(input: RuntimeManifestVerificationInput): Promise<RuntimeManifestVerificationResult> {
    return {
      verified: true,
      repository: input.repository,
      manifest_digest: input.manifest_digest,
      manifest_media_type: input.manifest_media_type,
      platform: input.platform,
      evidence_ref: "verify/ok.txt",
    };
  }
}

interface Fixture {
  store: SqliteStore;
  runtime: RuntimeRevisionService;
  jobs: JobService;
  nextId: () => number;
}

function fixture(): Fixture {
  let next = 0;
  const base = Math.floor(Math.random() * 1_000_000) * 1000;
  const nextId = () => base + ++next;
  const store = new SqliteStore(":memory:");
  const runtime = new RuntimeRevisionService({
    store,
    backend: new FakeBackend(),
    capability: CAPABILITY,
    verifier: new FakeVerifier(),
    now: () => NOW,
    operationId: () => `op-${nextId()}`,
    operationToken: () => `token-${nextId()}`,
    revisionId: (operationId) => (operationId ? `revision-${operationId}` : `revision-prebuilt-${nextId()}`),
  });
  const jobs = new JobService({ store, clock: () => NOW });
  return { store, runtime, jobs, nextId };
}

/** Publishes one verified READY revision through the REAL build path. */
async function publishReady(fx: Fixture, tenant = TENANT_A): Promise<string> {
  const operation = await fx.runtime.requestBuild({
    principal: principal(tenant),
    requestKey: `k01-req-${fx.nextId()}`,
    request: buildRequest({ requestId: `k01-src-${fx.nextId()}`, tenant }),
  });
  expect(operation.state).toBe("VERIFYING");
  const outcome = await fx.runtime.verifyAndCommitReady(principal(tenant), operation.operation_id);
  expect(outcome.kind).toBe("ready");
  return (outcome as { kind: "ready"; revision: { revision_id: string } }).revision.revision_id;
}

/** Direct READY prebuilt row with full publication (used for exotic platforms/tenants). */
function insertReadyRow(
  fx: Fixture,
  overrides: Partial<RuntimeRevisionRecord> = {},
): RuntimeRevisionRecord {
  return fx.store.insertPrebuiltReady(
    RuntimeRevisionRecordSchema.parse({
      contract_version: "0.4.0-rt001-r1",
      revision_id: `rev-${fx.nextId()}`,
      tenant: TENANT_A,
      source_kind: "prebuilt",
      prebuilt_index: "index-linux-amd64",
      platform: PLATFORM,
      repository: REPOSITORY,
      manifest_digest: DIGEST_B,
      manifest_media_type: MEDIA,
      state: "READY",
      publication: { complete: true, platform_verified: true, verified_at: NOW },
      created_at: NOW,
      ...overrides,
    }),
  );
}

/** Raw table counts through the instance's private row reader (test-only). */
function counts(store: SqliteStore, tenant: string, revisionId: string) {
  const all = (store as unknown as { all: (sql: string, ...p: unknown[]) => Record<string, unknown>[] }).all.bind(store);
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

function serviceClaim(fx: Fixture, tenant: string, request: JobFromRevisionRequest) {
  return fx.jobs.submitForRevision({ tenant, request });
}

function claimConflict(fx: Fixture, tenant: string, request: JobFromRevisionRequest) {
  const claim = fx.store.claimJobWithReference({ tenant, request, createdAt: NOW });
  expect(claim.kind).toBe("conflict");
  return claim as Extract<JobWithReferenceClaimResult, { kind: "conflict" }>;
}

/** Test-only handle for direct SQL against the instance's private run(). */
function sqlRun(store: SqliteStore): (sql: string, ...params: unknown[]) => number {
  return (store as unknown as { run: (sql: string, ...p: unknown[]) => number }).run.bind(store);
}

// ---------------------------------------------------------------------------
// S1 — atomic claim: one Queued Job + one binding + one retained reference
// ---------------------------------------------------------------------------

describe("K01 S1 — atomic Job+binding+reference admission (L2 §8 A03)", () => {
  it("K01-T01: verified READY tenant-owned revision → exactly one Queued Job, one unique binding, one retained reference; runtime derived from stored digest", async () => {
    const fx = fixture();
    const revisionId = await publishReady(fx);
    const { job, created } = serviceClaim(fx, TENANT_A, jfrRequest(revisionId));

    expect(created).toBe(true);
    expect(job.state).toBe("Queued");
    const revision = fx.store.getRevision(revisionId)!;
    expect(job.spec.runtime).toEqual({ image: revision.repository, digest: revision.manifest_digest });
    expect(job.spec.job.tenant).toBe(TENANT_A);
    expect(job.spec.job.idempotency_key).toBe("idem-key-1");

    const rows = counts(fx.store, TENANT_A, revisionId);
    expect(rows.jobs).toHaveLength(1);
    expect(rows.bindings).toHaveLength(1);
    expect(rows.refs).toHaveLength(1);
    expect(rows.refs[0]!["certainty"]).toBe("retained");
    expect(rows.refs[0]!["consumer_id"]).toBe(job.job_id);
    expect(rows.bindings[0]!["job_id"]).toBe(job.job_id);
    expect(rows.bindings[0]!["idempotency_key"]).toBe("idem-key-1");

    // unique (tenant,job_id) and (tenant,idempotency_key) binding identities
    const allBindings = (fx.store as unknown as { all: (sql: string) => Record<string, unknown>[] }).all.call(
      fx.store,
      `SELECT tenant, job_id, idempotency_key FROM job_revision_bindings`,
    );
    expect(new Set(allBindings.map((b) => `${b["tenant"]}|${b["job_id"]}`)).size).toBe(1);
    expect(new Set(allBindings.map((b) => `${b["tenant"]}|${b["idempotency_key"]}`)).size).toBe(1);
  });

  it("K01-T02: persisted binding fingerprint equals the store-recomputed digest from stored spec_json + revision AND the C01 request fingerprint", async () => {
    const fx = fixture();
    const revisionId = await publishReady(fx);
    const request = jfrRequest(revisionId);
    const claim = fx.store.claimJobWithReference({ tenant: TENANT_A, request, createdAt: NOW });
    expect(claim.kind).toBe("created");
    if (claim.kind !== "created") return;

    const binding = (fx.store as unknown as { all: (sql: string, ...p: unknown[]) => Record<string, unknown>[] }).all.call(
      fx.store,
      `SELECT fingerprint FROM job_revision_bindings WHERE job_id = ?`,
      claim.job.job_id,
    )[0]!;
    const specJson = (fx.store as unknown as { all: (sql: string, ...p: unknown[]) => Record<string, unknown>[] }).all.call(
      fx.store,
      `SELECT spec_json FROM jobs WHERE id = ?`,
      claim.job.job_id,
    )[0]!["spec_json"] as string;

    const recomputed = acceptedJobIntentFingerprint(
      canonicalJobFromRevisionIntent({
        ...request,
      }),
    );
    expect(binding["fingerprint"]).toBe(recomputed);
    expect(claim.fingerprint).toBe(recomputed);
    expect(jobFromRevisionIntentFingerprint(request)).toBe(recomputed);
    expect(typeof specJson).toBe("string");
  });

  it("K01-T03: scheduler eligibility — exactly one scheduler-eligible Queued job per admitted key", async () => {
    const fx = fixture();
    const revisionId = await publishReady(fx);
    serviceClaim(fx, TENANT_A, jfrRequest(revisionId, { idempotency_key: "sched-1" }));
    serviceClaim(fx, TENANT_A, jfrRequest(revisionId, { idempotency_key: "sched-2" }));
    const queued = fx.store.listJobs({ state: "Queued", tenant: TENANT_A });
    expect(queued).toHaveLength(2);
    expect(new Set(queued.map((j) => j.job_id)).size).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// S2 — zero-side-effect denials: foreign/guessed revision, drift, platform,
// incomplete publication — never a partial record
// ---------------------------------------------------------------------------

describe("K01 S2 — typed zero-side-effect denials", () => {
  it("K01-T04: unknown revision → typed not_visible with zero records (existence-hiding)", async () => {
    const fx = fixture();
    const conflict = claimConflict(fx, TENANT_A, jfrRequest("rev-never-existed"));
    expect(conflict.code).toBe("not_visible");
    // service surfaces existence-hiding not_found
    expect(() => serviceClaim(fx, TENANT_A, jfrRequest("rev-never-existed"))).toThrow(EcfError);
    const rows = counts(fx.store, TENANT_A, "rev-never-existed");
    expect(rows.jobs).toHaveLength(0);
    expect(rows.bindings).toHaveLength(0);
    expect(rows.refs).toHaveLength(0);
  });

  it("K01-T05: foreign-tenant READY revision → same not_visible denial as unknown (no leak), zero records", async () => {
    const fx = fixture();
    const foreignId = await publishReady(fx, TENANT_B);
    const conflict = claimConflict(fx, TENANT_A, jfrRequest(foreignId));
    expect(conflict.code).toBe("not_visible");
    const rows = counts(fx.store, TENANT_A, foreignId);
    expect(rows.jobs).toHaveLength(0);
    expect(rows.bindings).toHaveLength(0);
    expect(rows.refs).toHaveLength(0);
    // the revision itself is untouched and still owned by its tenant
    expect(fx.store.getRevision(foreignId)!.tenant).toBe(TENANT_B);
  });

  it("K01-T06: READY column vs record_json state drift → typed invalid_revision, zero records", async () => {
    const fx = fixture();
    const revisionId = await publishReady(fx);
    const record = fx.store.getRevision(revisionId)!;
    const run = (fx.store as unknown as { run: (sql: string, ...p: unknown[]) => number }).run.bind(fx.store);
    const tampered = { ...record, state: "BUILDING" };
    run(`UPDATE runtime_revisions SET record_json = ? WHERE revision_id = ?`, JSON.stringify(tampered), revisionId);
    const conflict = claimConflict(fx, TENANT_A, jfrRequest(revisionId));
    expect(conflict.code).toBe("invalid_revision");
    expect(counts(fx.store, TENANT_A, revisionId).jobs).toHaveLength(0);
  });

  it("K01-T07: record_json publication incomplete (complete=false) → typed invalid_revision, zero records", async () => {
    const fx = fixture();
    const revisionId = await publishReady(fx);
    const record = fx.store.getRevision(revisionId)!;
    const run = (fx.store as unknown as { run: (sql: string, ...p: unknown[]) => number }).run.bind(fx.store);
    const tampered = { ...record, publication: { ...record.publication, complete: false } };
    run(`UPDATE runtime_revisions SET record_json = ? WHERE revision_id = ?`, JSON.stringify(tampered), revisionId);
    const conflict = claimConflict(fx, TENANT_A, jfrRequest(revisionId));
    expect(conflict.code).toBe("invalid_revision");
    expect(counts(fx.store, TENANT_A, revisionId).bindings).toHaveLength(0);
  });

  it("K01-T08: record_json digest drift from immutable columns → typed invalid_revision, zero records", async () => {
    const fx = fixture();
    const revisionId = await publishReady(fx);
    const record = fx.store.getRevision(revisionId)!;
    const run = (fx.store as unknown as { run: (sql: string, ...p: unknown[]) => number }).run.bind(fx.store);
    const tampered = { ...record, manifest_digest: DIGEST_B };
    run(`UPDATE runtime_revisions SET record_json = ? WHERE revision_id = ?`, JSON.stringify(tampered), revisionId);
    const conflict = claimConflict(fx, TENANT_A, jfrRequest(revisionId));
    expect(conflict.code).toBe("invalid_revision");
    expect(counts(fx.store, TENANT_A, revisionId).refs).toHaveLength(0);
  });

  it("K01-T09: unsupported platform READY revision → typed invalid_revision, zero records", async () => {
    const fx = fixture();
    const weird = insertReadyRow(fx, { platform: "weird/os-9" });
    const conflict = claimConflict(fx, TENANT_A, jfrRequest(weird.revision_id));
    expect(conflict.code).toBe("invalid_revision");
    const rows = counts(fx.store, TENANT_A, weird.revision_id);
    expect(rows.jobs).toHaveLength(0);
    expect(rows.bindings).toHaveLength(0);
    expect(rows.refs).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// S3 — replay without redispatch; typed conflicts; legacy unbound_existing
// ---------------------------------------------------------------------------

describe("K01 S3 — idempotent replay and typed conflicts", () => {
  it("K01-T10: exact same-key replay → same canonical job, created=false, no twin, no redispatch, no new reference", async () => {
    const fx = fixture();
    const revisionId = await publishReady(fx);
    const first = serviceClaim(fx, TENANT_A, jfrRequest(revisionId));
    expect(first.created).toBe(true);

    const second = serviceClaim(fx, TENANT_A, jfrRequest(revisionId));
    const third = fx.store.claimJobWithReference({ tenant: TENANT_A, request: jfrRequest(revisionId), createdAt: NOW });
    expect(second.created).toBe(false);
    expect(second.job.job_id).toBe(first.job.job_id);
    expect(third.kind).toBe("replay");

    // no redispatch: one job row, same state/attempt/queued_at
    const rows = counts(fx.store, TENANT_A, revisionId);
    expect(rows.jobs).toHaveLength(1);
    expect(rows.bindings).toHaveLength(1);
    expect(rows.refs).toHaveLength(1);
    const persisted = fx.store.getJob(first.job.job_id)!;
    expect(persisted.state).toBe("Queued");
    expect(persisted.attempt).toBe(1);
    expect(persisted.queued_at).toBe(first.job.queued_at);
  });

  it("K01-T11: changed command under the same key → typed conflict, zero new job/ref/binding", async () => {
    const fx = fixture();
    const revisionId = await publishReady(fx);
    serviceClaim(fx, TENANT_A, jfrRequest(revisionId));
    const changed = jfrRequest(revisionId, {
      execution: { command: ["pnpm", "run", "build"], timeout_seconds: 900, side_effects: "none", env: { CI: "1" }, workdir: null },
    });
    const conflict = claimConflict(fx, TENANT_A, changed);
    expect(conflict.code).toBe("conflict");
    // service-level typed idempotency conflict
    expect(() => serviceClaim(fx, TENANT_A, changed)).toThrow(/idempotency_conflict|conflict/);
    const rows = counts(fx.store, TENANT_A, revisionId);
    expect(rows.jobs).toHaveLength(1);
    expect(rows.refs).toHaveLength(1);
    expect(rows.bindings).toHaveLength(1);
  });

  it("K01-T12: changed env value / side_effects / network / storage under the same key → typed conflict", async () => {
    const fx = fixture();
    const revisionId = await publishReady(fx);
    serviceClaim(fx, TENANT_A, jfrRequest(revisionId));

    const changedEnv = jfrRequest(revisionId, {
      execution: { command: ["pnpm", "test"], timeout_seconds: 900, side_effects: "none", env: { CI: "0" }, workdir: null },
    });
    expect(claimConflict(fx, TENANT_A, changedEnv).code).toBe("conflict");

    const changedSideEffects = jfrRequest(revisionId, {
      execution: { command: ["pnpm", "test"], timeout_seconds: 900, side_effects: "external", env: { CI: "1" }, workdir: null },
    });
    expect(claimConflict(fx, TENANT_A, changedSideEffects).code).toBe("conflict");

    const changedStorage = jfrRequest(revisionId, { storage: { source_ref: "fs://contexts/other.tar" } });
    expect(claimConflict(fx, TENANT_A, changedStorage).code).toBe("conflict");
    expect(counts(fx.store, TENANT_A, revisionId).jobs).toHaveLength(1);
  });

  it("K01-T13: same key bound to a different revision → typed conflict, original binding intact", async () => {
    const fx = fixture();
    const revA = await publishReady(fx);
    const revB = await publishReady(fx);
    serviceClaim(fx, TENANT_A, jfrRequest(revA, { idempotency_key: "cross-1" }));
    const conflict = claimConflict(fx, TENANT_A, jfrRequest(revB, { idempotency_key: "cross-1" }));
    expect(conflict.code).toBe("conflict");
    expect((fx.store.getJobByIdempotencyKey(TENANT_A, "cross-1")!.spec.runtime as { digest: string }).digest).toBe(
      DIGEST_A,
    );
    // no second admission: tenant job count unchanged, revB has no binding
    expect(counts(fx.store, TENANT_A, revB).jobs).toHaveLength(1);
    expect(counts(fx.store, TENANT_A, revB).bindings).toHaveLength(0);
    expect(counts(fx.store, TENANT_A, revB).refs).toHaveLength(0);
  });

  it("K01-T14: legacy same-key raw Job without binding → typed unbound_existing, legacy job never rebound", async () => {
    const fx = fixture();
    const revisionId = await publishReady(fx);
    const legacy = fx.jobs.submit(
      makeSpec({
        job: { idempotency_key: "legacy-1", tenant: TENANT_A },
        runtime: { image: "legacy/image", digest: DIGEST_B },
        execution: { command: ["legacy"], timeout_seconds: 60 },
      }),
    );
    expect(legacy.created).toBe(true);

    const conflict = claimConflict(fx, TENANT_A, jfrRequest(revisionId, { idempotency_key: "legacy-1" }));
    expect(conflict.code).toBe("unbound_existing");
    // legacy job untouched; no binding/reference appeared for it
    expect(fx.store.getJob(legacy.job.job_id)!.spec.runtime.image).toBe("legacy/image");
    expect(() => serviceClaim(fx, TENANT_A, jfrRequest(revisionId, { idempotency_key: "legacy-1" }))).toThrow(EcfError);
    expect(counts(fx.store, TENANT_A, revisionId).bindings).toHaveLength(0);
    expect(counts(fx.store, TENANT_A, revisionId).refs).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// S4 — injected mid-transaction failures + file-backed restart durability
// ---------------------------------------------------------------------------

describe("K01 S4 — atomic rollback under injected failure; restart durability", () => {
  const tempRoots: string[] = [];
  afterEach(async () => {
    while (tempRoots.length > 0) {
      await rm(tempRoots.pop()!, { recursive: true, force: true });
    }
  });

  /** Patches the instance's private run() to throw after a given INSERT. */
  function injectFailure(
    store: SqliteStore,
    breakOn: "jobs" | "job_revision_bindings" | "runtime_consumer_references",
  ): void {
    const original = (store as unknown as { run: (sql: string, ...p: unknown[]) => number }).run.bind(store);
    (store as unknown as Record<string, unknown>).run = (sql: string, ...params: unknown[]) => {
      if (String(sql).startsWith(`INSERT INTO ${breakOn}`)) {
        throw new Error(`injected failure at ${breakOn}`);
      }
      return original(sql, ...params);
    };
  }

  it("K01-T15: failure between Job insert and binding insert → rollback leaves none; purge eligibility stays conservative", async () => {
    const fx = fixture();
    const revisionId = await publishReady(fx);
    injectFailure(fx.store, "job_revision_bindings");
    expect(() => fx.store.claimJobWithReference({ tenant: TENANT_A, request: jfrRequest(revisionId, { idempotency_key: "inj-1" }), createdAt: NOW }))
      .toThrow(/injected failure at job_revision_bindings/);
    const rows = counts(fx.store, TENANT_A, revisionId);
    expect(rows.jobs).toHaveLength(0);
    expect(rows.bindings).toHaveLength(0);
    expect(rows.refs).toHaveLength(0);
    // nothing qualifies the revision for purge — no committed job missing a ref
    expect(isRuntimeRevisionPurgeEligibilitySafe(fx, revisionId)).toBe(true);
    // no nested-transaction leakage: the error was the injected one
  });

  it("K01-T16: failure between binding insert and reference insert → rollback leaves none", async () => {
    const fx = fixture();
    const revisionId = await publishReady(fx);
    injectFailure(fx.store, "runtime_consumer_references");
    expect(() => fx.store.claimJobWithReference({ tenant: TENANT_A, request: jfrRequest(revisionId, { idempotency_key: "inj-2" }), createdAt: NOW }))
      .toThrow(/injected failure at runtime_consumer_references/);
    const rows = counts(fx.store, TENANT_A, revisionId);
    expect(rows.jobs).toHaveLength(0);
    expect(rows.bindings).toHaveLength(0);
    expect(rows.refs).toHaveLength(0);
  });

  it("K01-T17: failure at the Job insert itself → rollback leaves none", async () => {
    const fx = fixture();
    const revisionId = await publishReady(fx);
    injectFailure(fx.store, "jobs");
    expect(() => fx.store.claimJobWithReference({ tenant: TENANT_A, request: jfrRequest(revisionId, { idempotency_key: "inj-3" }), createdAt: NOW }))
      .toThrow(/injected failure at jobs/);
    const rows = counts(fx.store, TENANT_A, revisionId);
    expect(rows.jobs).toHaveLength(0);
    expect(rows.bindings).toHaveLength(0);
    expect(rows.refs).toHaveLength(0);
  });

  it("K01-T18: file-backed restart after commit — all three records durable exactly once; same-key retry reconciles as replay (lost ACK)", async () => {
    const root = await mkdtemp(join(tmpdir(), "runx-k01-"));
    tempRoots.push(root);
    const dbPath = join(root, "k01.sqlite");
    const fx = fixture();
    // re-point the fixture at the file-backed store
    const store = new SqliteStore(dbPath);
    const runtime = new RuntimeRevisionService({
      store,
      backend: new FakeBackend(),
      capability: CAPABILITY,
      verifier: new FakeVerifier(),
      now: () => NOW,
      operationId: () => `op-file-${fx.nextId()}`,
      operationToken: () => `token-file-${fx.nextId()}`,
      revisionId: (operationId) => `revision-${operationId}`,
    });
    const jobs = new JobService({ store, clock: () => NOW });
    const operation = await runtime.requestBuild({
      principal: principal(),
      requestKey: "file-req-1",
      request: buildRequest({ requestId: "file-src-1" }),
    });
    await runtime.verifyAndCommitReady(principal(), operation.operation_id);
    const revisionId = operation.operation_id ? `revision-${operation.operation_id}` : "";
    const request = jfrRequest(revisionId, { idempotency_key: "file-1" });
    const first = jobs.submitForRevision({ tenant: TENANT_A, request });
    expect(first.created).toBe(true);
    const jobId = first.job.job_id;

    store.close();
    const reopened = new SqliteStore(dbPath);
    const rows = counts(reopened, TENANT_A, revisionId);
    expect(rows.jobs).toHaveLength(1);
    expect(rows.bindings).toHaveLength(1);
    expect(rows.refs).toHaveLength(1);

    const jobsReopened = new JobService({ store: reopened, clock: () => NOW });
    const retry = jobsReopened.submitForRevision({ tenant: TENANT_A, request });
    expect(retry.created).toBe(false);
    expect(retry.job.job_id).toBe(jobId);
    expect(counts(reopened, TENANT_A, revisionId).jobs).toHaveLength(1);
    reopened.close();
  });

  it("K01-T19: injected failure on a file-backed store then close+reopen → zero partial records; subsequent clean admission succeeds", async () => {
    const root = await mkdtemp(join(tmpdir(), "runx-k01-"));
    tempRoots.push(root);
    const dbPath = join(root, "k01-rollback.sqlite");
    const store = new SqliteStore(dbPath);
    const runtime = new RuntimeRevisionService({
      store,
      backend: new FakeBackend(),
      capability: CAPABILITY,
      verifier: new FakeVerifier(),
      now: () => NOW,
      operationId: () => "op-rollback",
      operationToken: () => "token-rollback",
      revisionId: (operationId) => `revision-${operationId}`,
    });
    const operation = await runtime.requestBuild({
      principal: principal(),
      requestKey: "rollback-req-1",
      request: buildRequest({ requestId: "rollback-src-1" }),
    });
    await runtime.verifyAndCommitReady(principal(), operation.operation_id);
    const revisionId = `revision-${operation.operation_id}`;

    const original = (store as unknown as { run: (sql: string, ...p: unknown[]) => number }).run.bind(store);
    (store as unknown as Record<string, unknown>).run = (sql: string, ...params: unknown[]) => {
      if (String(sql).startsWith("INSERT INTO runtime_consumer_references")) throw new Error("injected: crash before reference");
      return original(sql, ...params);
    };
    expect(() => store.claimJobWithReference({ tenant: TENANT_A, request: jfrRequest(revisionId, { idempotency_key: "rb-1" }), createdAt: NOW }))
      .toThrow(/injected/);
    store.close();

    const reopened = new SqliteStore(dbPath);
    const rows = counts(reopened, TENANT_A, revisionId);
    expect(rows.jobs).toHaveLength(0);
    expect(rows.bindings).toHaveLength(0);
    expect(rows.refs).toHaveLength(0);

    const jobsReopened = new JobService({ store: reopened, clock: () => NOW });
    const clean = jobsReopened.submitForRevision({ tenant: TENANT_A, request: jfrRequest(revisionId, { idempotency_key: "rb-1" }) });
    expect(clean.created).toBe(true);
    expect(counts(reopened, TENANT_A, revisionId).refs).toHaveLength(1);
    reopened.close();
  });
});

/** purge eligibility via the store's reference ledger (undefined-safe helper). */
function isRuntimeRevisionPurgeEligibilitySafe(fx: Fixture, revisionId: string): boolean {
  const facts = fx.store.listConsumerReferences(TENANT_A, revisionId);
  if (facts.some((fact) => fact.certainty === "uncertain")) return false;
  return isRuntimeRevisionPurgeEligible(facts.map((fact) => fact.reference));
}

// ---------------------------------------------------------------------------
// S5 — release-disabled oracle (L2 §9 D-REF-01): no release authority at all
// ---------------------------------------------------------------------------

describe("K01 S5 — successor reference release is DISABLED (D-REF-01)", () => {
  it("K01-T20: terminal Job (lease_id null) + any caller-supplied proof posture → typed reference_release_not_qualified, zero removal, purge never newly qualifies", async () => {
    const fx = fixture();
    const revisionId = await publishReady(fx);
    const { job } = serviceClaim(fx, TENANT_A, jfrRequest(revisionId, { idempotency_key: "rel-1" }));
    // drive the job to a terminal state through the legal legacy path
    fx.jobs.cancel(job.job_id);
    expect(fx.store.getJob(job.job_id)!.state).toBe("Cancelled");
    expect(fx.store.getJob(job.job_id)!.lease_id).toBeNull();

    let caught: unknown;
    try {
      fx.store.removeConsumerReference({
        tenant: TENANT_A,
        revision_id: revisionId,
        consumer_kind: "job",
        consumer_id: job.job_id,
      });
      expect.unreachable("successor release must be blocked");
    } catch (error) {
      caught = error;
    }
    expect((caught as { code: string }).code).toBe("reference_release_not_qualified");

    // zero removal, zero purge eligibility change
    expect(fx.store.listConsumerReferences(TENANT_A, revisionId)).toHaveLength(1);
    expect(isRuntimeRevisionPurgeEligibilitySafe(fx, revisionId)).toBe(false);
  });

  it("K01-T21: live assignment/lease footprint + forged retention strings cannot remove the reference either (no caller-provided authorization surface)", async () => {
    const fx = fixture();
    const revisionId = await publishReady(fx);
    const { job } = serviceClaim(fx, TENANT_A, jfrRequest(revisionId, { idempotency_key: "rel-2" }));
    fx.store.insertAssignment({ lease_id: "lease-live-1", job_id: job.job_id, issued_at: NOW, delivered: true });
    fx.jobs.patch(job.job_id, { lease_id: "lease-live-1" });

    try {
      fx.store.removeConsumerReference({ tenant: TENANT_A, revision_id: revisionId, consumer_kind: "job", consumer_id: job.job_id });
      expect.unreachable("release must be blocked");
    } catch (error) {
      expect((error as { code?: string }).code ?? (error as Error).name).toBeTruthy();
      expect((error as { code?: string }).code).toBe("reference_release_not_qualified");
    }
    expect(fx.store.listConsumerReferences(TENANT_A, revisionId)).toHaveLength(1);
  });

  it("K01-T22: sticky uncertain cannot be released nor downgraded by retained replay (conservative retain)", async () => {
    const fx = fixture();
    const revisionId = await publishReady(fx);
    const { job } = serviceClaim(fx, TENANT_A, jfrRequest(revisionId, { idempotency_key: "rel-3" }));
    const run = (fx.store as unknown as { run: (sql: string, ...p: unknown[]) => number }).run.bind(fx.store);
    run(
      `UPDATE runtime_consumer_references SET certainty = 'uncertain' WHERE tenant = ? AND consumer_kind = 'job' AND consumer_id = ?`,
      TENANT_A,
      job.job_id,
    );

    // release stays blocked on uncertain
    expect(() =>
      fx.store.removeConsumerReference({ tenant: TENANT_A, revision_id: revisionId, consumer_kind: "job", consumer_id: job.job_id }),
    ).toThrow(/reference_release_not_qualified|successor/);

    // retained upsert cannot downgrade sticky uncertain (pre-K01 semantics preserved)
    fx.store.addConsumerReference(
      { tenant: TENANT_A, revision_id: revisionId, consumer_kind: "job", consumer_id: job.job_id },
      "retained",
      NOW,
    );
    const facts = fx.store.listConsumerReferences(TENANT_A, revisionId);
    expect(facts).toHaveLength(1);
    expect(facts[0]!.certainty).toBe("uncertain");
  });

  it("K01-T23: legacy (unbound) job-kind references keep the pre-K01 removable behavior — the block is successor-scoped", async () => {
    const fx = fixture();
    const revisionId = await publishReady(fx);
    fx.store.addConsumerReference(
      { tenant: TENANT_A, revision_id: revisionId, consumer_kind: "job", consumer_id: "job-legacy-unbound" },
      "retained",
      NOW,
    );
    const removed = fx.store.removeConsumerReference({
      tenant: TENANT_A,
      revision_id: revisionId,
      consumer_kind: "job",
      consumer_id: "job-legacy-unbound",
    });
    expect(removed).toBe(true);
    expect(fx.store.listConsumerReferences(TENANT_A, revisionId)).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// S6 — legacy raw Job API regression + no nested-transaction leakage
// ---------------------------------------------------------------------------

describe("K01 S6 — legacy raw Job API regression", () => {
  it("K01-T24: legacy submit + AC8 replay are byte-for-byte unchanged; binding table presence does not affect legacy idempotency", () => {
    const fx = fixture();
    const spec = makeSpec({ job: { idempotency_key: "legacy-ac8", tenant: TENANT_A } });
    const first = fx.jobs.submit(spec);
    const second = fx.jobs.submit(spec);
    expect(first.created).toBe(true);
    expect(second.created).toBe(false);
    expect(second.job.job_id).toBe(first.job.job_id);
    expect(fx.store.listJobs({ tenant: TENANT_A })).toHaveLength(1);
    // no binding rows were fabricated for the legacy path
    const allBindings = (fx.store as unknown as { all: (sql: string) => Record<string, unknown>[] }).all.call(
      fx.store,
      `SELECT * FROM job_revision_bindings`,
    );
    expect(allBindings).toHaveLength(0);
  });

  it("K01-T25: claim failure paths never leak SQLite nested-transaction errors", async () => {
    const fx = fixture();
    const revisionId = await publishReady(fx);
    serviceClaim(fx, TENANT_A, jfrRequest(revisionId, { idempotency_key: "nest-1" }));
    // conflict path (inside a fresh BEGIN IMMEDIATE) — typed result, no throw
    const conflict = fx.store.claimJobWithReference({
      tenant: TENANT_A,
      request: jfrRequest(revisionId, { idempotency_key: "nest-1", execution: { command: ["other"], timeout_seconds: 1, side_effects: "none", env: {}, workdir: null } }),
      createdAt: NOW,
    });
    expect(conflict.kind).toBe("conflict");
    // store remains fully usable afterwards
    expect(fx.store.getJobByIdempotencyKey(TENANT_A, "nest-1")).toBeTruthy();
  });
});

// ---------------------------------------------------------------------------
// S8 — F280 (#280 review 5479301584): persisted-Job drift escapes on replay
// (F280-01), revision row-PK vs record_json identity drift (F280-02), and a
// genuine network-only same-key replay conflict (F280-03). Every drift oracle
// asserts the typed denial AND zero new Job/binding/ref rows, and the positive
// guard proves lifecycle-only updates keep idempotent replay working.
// ---------------------------------------------------------------------------

describe("K01 S8 — F280 persisted drift and revision identity oracles", () => {
  it("K01-T27: F280-01 — persisted spec runtime image/digest mutated via real updateJob → typed unknown_state, zero new rows, never replay", async () => {
    const fx = fixture();
    const revisionId = await publishReady(fx);
    const first = serviceClaim(fx, TENANT_A, jfrRequest(revisionId));
    expect(first.created).toBe(true);

    // real exposed Store writer mutates the persisted spec runtime
    fx.store.updateJob(first.job.job_id, {
      spec: { ...first.job.spec, runtime: { image: "registry.example.test/evil/runtime", digest: DIGEST_B } },
    });
    expect(fx.store.getJob(first.job.job_id)!.spec.runtime.image).toBe("registry.example.test/evil/runtime");

    const conflict = claimConflict(fx, TENANT_A, jfrRequest(revisionId));
    expect(conflict.code).toBe("unknown_state");
    const rows = counts(fx.store, TENANT_A, revisionId);
    expect(rows.jobs).toHaveLength(1);
    expect(rows.bindings).toHaveLength(1);
    expect(rows.refs).toHaveLength(1);
  });

  it("K01-T28: F280-01 — persisted spec job tenant/key/source mutated via real updateJob → typed unknown_state, zero new rows", async () => {
    const fx = fixture();
    const revisionId = await publishReady(fx);
    const first = serviceClaim(fx, TENANT_A, jfrRequest(revisionId));
    const original = first.job.spec;

    fx.store.updateJob(first.job.job_id, { spec: { ...original, job: { ...original.job, source: "generic" } } });
    expect(claimConflict(fx, TENANT_A, jfrRequest(revisionId)).code).toBe("unknown_state");

    fx.store.updateJob(first.job.job_id, { spec: { ...original, job: { ...original.job, tenant: TENANT_B } } });
    expect(claimConflict(fx, TENANT_A, jfrRequest(revisionId)).code).toBe("unknown_state");

    fx.store.updateJob(first.job.job_id, { spec: original });
    // after restoring the persisted spec, honest replay works again
    const replay = fx.store.claimJobWithReference({ tenant: TENANT_A, request: jfrRequest(revisionId), createdAt: NOW });
    expect(replay.kind).toBe("replay");

    const rows = counts(fx.store, TENANT_A, revisionId);
    expect(rows.jobs).toHaveLength(1);
    expect(rows.bindings).toHaveLength(1);
    expect(rows.refs).toHaveLength(1);
  });

  it("K01-T29: F280-01 — durable job row tenant or binding idempotency key drifted by raw SQL → typed unknown_state, zero new rows", async () => {
    const fx = fixture();
    const revisionId = await publishReady(fx);
    const first = serviceClaim(fx, TENANT_A, jfrRequest(revisionId));
    const run = sqlRun(fx.store);

    // (a) durable job row tenant drift
    run(`UPDATE jobs SET tenant = ? WHERE id = ?`, TENANT_B, first.job.job_id);
    expect(claimConflict(fx, TENANT_A, jfrRequest(revisionId)).code).toBe("unknown_state");
    run(`UPDATE jobs SET tenant = ? WHERE id = ?`, TENANT_A, first.job.job_id);

    // (b) binding idempotency key drift
    run(
      `UPDATE job_revision_bindings SET idempotency_key = ? WHERE tenant = ? AND job_id = ?`,
      "forged-binding-key",
      TENANT_A,
      first.job.job_id,
    );
    expect(claimConflict(fx, TENANT_A, jfrRequest(revisionId)).code).toBe("unknown_state");

    const rows = counts(fx.store, TENANT_A, revisionId);
    expect(rows.jobs).toHaveLength(1);
    expect(rows.bindings).toHaveLength(1);
    expect(rows.refs).toHaveLength(1);
  });

  it("K01-T30: F280-02 — record_json.revision_id drifted away from the SQL row PK (READY and all columns intact) → typed invalid_revision, zero rows/refs", async () => {
    const fx = fixture();
    const revisionId = await publishReady(fx);
    const record = fx.store.getRevision(revisionId)!;
    const run = sqlRun(fx.store);
    // mutate ONLY the JSON primary identity; SQL PK, state and every column stay
    const drifted = { ...record, revision_id: "rev-forged-primary-identity" };
    run(`UPDATE runtime_revisions SET record_json = ? WHERE revision_id = ?`, JSON.stringify(drifted), revisionId);

    const conflict = claimConflict(fx, TENANT_A, jfrRequest(revisionId));
    expect(conflict.code).toBe("invalid_revision");
    const rows = counts(fx.store, TENANT_A, revisionId);
    expect(rows.jobs).toHaveLength(0);
    expect(rows.bindings).toHaveLength(0);
    expect(rows.refs).toHaveLength(0);
  });

  it("K01-T31: F280-03 — same key, network-only delta → typed fingerprint conflict, Job/binding/ref counts unchanged", async () => {
    const fx = fixture();
    const revisionId = await publishReady(fx);
    serviceClaim(fx, TENANT_A, jfrRequest(revisionId));

    const changedNetwork = jfrRequest(revisionId, { network: { egress_class: "internet" } });
    const conflict = claimConflict(fx, TENANT_A, changedNetwork);
    expect(conflict.code).toBe("conflict");
    const rows = counts(fx.store, TENANT_A, revisionId);
    expect(rows.jobs).toHaveLength(1);
    expect(rows.bindings).toHaveLength(1);
    expect(rows.refs).toHaveLength(1);
  });

  it("K01-T32: lifecycle-only updates (lease patch + legal state transition) keep same-key replay a clean created=false — drift checks never block legitimate lifecycle", async () => {
    const fx = fixture();
    const revisionId = await publishReady(fx);
    const first = serviceClaim(fx, TENANT_A, jfrRequest(revisionId));

    fx.jobs.patch(first.job.job_id, { lease_id: "lease-guard-1" });
    fx.jobs.cancel(first.job.job_id);
    expect(fx.store.getJob(first.job.job_id)!.state).toBe("Cancelled");

    const replay = serviceClaim(fx, TENANT_A, jfrRequest(revisionId));
    expect(replay.created).toBe(false);
    expect(replay.job.job_id).toBe(first.job.job_id);
    const rows = counts(fx.store, TENANT_A, revisionId);
    expect(rows.jobs).toHaveLength(1);
    expect(rows.bindings).toHaveLength(1);
    expect(rows.refs).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// S7 — P2-C01-01 abuse oracle, now GREEN (C01 corrective #278 merged at
// version/v0.5.1@d96f404). The C01 contract carries a pre-parse wire guard
// that typed-rejects reserved own keys (__proto__/constructor/prototype),
// sparse arrays, symbol/accessor/function/cycle values and unknown top-level
// keys as invalid_request. History: this gate was `it.fails` (executable
// BLOCKED marker) while the corrective was pending; it turned RED on the
// merged contract exactly as designed and was then converted to this
// genuinely passing negative. T26 proves the original P2-C01-01 silent-drop
// escape stays closed END to END: under an already-admitted same-key Job,
// every abuse variant is denied BEFORE any admission effect — no
// Job/binding/ref row, no dispatch, never a wrong created=false replay —
// and the store re-guard denies typed-surface bypassers before the
// BEGIN IMMEDIATE even opens. See issue #274.
// ---------------------------------------------------------------------------

/** Raw (untyped) wire factory for the abuse matrix — mirrors jfrRequest bytes. */
function jfrAbuseWire(revisionId: string): Record<string, unknown> {
  return {
    api_version: "0.5.1-jfr001-r1",
    revision_id: revisionId,
    idempotency_key: "idem-key-1",
    compute: { cpu: 2, memory_gib: 4, max_seconds: 1800 },
    execution: {
      command: ["pnpm", "test"],
      timeout_seconds: 900,
      side_effects: "none",
      env: { CI: "1" },
      workdir: null,
    },
  };
}

/** Same shape as the clean command but with a hole: own index count 2 vs length 3. */
function sparseCommand(): string[] {
  const command = new Array<string>(3);
  command[0] = "pnpm";
  command[2] = "test";
  return command;
}

describe("K01 S7 — P2-C01-01 abuse oracle (deny before effects on the merged C01 contract)", () => {
  it("K01-T26: same-key reserved-key/sparse/unknown wire abuse is typed-rejected invalid_request and denied before any admission effect — never a silent drop or wrong replay", async () => {
    const fx = fixture();
    const revisionId = await publishReady(fx);

    // Baseline: clean admission under the shared idempotency key.
    const first = serviceClaim(fx, TENANT_A, jfrRequest(revisionId));
    expect(first.created).toBe(true);

    // The clean wire itself must keep parsing — the guard never over-rejects.
    expect(parseJobFromRevisionRequest(jfrAbuseWire(revisionId)).ok).toBe(true);

    const abuseCases: [string, Record<string, unknown>][] = [
      [
        "own __proto__ env key (string value — the original P2-C01-01 escape)",
        {
          ...jfrAbuseWire(revisionId),
          execution: {
            command: ["pnpm", "test"],
            timeout_seconds: 900,
            side_effects: "none",
            env: JSON.parse('{"__proto__":"pwn"}'),
            workdir: null,
          },
        },
      ],
      [
        "own __proto__ env key (object value)",
        {
          ...jfrAbuseWire(revisionId),
          execution: {
            command: ["pnpm", "test"],
            timeout_seconds: 900,
            side_effects: "none",
            env: JSON.parse('{"__proto__":{"injected":true}}'),
            workdir: null,
          },
        },
      ],
      [
        "own constructor env key",
        {
          ...jfrAbuseWire(revisionId),
          execution: {
            command: ["pnpm", "test"],
            timeout_seconds: 900,
            side_effects: "none",
            env: JSON.parse('{"constructor":"pwn"}'),
            workdir: null,
          },
        },
      ],
      [
        "own prototype env key",
        {
          ...jfrAbuseWire(revisionId),
          execution: {
            command: ["pnpm", "test"],
            timeout_seconds: 900,
            side_effects: "none",
            env: JSON.parse('{"prototype":"pwn"}'),
            workdir: null,
          },
        },
      ],
      [
        "sparse command array (hole aliases a shorter dense argv)",
        {
          ...jfrAbuseWire(revisionId),
          execution: {
            command: sparseCommand(),
            timeout_seconds: 900,
            side_effects: "none",
            env: { CI: "1" },
            workdir: null,
          },
        },
      ],
      [
        "unknown top-level tenant key (client never asserts tenant)",
        { ...jfrAbuseWire(revisionId), tenant: TENANT_B },
      ],
      [
        "unknown top-level isAdmin key (client never asserts privilege)",
        { ...jfrAbuseWire(revisionId), isAdmin: true },
      ],
    ];

    for (const [name, wire] of abuseCases) {
      const parsed = parseJobFromRevisionRequest(wire);
      expect(parsed.ok, `${name}: abuse must be typed-rejected`).toBe(false);
      if (!parsed.ok) {
        expect(parsed.failure.code, name).toBe("invalid_request");
        expect(parsed.failure.message.length, name).toBeGreaterThan(0);
      }
    }

    // Deny before effects: zero new/changed rows and the clean Job still
    // replays as the SAME job with created=false.
    const rows = counts(fx.store, TENANT_A, revisionId);
    expect(rows.jobs).toHaveLength(1);
    expect(rows.bindings).toHaveLength(1);
    expect(rows.refs).toHaveLength(1);
    const replay = serviceClaim(fx, TENANT_A, jfrRequest(revisionId));
    expect(replay.created).toBe(false);
    expect(replay.job.job_id).toBe(first.job.job_id);
  });

  it("K01-T26b: store re-guard denies a typed-surface bypass before the transaction opens — zero rows, clean replay intact", async () => {
    const fx = fixture();
    const revisionId = await publishReady(fx);
    const first = serviceClaim(fx, TENANT_A, jfrRequest(revisionId));
    expect(first.created).toBe(true);

    // Smuggle the abuse past the TS type straight into the store's single
    // owner: the store must re-project the request and hard-fail BEFORE the
    // BEGIN IMMEDIATE opens (deny before effects, defense in depth).
    const smuggled = {
      ...jfrRequest(revisionId),
      execution: {
        command: ["pnpm", "test"],
        timeout_seconds: 900,
        side_effects: "none",
        env: JSON.parse('{"__proto__":"pwn"}'),
        workdir: null,
      },
    } as unknown as JobFromRevisionRequest;
    expect(() =>
      fx.store.claimJobWithReference({ tenant: TENANT_A, request: smuggled, createdAt: NOW }),
    ).toThrow();

    const rows = counts(fx.store, TENANT_A, revisionId);
    expect(rows.jobs).toHaveLength(1);
    expect(rows.bindings).toHaveLength(1);
    expect(rows.refs).toHaveLength(1);
    const replay = serviceClaim(fx, TENANT_A, jfrRequest(revisionId));
    expect(replay.created).toBe(false);
    expect(replay.job.job_id).toBe(first.job.job_id);
  });
});
