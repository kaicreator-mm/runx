/**
 * U03 research fixture — Issue #253 (research/v0.5.1-atomic-job-revision-claim).
 *
 * Executable falsification of the atomic Revision→Job+binding+reference owner
 * claim on REAL components only:
 *   - SqliteStore on Node's built-in `node:sqlite` (real: jobs,
 *     runtime_revisions, runtime_consumer_references, job_revision_bindings,
 *     CHECK/UNIQUE/FK constraints, actual BEGIN IMMEDIATE transactions,
 *     actual store-row operations, file-backed reopen)
 *   - RuntimeRevisionService (real: admission, verifier handshake, READY commit,
 *     projection, purge eligibility)
 *   - JobService (real: construction semantics, lifecycle transitions, legacy
 *     submit/replay control flow — unchanged)
 * Permitted deterministic fakes: build backend transport, registry verifier,
 * clock, id/token generators. Revision records, store semantics, transactions
 * and job admission under test are never faked.
 *
 * Source changes under test are SPIKE_ONLY_NOT_PRODUCTION
 * (src/store/sqlite.ts claimJobWithReference/safeReleaseJobReference +
 * src/jobs.ts submitForRevision/releaseRevisionReference) on this unmerged
 * research branch (R2 §3.2 / §7 F251-02/F251-03 candidates; L2 #244).
 *
 * Isolated research evidence; NOT a product test, NOT merged.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  EcfError,
  ManifestDigestSchema,
  ManifestMediaTypeSchema,
  buildInputFingerprint,
  isRuntimeRevisionPurgeEligible,
} from "@ecf/contracts";
import type { BuildBackendCapability, BuildRequest, JobSpec } from "@ecf/contracts";
import { JobService } from "../src/jobs.ts";
import type { SubmitJobForRevisionInput } from "../src/jobs.ts";
import {
  RuntimeRevisionService,
  RuntimeRevisionServiceError,
} from "../src/runtime-revisions.ts";
import type {
  RuntimeManifestVerificationInput,
  RuntimeManifestVerificationResult,
  RuntimeManifestVerifier,
} from "../src/runtime-revisions.ts";
import { SqliteStore, SqliteSingleActiveError } from "../src/store/sqlite.ts";
import type { JobRecord } from "../src/store/sqlite.ts";
import { makeSpec } from "./fakes.ts";

const DIGEST_A = ManifestDigestSchema.parse(`sha256:${"a".repeat(64)}`);
const DIGEST_B = ManifestDigestSchema.parse(`sha256:${"b".repeat(64)}`);
const DIGEST_EVIL = ManifestDigestSchema.parse(`sha256:${"e".repeat(64)}`);
const MEDIA = ManifestMediaTypeSchema.parse("application/vnd.oci.image.manifest.v1+json");
// Deliberately NOT constructible via ManifestMediaTypeSchema: config media
// types must be rejected by the real registration path.
const CONFIG_MEDIA = "application/vnd.oci.image.config.v1+json";
const REPOSITORY = "registry.example.test/runx/runtime";
const PLATFORM = "linux/amd64";
const PLATFORM_ARM = "linux/arm64";
const TENANT_A = "tenant-a";
const TENANT_B = "tenant-b";
const NOW = "2026-10-10T00:00:00Z";

const CAPABILITY: BuildBackendCapability = {
  backend_id: "buildkit-test",
  backend_version: "0.26.0",
  frontend: "dockerfile.v1",
  secret_references: true,
  supported_platforms: [PLATFORM, PLATFORM_ARM],
};

function principal(tenant = TENANT_A, isAdmin = false) {
  return { tenant, isAdmin };
}

function request(): BuildRequest {
  return {
    request_id: "request-u03",
    source: {
      source_id: "source-u03",
      tenant: TENANT_A,
      context_ref: "contexts/source-u03.tar",
      context_hash: "context-hash-u03",
      dockerfile_path: "Dockerfile",
      uploaded_by: "user-a",
      source_revision: "git-u03",
    },
    target: null,
    args: {},
    platform: PLATFORM,
    secrets: [],
  } as BuildRequest;

}

class FakeBackend {
  calls = 0;
  mode: "success" | "failed" | "ambiguous" = "success";

  async execute(req: BuildRequest, capability: BuildBackendCapability): Promise<unknown> {
    this.calls += 1;
    const inputFingerprint = buildInputFingerprint({
      context_hash: req.source.context_hash,
      dockerfile_path: req.source.dockerfile_path,
      target: req.target ?? null,
      args: req.args,
      platform: req.platform,
      backend_id: capability.backend_id,
      frontend: capability.frontend,
    });
    if (this.mode === "failed") {
      return { kind: "FAILED", message: "backend failed safely", log_ref: "logs/failed.txt" };
    }
    if (this.mode === "ambiguous") {
      return {
        kind: "PUBLICATION_AMBIGUOUS",
        observed: "push outcome could not be verified",
        reported_digest: DIGEST_A,
        log_ref: "logs/ambiguous.txt",
      };
    }
    return {
      kind: "SUCCEEDED_PUBLISHED",
      repository: REPOSITORY,
      manifest_digest: DIGEST_A,
      manifest_media_type: MEDIA,
      platform: req.platform,
      input_fingerprint: inputFingerprint,
      provenance_ref: "provenance/u03.json",
      log_ref: "logs/success.txt",
    };
  }
}

class FakeVerifier implements RuntimeManifestVerifier {
  calls: RuntimeManifestVerificationInput[] = [];
  outcome: "verified" | "unavailable" = "verified";

  async verify(input: RuntimeManifestVerificationInput): Promise<RuntimeManifestVerificationResult> {
    this.calls.push(input);
    if (this.outcome === "unavailable") {
      return { verified: false, error: "registry unavailable", evidence_ref: "verify/unavailable.txt" };
    }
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
  backend: FakeBackend;
  verifier: FakeVerifier;
  nextId: () => number;
}

let idSeq = 0;
function fixture(): Fixture {
  idSeq += 1;
  const base = idSeq * 1000;
  let next = 0;
  const nextId = () => base + ++next;
  const store = new SqliteStore(":memory:");
  const backend = new FakeBackend();
  const verifier = new FakeVerifier();
  const runtime = new RuntimeRevisionService({
    store,
    backend,
    capability: CAPABILITY,
    verifier,
    now: () => NOW,
    operationId: () => `op-${nextId()}`,
    operationToken: () => `token-${nextId()}`,
    revisionId: (operationId) => (operationId ? `revision-${operationId}` : `revision-prebuilt-${nextId()}`),
  });
  const jobs = new JobService({ store, clock: () => NOW });
  return { store, runtime, jobs, backend, verifier, nextId };
}

/** Publish one verified READY dockerfile revision for TENANT_A (real path). */
async function publishReadyRevision(fx: Fixture): Promise<string> {
  const operation = await fx.runtime.requestBuild(
    { principal: principal(), requestKey: `u03-req-${fx.nextId()}`, request: request() },
  );
  expect(operation.state).toBe("VERIFYING");
  const outcome = await fx.runtime.verifyAndCommitReady(principal(), operation.operation_id);
  expect(outcome.kind).toBe("ready");
  return (outcome as { kind: "ready"; revision: { revision_id: string } }).revision.revision_id;
}

function revisionInput(fx: Fixture, revisionId: string, overrides: Partial<SubmitJobForRevisionInput> = {}): SubmitJobForRevisionInput {
  return {
    tenant: TENANT_A,
    revisionId,
    idempotencyKey: overrides.idempotencyKey ?? `u03-key-${fx.nextId()}`,
    command: ["pnpm", "test"],
    timeoutSeconds: 900,
    sideEffects: "none",
    compute: { cpu: 2, memory_gib: 4, max_seconds: 1800 },
    ...overrides,
  };
}

function counts(store: SqliteStore, tenant: string, revisionId: string) {
  const refs = store.listConsumerReferences(tenant, revisionId);
  const bindings = (store as unknown as { all: (sql: string, ...p: unknown[]) => Record<string, unknown>[] })
    .all(`SELECT * FROM job_revision_bindings WHERE tenant = ?`, tenant);
  return { refs, bindings: bindings.length };
}

function expectNoEffects(store: SqliteStore, jobs: JobService, tenant: string, revisionId: string | null): void {
  expect(jobs.list()).toHaveLength(0);
  if (revisionId != null) {
    const { refs } = counts(store, tenant, revisionId);
    expect(refs).toHaveLength(0);
  }
  expect(
    (store as unknown as { all: (sql: string, ...p: unknown[]) => Record<string, unknown>[] })
      .all(`SELECT * FROM job_revision_bindings`),
  ).toHaveLength(0);
}

// ---------------------------------------------------------------------------
// S1 — positive: one verified READY revision → Job+binding+reference in ONE
// transaction; JobService lifecycle stays valid
// ---------------------------------------------------------------------------

describe("S1 — atomic claim commits Job + binding + exactly one reference", () => {
  it("binds exact stored repository+digest, Queued job, one retained ref, valid lifecycle", async () => {
    const fx = fixture();
    const revisionId = await publishReadyRevision(fx);

    const submitted = fx.jobs.submitForRevision(revisionInput(fx, revisionId));
    expect(submitted.created).toBe(true);
    expect(submitted.job.state).toBe("Queued");
    expect(submitted.job.not_before).toBeNull();
    expect(submitted.job.spec.runtime).toEqual({ image: REPOSITORY, digest: DIGEST_A });

    // persisted rows
    const persisted = fx.jobs.get(submitted.job.job_id);
    expect(persisted.spec.runtime).toEqual({ image: REPOSITORY, digest: DIGEST_A });
    const { refs, bindings } = counts(fx.store, TENANT_A, revisionId);
    expect(refs).toHaveLength(1);
    expect(refs[0]?.reference).toMatchObject({ consumer_kind: "job", consumer_id: persisted.job_id });
    expect(refs[0]?.certainty).toBe("retained");
    expect(bindings).toBe(1);

    // JobService lifecycle remains valid: Queued → Placing transition works
    const placing = fx.jobs.transition(persisted.job_id, "Placing");
    expect(placing.state).toBe("Placing");
    expect(fx.jobs.list({ tenant: TENANT_A })).toHaveLength(1);
  });

  it("exactly one scheduler-eligible Queued job; replay does not duplicate admission", async () => {
    const fx = fixture();
    const revisionId = await publishReadyRevision(fx);
    fx.jobs.submitForRevision(revisionInput(fx, revisionId, { idempotencyKey: "sched-1" }));
    fx.jobs.submitForRevision(revisionInput(fx, revisionId, { idempotencyKey: "sched-1" }));
    const queued = fx.jobs.list({ state: "Queued", tenant: TENANT_A });
    expect(queued).toHaveLength(1);
    expect(queued[0]?.not_before).toBeNull();
    const { refs } = counts(fx.store, TENANT_A, revisionId);
    expect(refs).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// S2 — negatives: invalid / non-READY / drift / foreign / forged facts are
// rejected before any Job/ref/binding effect; no cross-tenant private read
// ---------------------------------------------------------------------------

describe("S2 — rejection before any effect", () => {
  it("unknown/guessed revision id → not_found, zero effects", async () => {
    const fx = fixture();
    expect(() => fx.jobs.submitForRevision(revisionInput(fx, "revision-guessed-404")))
      .toThrow(EcfError);
    expectNoEffects(fx.store, fx.jobs, TENANT_A, null);
  });

  it("failed backend → no revision record → rejected, zero effects", async () => {
    const fx = fixture();
    fx.backend.mode = "failed";
    const operation = await fx.runtime.requestBuild(
      { principal: principal(), requestKey: "u03-s2-failed", request: request() },
    );
    expect(operation.state).toBe("FAILED");
    expect(() => fx.jobs.submitForRevision(revisionInput(fx, `revision-${operation.operation_id}`)))
      .toThrow(EcfError);
    expect(fx.store.listRevisions(TENANT_A)).toHaveLength(0);
    expectNoEffects(fx.store, fx.jobs, TENANT_A, null);
  });

  it("verifier unavailable at VERIFYING → PUBLICATION_AMBIGUOUS → no revision → rejected", async () => {
    const fx = fixture();
    fx.verifier.outcome = "unavailable";
    const operation = await fx.runtime.requestBuild(
      { principal: principal(), requestKey: "u03-s2-unver", request: request() },
    );
    expect(operation.state).toBe("VERIFYING");
    const outcome = await fx.runtime.verifyAndCommitReady(principal(), operation.operation_id);
    expect(outcome.kind).toBe("not-ready");
    expect((outcome as { operation: { state: string } }).operation.state).toBe("PUBLICATION_AMBIGUOUS");
    expect(() => fx.jobs.submitForRevision(revisionInput(fx, `revision-${operation.operation_id}`)))
      .toThrow(EcfError);
    expect(fx.store.listRevisions(TENANT_A)).toHaveLength(0);
    expectNoEffects(fx.store, fx.jobs, TENANT_A, null);
  });

  it("wrong media type (config) rejected at registration → no revision → rejected", async () => {
    const fx = fixture();
    await expect(fx.runtime.registerPrebuilt({
      principal: principal(),
      repository: REPOSITORY,
      manifestDigest: DIGEST_A,
      manifestMediaType: CONFIG_MEDIA,
      platform: PLATFORM,
      prebuiltIndex: "index-u03",
    })).rejects.toThrow();
    expect(fx.store.listRevisions(TENANT_A)).toHaveLength(0);
    expect(() => fx.jobs.submitForRevision(revisionInput(fx, "revision-prebuilt-x"))).toThrow(EcfError);
    expectNoEffects(fx.store, fx.jobs, TENANT_A, null);
  });

  it("record_json/READY-column drift (replaceRevision writes BUILDING record) → typed conflict, zero effects", async () => {
    const fx = fixture();
    const revisionId = await publishReadyRevision(fx);
    const record = fx.store.getRevision(revisionId);
    expect(record?.state).toBe("READY");
    // H2-X1 reproduction: public replaceRevision writes record_json only.
    fx.store.replaceRevision({ ...(record as NonNullable<typeof record>), state: "BUILDING", publication: { complete: false, platform_verified: false, verified_at: null } });
    // Service precheck rejects…
    expect(() => fx.jobs.submitForRevision(revisionInput(fx, revisionId, { idempotencyKey: "drift-1" })))
      .toThrow(EcfError);
    // …and no effect was produced.
    expectNoEffects(fx.store, fx.jobs, TENANT_A, revisionId);
  });

  it("store-level transaction guard rejects non-READY record even when the caller passes READY expectations", async () => {
    const fx = fixture();
    const revisionId = await publishReadyRevision(fx);
    const record = fx.store.getRevision(revisionId) as NonNullable<ReturnType<SqliteStore["getRevision"]>>;
    fx.store.replaceRevision({ ...record, state: "BUILDING", publication: { complete: false, platform_verified: false, verified_at: null } });
    const spec: JobSpec = makeSpec({ job: { tenant: TENANT_A, idempotency_key: "store-drift-1" }, runtime: { image: REPOSITORY, digest: DIGEST_A } });
    const job: JobRecord = {
      job_id: "job-storedrift",
      spec,
      state: "Queued",
      attempt: 1,
      lease_id: null,
      placement_id: null,
      cancel_requested: false,
      created_at: NOW,
      updated_at: NOW,
      queued_at: NOW,
      started_at: null,
      finished_at: null,
      result: null,
      last_error: null,
      not_before: null,
    };
    const claim = fx.store.claimJobWithReference({
      job,
      revisionId,
      fingerprint: fx.store.revisionJobBindingFingerprint(revisionId, JSON.stringify(spec)),
      expected: { tenant: TENANT_A, repository: REPOSITORY, manifestDigest: DIGEST_A, platform: PLATFORM },
      reference: { tenant: TENANT_A, revision_id: revisionId, consumer_kind: "job", consumer_id: job.job_id },
      createdAt: NOW,
    });
    expect(claim.kind).toBe("conflict");
    expect((claim as { code: string }).code).toBe("revision_not_ready");
    expect(fx.jobs.list()).toHaveLength(0);
    expect(counts(fx.store, TENANT_A, revisionId).refs).toHaveLength(0);
  });

  it("record_json vs immutable-column tampering → typed record_column_drift, zero effects", async () => {
    const fx = fixture();
    const revisionId = await publishReadyRevision(fx);
    const record = fx.store.getRevision(revisionId) as NonNullable<ReturnType<SqliteStore["getRevision"]>>;
    const tampered = { ...record, platform: PLATFORM_ARM };
    (fx.store as unknown as { db: { exec: (sql: string) => void; prepare: (sql: string) => { run: (...p: unknown[]) => unknown } } })
      .db.prepare(`UPDATE runtime_revisions SET record_json = ? WHERE revision_id = ?`)
      .run(JSON.stringify(tampered), revisionId);
    const spec: JobSpec = makeSpec({ job: { tenant: TENANT_A, idempotency_key: "tamper-1" }, runtime: { image: REPOSITORY, digest: DIGEST_A } });
    const job: JobRecord = {
      job_id: "job-tamper",
      spec,
      state: "Queued",
      attempt: 1,
      lease_id: null,
      placement_id: null,
      cancel_requested: false,
      created_at: NOW,
      updated_at: NOW,
      queued_at: NOW,
      started_at: null,
      finished_at: null,
      result: null,
      last_error: null,
      not_before: null,
    };
    const claim = fx.store.claimJobWithReference({
      job,
      revisionId,
      fingerprint: fx.store.revisionJobBindingFingerprint(revisionId, JSON.stringify(spec)),
      expected: { tenant: TENANT_A, repository: REPOSITORY, manifestDigest: DIGEST_A, platform: PLATFORM },
      reference: { tenant: TENANT_A, revision_id: revisionId, consumer_kind: "job", consumer_id: job.job_id },
      createdAt: NOW,
    });
    expect(claim.kind).toBe("conflict");
    expect((claim as { code: string }).code).toBe("record_column_drift");
    expect(fx.jobs.list()).toHaveLength(0);
  });

  it("forged projected identity (wrong platform/digest expectation) → revision_identity_mismatch, zero effects", async () => {
    const fx = fixture();
    const revisionId = await publishReadyRevision(fx);
    const spec: JobSpec = makeSpec({ job: { tenant: TENANT_A, idempotency_key: "forge-1" }, runtime: { image: REPOSITORY, digest: DIGEST_EVIL } });
    const job: JobRecord = {
      job_id: "job-forge",
      spec,
      state: "Queued",
      attempt: 1,
      lease_id: null,
      placement_id: null,
      cancel_requested: false,
      created_at: NOW,
      updated_at: NOW,
      queued_at: NOW,
      started_at: null,
      finished_at: null,
      result: null,
      last_error: null,
      not_before: null,
    };
    const claim = fx.store.claimJobWithReference({
      job,
      revisionId,
      fingerprint: fx.store.revisionJobBindingFingerprint(revisionId, JSON.stringify(spec)),
      expected: { tenant: TENANT_A, repository: REPOSITORY, manifestDigest: DIGEST_EVIL, platform: PLATFORM },
      reference: { tenant: TENANT_A, revision_id: revisionId, consumer_kind: "job", consumer_id: job.job_id },
      createdAt: NOW,
    });
    expect(claim.kind).toBe("conflict");
    expect((claim as { code: string }).code).toBe("revision_identity_mismatch");
    const persisted = fx.jobs.maybeGet("job-forge");
    expect(persisted).toBeUndefined();
    expect(counts(fx.store, TENANT_A, revisionId).refs).toHaveLength(0);
  });

  it("foreign tenant: existence-hidden rejection, no cross-tenant private read, zero effects", async () => {
    const fx = fixture();
    const revisionId = await publishReadyRevision(fx);
    // tenant B cannot see or project the revision
    expect(fx.runtime.getRevision(principal(TENANT_B), revisionId)).toBeUndefined();
    expect(fx.runtime.projectForJob(principal(TENANT_B), revisionId)).toBeUndefined();
    // tenant B cannot claim it through the owner path
    expect(() => fx.jobs.submitForRevision(revisionInput(fx, revisionId, { tenant: TENANT_B, idempotencyKey: "foreign-1" })))
      .toThrow(EcfError);
    expect(fx.jobs.list({ tenant: TENANT_B })).toHaveLength(0);
    expect(fx.jobs.list({ tenant: TENANT_A })).toHaveLength(0);
    expect(counts(fx.store, TENANT_A, revisionId).refs).toHaveLength(0);
    // owner tenant is unaffected
    fx.jobs.submitForRevision(revisionInput(fx, revisionId, { idempotencyKey: "after-foreign" }));
    expect(fx.jobs.list({ tenant: TENANT_A })).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// S3 — idempotency: same-intent replay; typed conflict on changed intent;
// legacy unbound collision
// ---------------------------------------------------------------------------

describe("S3 — idempotent replay and typed conflicts", () => {
  it("same key + identical canonical input → same Job, created=false, no duplicate rows/dispatch", async () => {
    const fx = fixture();
    const revisionId = await publishReadyRevision(fx);
    const input = revisionInput(fx, revisionId, { idempotencyKey: "idem-1" });
    const first = fx.jobs.submitForRevision(input);
    const second = fx.jobs.submitForRevision({ ...input, command: [...input.command] });
    expect(first.created).toBe(true);
    expect(second.created).toBe(false);
    expect(second.job.job_id).toBe(first.job.job_id);
    expect(second.job.spec.runtime).toEqual(first.job.spec.runtime);
    expect(fx.jobs.list()).toHaveLength(1);
    const { refs, bindings } = counts(fx.store, TENANT_A, revisionId);
    expect(refs).toHaveLength(1);
    expect(bindings).toBe(1);
  });

  it("same key + changed command → typed fingerprint_mismatch, zero additional ref/job", async () => {
    const fx = fixture();
    const revisionId = await publishReadyRevision(fx);
    const input = revisionInput(fx, revisionId, { idempotencyKey: "chg-1" });
    const first = fx.jobs.submitForRevision(input);
    try {
      fx.jobs.submitForRevision({ ...input, command: ["pnpm", "run", "attack"] });
      expect.unreachable("changed command must conflict");
    } catch (error) {
      expect(error).toBeInstanceOf(EcfError);
      expect((error as EcfError).code).toBe("idempotency_conflict");
      expect((error as EcfError).details).toMatchObject({ code: "fingerprint_mismatch" });
    }
    expect(fx.jobs.list()).toHaveLength(1);
    expect(fx.jobs.get(first.job.job_id).spec.execution.command).toEqual(["pnpm", "test"]);
    expect(counts(fx.store, TENANT_A, revisionId).refs).toHaveLength(1);
  });

  it("same key + changed compute/timeout → typed conflict; same key + different revision → revision_mismatch", async () => {
    const fx = fixture();
    const revisionIdA = await publishReadyRevision(fx);
    const operationB = await fx.runtime.registerPrebuilt({
      principal: principal(),
      repository: REPOSITORY,
      manifestDigest: DIGEST_B,
      manifestMediaType: MEDIA,
      platform: PLATFORM,
      prebuiltIndex: "index-b",
      revisionId: "revision-prebuilt-b",
    });
    expect(operationB.state).toBe("READY");
    const input = revisionInput(fx, revisionIdA, { idempotencyKey: "mix-1" });
    fx.jobs.submitForRevision(input);
    try {
      fx.jobs.submitForRevision({ ...input, timeoutSeconds: 60 });
      expect.unreachable("changed timeout must conflict");
    } catch (error) {
      expect((error as EcfError).code).toBe("idempotency_conflict");
    }
    try {
      fx.jobs.submitForRevision({ ...input, revisionId: "revision-prebuilt-b" });
      expect.unreachable("changed revision must conflict");
    } catch (error) {
      expect((error as EcfError).details).toMatchObject({ code: "revision_mismatch" });
    }
    expect(fx.jobs.list()).toHaveLength(1);
    const refsA = counts(fx.store, TENANT_A, revisionIdA).refs;
    const refsB = counts(fx.store, TENANT_A, "revision-prebuilt-b").refs;
    expect(refsA).toHaveLength(1);
    expect(refsB).toHaveLength(0);
  });

  it("legacy job holds the key with no binding → unbound_existing typed conflict, zero new refs", async () => {
    const fx = fixture();
    const revisionId = await publishReadyRevision(fx);
    const legacy = fx.jobs.submit(makeSpec({
      job: { tenant: TENANT_A, idempotency_key: "legacy-1" },
      runtime: { image: "registry.example.test/legacy/other", digest: DIGEST_EVIL },
    }));
    expect(legacy.created).toBe(true);
    try {
      fx.jobs.submitForRevision(revisionInput(fx, revisionId, { idempotencyKey: "legacy-1" }));
      expect.unreachable("unbound legacy key must conflict");
    } catch (error) {
      expect((error as EcfError).details).toMatchObject({ code: "unbound_existing" });
    }
    expect(fx.jobs.get(legacy.job.job_id).spec.runtime).toEqual({ image: "registry.example.test/legacy/other", digest: DIGEST_EVIL });
    expect(counts(fx.store, TENANT_A, revisionId).refs).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// S4 — injected failure windows: rollback leaves NEITHER job NOR reference;
// conservative purge eligibility preserved; old composition windows reproduced
// ---------------------------------------------------------------------------

describe("S4 — injected mid-transaction failures roll back atomically", () => {
  function injectedFixture(breakAfter: "job" | "binding"): Fixture & { store: SqliteStore } {
    const fx = fixture();
    const originalBinding = (fx.store as unknown as { spikeInsertBindingRow: (r: unknown) => void }).spikeInsertBindingRow.bind(fx.store);
    const originalRef = (fx.store as unknown as { spikeInsertJobReferenceRow: (r: unknown, c: unknown, t: unknown) => void }).spikeInsertJobReferenceRow.bind(fx.store);
    if (breakAfter === "job") {
      (fx.store as unknown as Record<string, unknown>).spikeInsertBindingRow = () => {
        throw new Error("injected: crash after Job insert, before binding");
      };
    } else {
      (fx.store as unknown as Record<string, unknown>).spikeInsertBindingRow = originalBinding;
      (fx.store as unknown as Record<string, unknown>).spikeInsertJobReferenceRow = () => {
        throw new Error("injected: crash after binding insert, before reference");
      };
    }
    return fx;
  }

  it("failure after Job insert, before binding/reference → rollback leaves neither; purge eligibility conservative", async () => {
    const fx = injectedFixture("job");
    const revisionId = await publishReadyRevision(fx);
    expect(() => fx.jobs.submitForRevision(revisionInput(fx, revisionId, { idempotencyKey: "inj-1" })))
      .toThrow("injected");
    expect(fx.jobs.list()).toHaveLength(0);
    expect(counts(fx.store, TENANT_A, revisionId).refs).toHaveLength(0);
    expect(counts(fx.store, TENANT_A, revisionId).bindings).toBe(0);
    // conservative purge eligibility: no committed Job with a missing ref
    expect(fx.runtime.getPurgeEligibility(principal(), revisionId)).toBe(true);
    expect(isRuntimeRevisionPurgeEligible([])).toBe(true);
  });

  it("failure after binding insert, before reference → rollback leaves neither", async () => {
    const fx = injectedFixture("binding");
    const revisionId = await publishReadyRevision(fx);
    expect(() => fx.jobs.submitForRevision(revisionInput(fx, revisionId, { idempotencyKey: "inj-2" })))
      .toThrow("injected");
    expect(fx.jobs.list()).toHaveLength(0);
    expect(counts(fx.store, TENANT_A, revisionId).refs).toHaveLength(0);
    expect(counts(fx.store, TENANT_A, revisionId).bindings).toBe(0);
    expect(fx.runtime.getPurgeEligibility(principal(), revisionId)).toBe(true);
  });

  it("inverse hypothetical ordering on the OLD composition: ref first, job insert fails → leaked retained ref (why atomicity is required)", async () => {
    const fx = fixture();
    const revisionId = await publishReadyRevision(fx);
    // Simulate old composition window B: reference committed for a job whose
    // insert then fails (job never exists).
    fx.runtime.addConsumerReference(
      principal(),
      { tenant: TENANT_A, revision_id: revisionId, consumer_kind: "job", consumer_id: "job-never-inserted" },
      "retained",
    );
    expect(counts(fx.store, TENANT_A, revisionId).refs).toHaveLength(1);
    expect(fx.runtime.getPurgeEligibility(principal(), revisionId)).toBe(false);
    // conservative fenced release cannot repair blindly: the leaked ref has no
    // successor binding proving the job↔revision pair, so release stays
    // blocked (typed reconciliation blocker, zero destructive effect).
    const release = fx.store.safeReleaseJobReference({
      tenant: TENANT_A,
      revisionId,
      jobId: "job-never-inserted",
      retentionProof: "artifacts_and_diagnostics_released",
    });
    expect(release.kind).toBe("blocked");
    expect((release as { code: string }).code).toBe("missing_binding");
    expect(counts(fx.store, TENANT_A, revisionId).refs).toHaveLength(1);
  });

  it("old composition window A: job committed without reference → purge-eligible while job exists (why atomicity is required)", async () => {
    const fx = fixture();
    const revisionId = await publishReadyRevision(fx);
    const spec: JobSpec = makeSpec({ job: { tenant: TENANT_A, idempotency_key: "window-a" }, runtime: { image: REPOSITORY, digest: DIGEST_A } });
    fx.store.insertJob({
      job_id: "job-window-a",
      spec,
      state: "Queued",
      attempt: 1,
      lease_id: null,
      placement_id: null,
      cancel_requested: false,
      created_at: NOW,
      updated_at: NOW,
      queued_at: NOW,
      started_at: null,
      finished_at: null,
      result: null,
      last_error: null,
      not_before: null,
    });
    // no reference yet: revision looks purge-eligible while a live job needs it
    expect(counts(fx.store, TENANT_A, revisionId).refs).toHaveLength(0);
    expect(fx.runtime.getPurgeEligibility(principal(), revisionId)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// S5 — concurrent callers / UNIQUE race / single-active topology limits
// ---------------------------------------------------------------------------

describe("S5 — race and single-active writer topology", () => {
  it("same-handle interleaved claims serialize: created + replay, never duplicates", async () => {
    const fx = fixture();
    const revisionId = await publishReadyRevision(fx);
    const input = revisionInput(fx, revisionId, { idempotencyKey: "race-1" });
    const results = await Promise.all([
      Promise.resolve().then(() => fx.jobs.submitForRevision(input)),
      Promise.resolve().then(() => fx.jobs.submitForRevision(input)),
    ]);
    const created = results.filter((r) => r.created);
    expect(created).toHaveLength(1);
    expect(results[0]?.job.job_id).toBe(results[1]?.job.job_id);
    expect(fx.jobs.list()).toHaveLength(1);
    expect(counts(fx.store, TENANT_A, revisionId).refs).toHaveLength(1);
  });

  it("same key raced with different intent: exactly one winner, the loser is a typed conflict (no foreign attach)", async () => {
    const fx = fixture();
    const revisionId = await publishReadyRevision(fx);
    fx.jobs.submitForRevision(revisionInput(fx, revisionId, { idempotencyKey: "race-2", command: ["a"] }));
    try {
      fx.jobs.submitForRevision(revisionInput(fx, revisionId, { idempotencyKey: "race-2", command: ["b"] }));
      expect.unreachable("second intent must conflict");
    } catch (error) {
      expect((error as EcfError).details).toMatchObject({ code: "fingerprint_mismatch" });
    }
    expect(fx.jobs.list()).toHaveLength(1);
  });

  it("single-active topology: a second file-backed writer is refused at startup (documented multiprocess limit)", () => {
    const dir = mkdtempSync(join(tmpdir(), "u03-single-active-"));
    try {
      const path = join(dir, "cp.sqlite");
      const first = new SqliteStore(path);
      expect(() => new SqliteStore(path)).toThrow(SqliteSingleActiveError);
      first.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// S6 — crash / ACK ambiguity: committed authority wins; file-backed reopen
// ---------------------------------------------------------------------------

describe("S6 — crash and ACK-ambiguity reconciliation", () => {
  it("lost success response: replay by the same key returns the committed Job+ref (no double submission)", async () => {
    const fx = fixture();
    const revisionId = await publishReadyRevision(fx);
    const input = revisionInput(fx, revisionId, { idempotencyKey: "ack-1" });
    const committed = fx.jobs.submitForRevision(input); // response lost below
    const recovered = fx.jobs.submitForRevision(input);
    expect(recovered.created).toBe(false);
    expect(recovered.job.job_id).toBe(committed.job.job_id);
    expect(counts(fx.store, TENANT_A, revisionId).refs).toHaveLength(1);
  });

  it("post-commit response loss (injected throw AFTER COMMIT): state committed, retry reconciles", async () => {
    const fx = fixture();
    const revisionId = await publishReadyRevision(fx);
    const store = fx.store as unknown as Record<string, unknown>;
    const originalImmediate = (store.immediate as (fn: () => unknown) => unknown).bind(fx.store);
    let detonate = true;
    store.immediate = (fn: () => unknown) => {
      const value = originalImmediate(fn);
      if (detonate) {
        detonate = false;
        throw new Error("injected: response lost after COMMIT");
      }
      return value;
    };
    const input = revisionInput(fx, revisionId, { idempotencyKey: "postcommit-1" });
    expect(() => fx.jobs.submitForRevision(input)).toThrow("after COMMIT");
    // committed anyway
    expect(fx.jobs.list()).toHaveLength(1);
    expect(counts(fx.store, TENANT_A, revisionId).refs).toHaveLength(1);
    // retry reconciles to the committed job
    const retry = fx.jobs.submitForRevision(input);
    expect(retry.created).toBe(false);
    expect(fx.jobs.list()).toHaveLength(1);
  });

  it("file-backed durability: close + reopen preserves committed Job/binding/ref (real reopen; kill -9 NOT_PROVEN)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "u03-durability-"));
    try {
      const path = join(dir, "cp.sqlite");
      const storeA = new SqliteStore(path);
      const backend = new FakeBackend();
      const verifier = new FakeVerifier();
      const runtimeA = new RuntimeRevisionService({
        store: storeA,
        backend,
        capability: CAPABILITY,
        verifier,
        now: () => NOW,
        operationId: () => "op-dur",
        operationToken: () => "token-dur",
        revisionId: (operationId) => `revision-${operationId}`,
      });
      const jobsA = new JobService({ store: storeA, clock: () => NOW });
      const operation = await runtimeA.requestBuild(
        { principal: principal(), requestKey: "dur-req", request: request() },
      );
      await runtimeA.verifyAndCommitReady(principal(), operation.operation_id);
      const submitted = jobsA.submitForRevision(revisionInput({ store: storeA } as Fixture, "revision-op-dur", { idempotencyKey: "dur-1" }));
      expect(submitted.created).toBe(true);
      storeA.close();

      // sequential restart of the single active writer
      const storeB = new SqliteStore(path);
      const jobsB = new JobService({ store: storeB, clock: () => NOW });
      const replayed = jobsB.submitForRevision(revisionInput({ store: storeB } as Fixture, "revision-op-dur", { idempotencyKey: "dur-1" }));
      expect(replayed.created).toBe(false);
      expect(replayed.job.job_id).toBe(submitted.job.job_id);
      expect(counts(storeB, TENANT_A, "revision-op-dur").refs).toHaveLength(1);
      storeB.close();
    } finally {
      // Best-effort cleanup: Windows may briefly retain the closed file locks.
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        /* leftover os.tmpdir() research artifacts are acceptable */
      }
    }
  });
});

// ---------------------------------------------------------------------------
// S7 — uncertain stickiness + bounded fenced safe release
// ---------------------------------------------------------------------------

describe("S7 — conservative retention and fenced safe release", () => {
  it("uncertain reference is sticky against retained upsert; purge blocked while uncertain", async () => {
    const fx = fixture();
    const revisionId = await publishReadyRevision(fx);
    const submitted = fx.jobs.submitForRevision(revisionInput(fx, revisionId, { idempotencyKey: "unc-1" }));
    fx.runtime.addConsumerReference(
      principal(),
      { tenant: TENANT_A, revision_id: revisionId, consumer_kind: "job", consumer_id: submitted.job.job_id },
      "uncertain",
    );
    // sticky: retained upsert does NOT clear uncertainty
    fx.runtime.addConsumerReference(
      principal(),
      { tenant: TENANT_A, revision_id: revisionId, consumer_kind: "job", consumer_id: submitted.job.job_id },
      "retained",
    );
    const facts = fx.store.listConsumerReferences(TENANT_A, revisionId);
    expect(facts).toHaveLength(1);
    expect(facts[0]?.certainty).toBe("uncertain");
    expect(fx.runtime.getPurgeEligibility(principal(), revisionId)).toBe(false);
    // fenced release refuses uncertain even when everything else qualifies
    fx.jobs.transition(submitted.job.job_id, "Placing");
    fx.jobs.transition(submitted.job.job_id, "Cancelled");
    const release = fx.jobs.releaseRevisionReference({
      tenant: TENANT_A,
      revisionId,
      jobId: submitted.job.job_id,
      retentionProof: "artifacts_and_diagnostics_released",
    });
    expect(release.kind).toBe("blocked");
    expect((release as { code: string }).code).toBe("uncertain");
  });

  it("safe release refuses active job, missing retention proof, lease binding, foreign identity; releases only when proven", async () => {
    const fx = fixture();
    const revisionId = await publishReadyRevision(fx);
    const submitted = fx.jobs.submitForRevision(revisionInput(fx, revisionId, { idempotencyKey: "rel-1" }));
    const jobId = submitted.job.job_id;

    // active job → never release
    const activeBlock = fx.jobs.releaseRevisionReference({ tenant: TENANT_A, revisionId, jobId, retentionProof: "artifacts_and_diagnostics_released" });
    expect(activeBlock).toMatchObject({ kind: "blocked", code: "job_not_terminal" });

    // walk the real lifecycle to a terminal state
    fx.jobs.transition(jobId, "Placing");
    fx.jobs.transition(jobId, "Cancelled");
    expect(fx.jobs.get(jobId).state).toBe("Cancelled");

    // terminal alone is not enough: retention dependency unproven
    const retentionBlock = fx.jobs.releaseRevisionReference({ tenant: TENANT_A, revisionId, jobId, retentionProof: null });
    expect(retentionBlock).toMatchObject({ kind: "blocked", code: "retention_unproven" });

    // lease still bound → blocked
    fx.jobs.patch(jobId, { lease_id: "lease-stale" });
    const leaseBlock = fx.jobs.releaseRevisionReference({ tenant: TENANT_A, revisionId, jobId, retentionProof: "artifacts_and_diagnostics_released" });
    expect(leaseBlock).toMatchObject({ kind: "blocked", code: "lease_bound" });
    fx.jobs.patch(jobId, { lease_id: null });

    // foreign identity / wrong revision → blocked, no effect
    const foreignBlock = fx.jobs.releaseRevisionReference({ tenant: TENANT_B, revisionId, jobId, retentionProof: "artifacts_and_diagnostics_released" });
    expect(foreignBlock).toMatchObject({ kind: "blocked" });
    const wrongRevBlock = fx.jobs.releaseRevisionReference({ tenant: TENANT_A, revisionId: "revision-other", jobId, retentionProof: "artifacts_and_diagnostics_released" });
    expect(wrongRevBlock).toMatchObject({ kind: "blocked", code: "revision_mismatch" });

    // proven release: terminal + free lease + retention proof + certain ref
    const released = fx.jobs.releaseRevisionReference({ tenant: TENANT_A, revisionId, jobId, retentionProof: "artifacts_and_diagnostics_released" });
    expect(released).toEqual({ kind: "released" });
    expect(counts(fx.store, TENANT_A, revisionId).refs).toHaveLength(0);
    // binding row persists as durable authority history
    expect(counts(fx.store, TENANT_A, revisionId).bindings).toBe(1);
    // idempotent repeat
    const repeat = fx.jobs.releaseRevisionReference({ tenant: TENANT_A, revisionId, jobId, retentionProof: "artifacts_and_diagnostics_released" });
    expect(repeat).toEqual({ kind: "already_absent" });
    // purge becomes eligible with zero references
    expect(fx.runtime.getPurgeEligibility(principal(), revisionId)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// S8 — frozen legacy behavior unchanged
// ---------------------------------------------------------------------------

describe("S8 — legacy JobService surface regression (frozen callers)", () => {
  it("legacy submit + AC8 replay behave identically; raw JobSpec digest admission is NOT silently changed", () => {
    const fx = fixture();
    const legacySpec = makeSpec({
      job: { tenant: TENANT_A, idempotency_key: "legacy-frozen" },
      runtime: { image: "registry.example.test/attacker/custom", digest: DIGEST_EVIL },
    });
    const first = fx.jobs.submit(legacySpec);
    expect(first.created).toBe(true);
    expect(first.job.state).toBe("Queued");
    const replay = fx.jobs.submit(legacySpec);
    expect(replay.created).toBe(false);
    expect(replay.job.job_id).toBe(first.job.job_id);
    expect(fx.jobs.list()).toHaveLength(1);
    // legacy raw-JobSpec admission still accepts caller-supplied digests
    // (unchanged frozen surface; the successor owner path is the fix, not a
    // silent rewrite — H4-X1 remains scoped to legacy callers by design here).
    const second = fx.jobs.submit(makeSpec({
      job: { tenant: TENANT_A, idempotency_key: "legacy-frozen-2" },
      runtime: { image: "registry.example.test/attacker/custom", digest: DIGEST_EVIL },
    }));
    expect(second.created).toBe(true);
    expect(second.job.spec.runtime.digest).toBe(DIGEST_EVIL);
  });

  it("legacy replay semantics with a successor job present: legacy key still resolves independently", async () => {
    const fx = fixture();
    const revisionId = await publishReadyRevision(fx);
    fx.jobs.submitForRevision(revisionInput(fx, revisionId, { idempotencyKey: "coexist-1" }));
    const legacy = fx.jobs.submit(makeSpec({ job: { tenant: TENANT_A, idempotency_key: "coexist-legacy" } }));
    expect(legacy.created).toBe(true);
    expect(fx.jobs.list()).toHaveLength(2);
  });
});
