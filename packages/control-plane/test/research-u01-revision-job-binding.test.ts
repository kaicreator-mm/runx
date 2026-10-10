/**
 * U01 research fixture — Issue #246 (research/v0.5.1-revision-job-binding).
 *
 * Executable falsification of the RuntimeRevision→Job admission and
 * reference-safety boundary on REAL components only:
 *   - RuntimeRevisionService (real: admission, verifier handshake, READY commit)
 *   - SqliteStore on node:sqlite (real: jobs, runtime_revisions,
 *     runtime_consumer_references, CHECK constraints, IMMEDIATE transactions)
 *   - JobService.submit (real: idempotent replay control flow)
 * Permitted deterministic fakes: build backend transport, registry verifier,
 * clock, id/token generators. The revision records, store semantics and job
 * admission under test are never faked.
 *
 * Isolated research evidence for L2 #244; NOT a product test, NOT merged.
 */
import { describe, expect, it } from "vitest";
import {
  EcfError,
  ManifestDigestSchema,
  ManifestMediaTypeSchema,
  buildInputFingerprint,
  projectRuntimeRevision,
} from "@ecf/contracts";
import type { BuildBackendCapability, BuildRequest, JobSpec } from "@ecf/contracts";
import { JobService } from "../src/jobs.ts";
import {
  RuntimeRevisionService,
  RuntimeRevisionServiceError,
} from "../src/runtime-revisions.ts";
import type {
  RuntimeManifestVerificationInput,
  RuntimeManifestVerificationResult,
  RuntimeManifestVerifier,
} from "../src/runtime-revisions.ts";
import { SqliteStore } from "../src/store/sqlite.ts";
import type { Store } from "../src/store/sqlite.ts";
import { makeSpec } from "./fakes.ts";

const DIGEST_A = ManifestDigestSchema.parse(`sha256:${"a".repeat(64)}`);
const DIGEST_B = ManifestDigestSchema.parse(`sha256:${"b".repeat(64)}`);
const DIGEST_EVIL = ManifestDigestSchema.parse(`sha256:${"e".repeat(64)}`);
const MEDIA = ManifestMediaTypeSchema.parse("application/vnd.oci.image.manifest.v1+json");
const REPOSITORY = "registry.example.test/runx/runtime";
const PLATFORM = "linux/amd64";
const TENANT_A = "tenant-a";
const TENANT_B = "tenant-b";
const NOW = "2026-10-10T00:00:00Z";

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

function request(): BuildRequest {
  return {
    request_id: "request-u01",
    source: {
      source_id: "source-u01",
      tenant: TENANT_A,
      context_ref: "contexts/source-u01.tar",
      context_hash: "context-hash-u01",
      dockerfile_path: "Dockerfile",
      uploaded_by: "user-a",
      source_revision: "git-u01",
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
      provenance_ref: "provenance/u01.json",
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
  const base = idSeq * 100;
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
    { principal: principal(), requestKey: `u01-req-${fx.nextId()}`, request: request() },
  );
  expect(operation.state).toBe("VERIFYING");
  const outcome = await fx.runtime.verifyAndCommitReady(principal(), operation.operation_id);
  expect(outcome.kind).toBe("ready");
  return (outcome as { kind: "ready"; revision: { revision_id: string } }).revision.revision_id;
}

function jobRef(fx: Fixture, revisionId: string, jobId: string) {
  return { tenant: TENANT_A, revision_id: revisionId, consumer_kind: "job" as const, consumer_id: jobId };
}

function specFromProjection(
  projection: { image: string; digest: string } | undefined,
  key: string,
  tenant = TENANT_A,
): JobSpec {
  if (!projection) throw new Error("refusing to submit without an authorized revision projection");
  return makeSpec({
    job: { tenant, idempotency_key: key },
    runtime: projection,
    execution: { command: ["pnpm", "test"], timeout_seconds: 900, side_effects: "none" },
  });
}

// ---------------------------------------------------------------------------
// H1 — authorized binding produces the exact immutable projection, nothing else
// ---------------------------------------------------------------------------

describe("U01 H1 — READY+verified+owned revision binds exact repository+digest", () => {
  it("projects {image: repository, digest: manifest_digest} and admits one Job with that runtime, reference retained", async () => {
    const fx = fixture();
    const revisionId = await publishReadyRevision(fx);

    const projection = fx.runtime.projectForJob(principal(), revisionId);
    expect(projection).toEqual({ image: REPOSITORY, digest: DIGEST_A });

    const submitted = fx.jobs.submit(specFromProjection(projection, "u01-h1"));
    expect(submitted.created).toBe(true);

    const persisted = fx.jobs.get(submitted.job.job_id);
    expect(persisted.spec.runtime).toEqual({ image: REPOSITORY, digest: DIGEST_A });

    fx.runtime.addConsumerReference(principal(), jobRef(fx, revisionId, persisted.job_id), "retained");
    const refs = fx.store.listConsumerReferences(TENANT_A, revisionId);
    expect(refs).toHaveLength(1);
    expect(refs[0]?.reference).toMatchObject({ consumer_id: persisted.job_id });
    expect(refs[0]?.certainty).toBe("retained");
    expect(fx.jobs.list({ tenant: TENANT_A })).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// H2 — non-READY / foreign / wrong-kind facts never reach Job submission
// ---------------------------------------------------------------------------

describe("U01 H2 — non-READY, unverified, foreign and wrong-kind facts are rejected before jobs/references", () => {
  it("failed build: no revision record exists, projection undefined, zero jobs", async () => {
    const fx = fixture();
    fx.backend.mode = "failed";
    const operation = await fx.runtime.requestBuild(
      { principal: principal(), requestKey: "u01-h2-failed", request: request() },
    );
    expect(operation.state).toBe("FAILED");
    expect(fx.runtime.projectForJob(principal(), `revision-${operation.operation_id}`)).toBeUndefined();
    expect(fx.store.listRevisions(TENANT_A)).toHaveLength(0);
    expect(fx.jobs.list()).toHaveLength(0);
  });

  it("ambiguous backend publication: no revision record, projection undefined, zero jobs", async () => {
    const fx = fixture();
    fx.backend.mode = "ambiguous";
    const operation = await fx.runtime.requestBuild(
      { principal: principal(), requestKey: "u01-h2-amb", request: request() },
    );
    expect(operation.state).toBe("PUBLICATION_AMBIGUOUS");
    expect(fx.runtime.projectForJob(principal(), `revision-${operation.operation_id}`)).toBeUndefined();
    expect(fx.store.listRevisions(TENANT_A)).toHaveLength(0);
    expect(fx.jobs.list()).toHaveLength(0);
  });

  it("verifier unavailable at VERIFYING: operation lands PUBLICATION_AMBIGUOUS, no revision, no job", async () => {
    const fx = fixture();
    fx.verifier.outcome = "unavailable";
    const operation = await fx.runtime.requestBuild(
      { principal: principal(), requestKey: "u01-h2-unver", request: request() },
    );
    const outcome = await fx.runtime.verifyAndCommitReady(principal(), operation.operation_id);
    expect(outcome.kind).toBe("not-ready");
    expect((outcome as { kind: string; operation: { state: string } }).operation.state).toBe(
      "PUBLICATION_AMBIGUOUS",
    );
    expect(fx.store.listRevisions(TENANT_A)).toHaveLength(0);
    expect(fx.jobs.list()).toHaveLength(0);
  });

  it("foreign tenant: projection undefined (no existence disclosure), reference add throws not_visible, zero jobs", async () => {
    const fx = fixture();
    const revisionId = await publishReadyRevision(fx);

    expect(fx.runtime.projectForJob(principal(TENANT_B), revisionId)).toBeUndefined();
    expect(() =>
      fx.runtime.addConsumerReference(
        principal(TENANT_B),
        { tenant: TENANT_B, revision_id: revisionId, consumer_kind: "job", consumer_id: "job-foreign" },
        "retained",
      ),
    ).toThrow(RuntimeRevisionServiceError);
    expect(fx.jobs.list()).toHaveLength(0);
  });

  it("wrong manifest kind (config media type) cannot register a prebuilt revision", async () => {
    const fx = fixture();
    await expect(
      fx.runtime.registerPrebuilt({
        principal: principal(),
        repository: REPOSITORY,
        manifestDigest: DIGEST_A,
        manifestMediaType: "application/vnd.oci.image.config.v1+json",
        platform: PLATFORM,
        prebuiltIndex: "index-config-kind",
      }),
    ).rejects.toThrow();
    expect(fx.store.listRevisions(TENANT_A)).toHaveLength(0);
  });

  it("store write-side CHECK rejects an unverified/complete=false record; prebuilt insert requires verified READY", async () => {
    const fx = fixture();
    const record = {
      contract_version: "0.4.0-rt001-r1" as const,
      revision_id: "revision-unverified",
      tenant: TENANT_A,
      visibility: "tenant" as const,
      source_kind: "prebuilt" as const,
      source_id: null,
      build_id: null,
      prebuilt_index: "index-unverified",
      platform: PLATFORM,
      repository: REPOSITORY,
      manifest_digest: DIGEST_A,
      manifest_media_type: MEDIA,
      config_image_id: null,
      requirements: { kernel_min: null, libc: null },
      provenance_ref: null,
      evidence_ref: null,
      created_at: NOW,
      state: "READY" as const,
      publication: { complete: false, platform_verified: false, verified_at: null },
      build_token: null,
      input_fingerprint: null,
      error: null,
    };
    expect(() => fx.store.insertPrebuiltReady(record)).toThrow();
    expect(fx.store.listRevisions(TENANT_A)).toHaveLength(0);
  });

  it("COUNTEREXAMPLE — the READY-only CHECK guards the state column, not record_json: replaceRevision lands a non-READY record and the projection accepts it", async () => {
    const fx = fixture();
    const revisionId = await publishReadyRevision(fx);
    const revision = fx.store.getRevision(revisionId);
    expect(revision?.state).toBe("READY");

    // The Store interface exposes replaceRevision; sameReadyIdentity only
    // compares repository/digest/platform, so a state flip parses fine. The
    // UPDATE touches record_json only — the CHECK(state='READY') column is
    // never written — so the non-READY record persists.
    const landed = fx.store.replaceRevision({
      ...(revision as NonNullable<typeof revision>),
      state: "BUILDING",
    });
    expect(landed.state).toBe("BUILDING");

    // The authoritative read path (record_json) returns the non-READY record,
    // and the consumer projection emits it without any READY/publication guard.
    expect(fx.store.getRevision(revisionId)?.state).toBe("BUILDING");
    expect(fx.runtime.projectForJob(principal(), revisionId)).toEqual({
      image: REPOSITORY,
      digest: DIGEST_A,
    });
  });

  it("contract-layer gap (documented): pure projection does not check READY/publication on a constructed record", async () => {
    // A synthetic non-READY record that never passed the write-side CHECK.
    // Demonstrates the guard lives in the store write path, not the projection:
    // any future code path that lands such a row would project it unchanged.
    const synthetic = {
      tenant: TENANT_A,
      visibility: "tenant" as const,
      repository: REPOSITORY,
      manifest_digest: DIGEST_A,
      state: "BUILDING" as const,
      publication: { complete: false, platform_verified: false },
    };
    expect(projectRuntimeRevision(synthetic, TENANT_A)).toEqual({ image: REPOSITORY, digest: DIGEST_A });
  });
});

// ---------------------------------------------------------------------------
// H3 — replay, changed-spec replay, ambiguous ACK, reference retention
// ---------------------------------------------------------------------------

describe("U01 H3 — idempotent replay, changed-spec replay and conservative reference retention", () => {
  it("same key + same spec replays to the same job with created=false and no duplicate", async () => {
    const fx = fixture();
    const revisionId = await publishReadyRevision(fx);
    const projection = fx.runtime.projectForJob(principal(), revisionId);
    const spec = specFromProjection(projection, "u01-h3-replay");

    const first = fx.jobs.submit(spec);
    const replay = fx.jobs.submit(spec);
    expect(replay.created).toBe(false);
    expect(replay.job.job_id).toBe(first.job.job_id);
    expect(fx.jobs.list()).toHaveLength(1);
  });

  it("ambiguous client ACK: replay after a lost successful response returns the same job, no duplicate dispatch", async () => {
    const fx = fixture();
    const revisionId = await publishReadyRevision(fx);
    const projection = fx.runtime.projectForJob(principal(), revisionId);
    const spec = specFromProjection(projection, "u01-h3-ack");

    const lost = fx.jobs.submit(spec); // server committed; caller "never saw" the ACK
    const retried = fx.jobs.submit(spec);
    expect(lost.created).toBe(true);
    expect(retried.created).toBe(false);
    expect(retried.job.job_id).toBe(lost.job.job_id);
    expect(fx.jobs.list()).toHaveLength(1);
  });

  it("COUNTEREXAMPLE — same key with changed desired revision returns the old job and the reference layer cannot detect the mismatch", async () => {
    const fx = fixture();
    const revisionA = await publishReadyRevision(fx); // dockerfile path, DIGEST_A
    await fx.runtime.registerPrebuilt({
      principal: principal(),
      repository: REPOSITORY,
      manifestDigest: DIGEST_B,
      manifestMediaType: MEDIA,
      platform: PLATFORM,
      prebuiltIndex: "index-b",
    });
    const revisionB = fx.store
      .listRevisions(TENANT_A)
      .find((revision) => revision.manifest_digest === DIGEST_B)?.revision_id;
    expect(revisionB).toBeDefined();

    const projectionA = fx.runtime.projectForJob(principal(), revisionA);
    const projectionB = fx.runtime.projectForJob(principal(), revisionB as string);
    expect(projectionA?.digest).toBe(DIGEST_A);
    expect(projectionB?.digest).toBe(DIGEST_B);

    const specA = specFromProjection(projectionA, "u01-h3-changed");
    const first = fx.jobs.submit(specA);
    expect(first.created).toBe(true);
    fx.runtime.addConsumerReference(principal(), jobRef(fx, revisionA, first.job.job_id), "retained");

    // Same idempotency key, caller now intends revision B (different digest).
    const specB = specFromProjection(projectionB as { image: string; digest: string }, "u01-h3-changed");
    const replayed = fx.jobs.submit(specB);
    expect(replayed.created).toBe(false);
    expect(replayed.job.job_id).toBe(first.job.job_id);
    // The persisted job still runs digest A; nothing rejected or recorded the
    // changed desired revision.
    const persisted = fx.jobs.get(first.job.job_id);
    expect(persisted.spec.runtime.digest).toBe(DIGEST_A);

    // A caller trusting the replay's intent adds the B reference "for" this
    // job; the reference layer accepts it — the job is now referenced by BOTH
    // revisions while its runtime is only A. Persisted mismatch, no error.
    fx.runtime.addConsumerReference(principal(), jobRef(fx, revisionB as string, persisted.job_id), "retained");
    expect(fx.store.listConsumerReferences(TENANT_A, revisionA)).toHaveLength(1);
    expect(fx.store.listConsumerReferences(TENANT_A, revisionB as string)).toHaveLength(1);
    expect(persisted.spec.runtime.digest).not.toBe(projectionB?.digest);
  });

  it("window A (job committed, reference not yet): purge is NOT protected until the reference lands; uncertain restores conservatism", async () => {
    const fx = fixture();
    const revisionId = await publishReadyRevision(fx);
    const projection = fx.runtime.projectForJob(principal(), revisionId);
    const submitted = fx.jobs.submit(specFromProjection(projection, "u01-h3-winA"));
    expect(submitted.created).toBe(true);

    // Crash window: job exists, no consumer reference yet.
    expect(fx.runtime.getPurgeEligibility(principal(), revisionId)).toBe(true);

    // Conservative recovery: persist uncertainty before reconciling.
    fx.runtime.addConsumerReference(principal(), jobRef(fx, revisionId, submitted.job.job_id), "uncertain");
    expect(fx.runtime.getPurgeEligibility(principal(), revisionId)).toBe(false);

    // Uncertainty is sticky under replay — a later "retained" cannot weaken it.
    fx.runtime.addConsumerReference(principal(), jobRef(fx, revisionId, submitted.job.job_id), "retained");
    const facts = fx.store.listConsumerReferences(TENANT_A, revisionId);
    expect(facts).toHaveLength(1);
    expect(facts[0]?.certainty).toBe("uncertain");
    expect(fx.runtime.getPurgeEligibility(principal(), revisionId)).toBe(false);
  });

  it("window B (reference committed, job insert fails): retained reference leaks and blocks purge until repaired", async () => {
    const fx = fixture();
    const revisionId = await publishReadyRevision(fx);
    const projection = fx.runtime.projectForJob(principal(), revisionId);
    const spec = specFromProjection(projection, "u01-h3-winB");

    // Inject one insertJob failure AFTER the reference was persisted.
    let failNextInsert = false;
    const flaky = new Proxy(fx.store, {
      get(target, prop, recv) {
        if (prop === "insertJob" && failNextInsert) {
          failNextInsert = false;
          return () => {
            throw new Error("injected: insertJob failure (post-reference crash window)");
          };
        }
        return Reflect.get(target, prop, recv);
      },
    }) as unknown as SqliteStore;
    const flakyJobs = new JobService({ store: flaky as unknown as Store, clock: () => NOW });

    // Composition order variant: reference first, then submit.
    fx.runtime.addConsumerReference(principal(), jobRef(fx, revisionId, "job-doomed"), "retained");
    expect(() => {
      failNextInsert = true;
      try {
        flakyJobs.submit(spec);
      } finally {
        failNextInsert = false;
      }
    }).toThrow(EcfError);
    expect(fx.jobs.list()).toHaveLength(0);

    // Leak: a retained reference points at a job that does not exist; purge
    // stays blocked (conservative, but with no automatic repair).
    expect(fx.runtime.getPurgeEligibility(principal(), revisionId)).toBe(false);

    // Explicit repair path exists (manual reconciliation): removing the leaked
    // reference restores eligibility.
    expect(
      fx.runtime.removeConsumerReference(principal(), jobRef(fx, revisionId, "job-doomed")),
    ).toBe(true);
    expect(fx.runtime.getPurgeEligibility(principal(), revisionId)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// H4 — forged / stale revision identity and user-supplied digests
// ---------------------------------------------------------------------------

describe("U01 H4 — no forged or stale revision id and no user-supplied digest can authorize a Job", () => {
  it("unknown revision id: projection undefined → no spec is constructed, zero jobs", async () => {
    const fx = fixture();
    expect(fx.runtime.projectForJob(principal(), "runtime-revision-does-not-exist")).toBeUndefined();
    expect(fx.jobs.list()).toHaveLength(0);
  });

  it("COUNTEREXAMPLE — legacy raw JobSpec path admits an arbitrary user-supplied digest with no revision read", async () => {
    const fx = fixture();
    // No revision exists at all; the caller supplies image+digest directly.
    const forged = makeSpec({
      job: { tenant: TENANT_A, idempotency_key: "u01-h4-forged" },
      runtime: { image: "registry.example.test/attacker/img", digest: DIGEST_EVIL },
      execution: { command: ["sh", "-c", "echo pwned"], timeout_seconds: 60, side_effects: "none" },
    });
    const submitted = fx.jobs.submit(forged);
    expect(submitted.created).toBe(true);
    const persisted = fx.jobs.get(submitted.job.job_id);
    expect(persisted.spec.runtime).toEqual({
      image: "registry.example.test/attacker/img",
      digest: DIGEST_EVIL,
    });
    // The job references no revision, and none can be attached.
    expect(() =>
      fx.runtime.addConsumerReference(
        principal(),
        { tenant: TENANT_A, revision_id: "runtime-revision-does-not-exist", consumer_kind: "job", consumer_id: persisted.job_id },
        "retained",
      ),
    ).toThrow(RuntimeRevisionServiceError);
    expect(fx.store.listRevisions(TENANT_A)).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// H5 — cross-tenant isolation and principal trust
// ---------------------------------------------------------------------------

describe("U01 H5 — no cross-tenant mutation or disclosure via the revision boundary", () => {
  it("tenant B cannot see, list, project or reference tenant A's revision; admin can", async () => {
    const fx = fixture();
    const revisionId = await publishReadyRevision(fx);

    expect(fx.runtime.getRevision(principal(TENANT_B), revisionId)).toBeUndefined();
    expect(fx.runtime.listRevisions(principal(TENANT_B))).toHaveLength(0);
    expect(fx.runtime.projectForJob(principal(TENANT_B), revisionId)).toBeUndefined();
    expect(() =>
      fx.runtime.addConsumerReference(
        principal(TENANT_B),
        { tenant: TENANT_B, revision_id: revisionId, consumer_kind: "job", consumer_id: "job-b" },
        "retained",
      ),
    ).toThrow(RuntimeRevisionServiceError);

    expect(fx.runtime.getRevision(principal(TENANT_A, true), revisionId)).toBeDefined();
    expect(fx.runtime.listRevisions(principal(TENANT_B, true))).toHaveLength(1);
  });

  it("COUNTEREXAMPLE — JobService has no tenant↔runtime binding: tenant B submits a job naming tenant A's image freely", async () => {
    const fx = fixture();
    const revisionId = await publishReadyRevision(fx);
    const projection = fx.runtime.projectForJob(principal(), revisionId);
    expect(projection).toBeDefined();

    // Tenant B names tenant A's exact published repository+digest directly in
    // a raw JobSpec. Nothing in the job admission path reads the revision
    // registry or checks that the tenant may consume this runtime.
    const cross = specFromProjection(projection, "u01-h5-cross", TENANT_B);
    const submitted = fx.jobs.submit(cross);
    expect(submitted.created).toBe(true);
    expect(fx.jobs.get(submitted.job.job_id).spec.job.tenant).toBe(TENANT_B);
    expect(fx.store.listConsumerReferences(TENANT_A, revisionId)).toHaveLength(0);
  });
});
