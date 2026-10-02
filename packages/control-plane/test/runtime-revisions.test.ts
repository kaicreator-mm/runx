import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it } from "vitest";
import {
  BuildRequestSchema,
  ManifestDigestSchema,
  ManifestMediaTypeSchema,
  RuntimeRevisionSchema,
  buildInputFingerprint,
} from "@ecf/contracts";
import type {
  BuildBackendCapability,
  BuildRequest,
  JobSpec,
  RuntimeRevision,
} from "@ecf/contracts";
import {
  RuntimeRevisionService,
  RuntimeRevisionServiceError,
} from "../src/runtime-revisions.ts";
import type {
  RuntimeManifestVerificationInput,
  RuntimeManifestVerificationResult,
  RuntimeManifestVerifier,
} from "../src/runtime-revisions.ts";
import { RuntimeRevisionStoreError } from "../src/store/sqlite.ts";
import { SCHEMA_SQL } from "../src/store/schema.ts";
import { SqliteStore } from "../src/store/sqlite.ts";
import { makeHarness, makeNode, makeNodeImage, makeSpec } from "./fakes.ts";

const DIGEST_A = ManifestDigestSchema.parse(`sha256:${"a".repeat(64)}`);
const DIGEST_B = ManifestDigestSchema.parse(`sha256:${"b".repeat(64)}`);
const MEDIA = ManifestMediaTypeSchema.parse("application/vnd.oci.image.manifest.v1+json");
const REPOSITORY = "registry.example.test/runx/runtime";
const PLATFORM = "linux/amd64";
const TENANT = "tenant-a";
const NOW = "2026-10-02T20:00:00Z";

const CAPABILITY: BuildBackendCapability = {
  backend_id: "buildkit-test",
  backend_version: "0.26.0",
  frontend: "dockerfile.v1",
  secret_references: true,
  supported_platforms: [PLATFORM],
};

function principal(tenant = TENANT, isAdmin = false) {
  return { tenant, isAdmin };
}

function request(overrides: {
  requestId?: string;
  sourceId?: string;
  contextHash?: string;
  tenant?: string;
  platform?: string;
} = {}): BuildRequest {
  const tenant = overrides.tenant ?? TENANT;
  return BuildRequestSchema.parse({
    request_id: overrides.requestId ?? "request-1",
    source: {
      source_id: overrides.sourceId ?? "source-1",
      tenant,
      context_ref: `contexts/${overrides.sourceId ?? "source-1"}.tar`,
      context_hash: overrides.contextHash ?? "context-hash-a",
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
      provenance_ref: "provenance/build-1.json",
      log_ref: "logs/success.txt",
    };
  }
}

class FakeVerifier implements RuntimeManifestVerifier {
  calls: RuntimeManifestVerificationInput[] = [];
  outcome: "verified" | "unavailable" | "mismatch-platform" = "verified";

  async verify(input: RuntimeManifestVerificationInput): Promise<RuntimeManifestVerificationResult> {
    this.calls.push(input);
    if (this.outcome === "unavailable") {
      return { verified: false, error: "registry unavailable", evidence_ref: "verify/unavailable.txt" };
    }
    if (this.outcome === "mismatch-platform") {
      return {
        verified: true,
        repository: input.repository,
        manifest_digest: input.manifest_digest,
        manifest_media_type: input.manifest_media_type,
        platform: "linux/arm64",
        evidence_ref: "verify/mismatch.txt",
      };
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
  sqlite: SqliteStore;
  runtimeStore: SqliteStore;
  service: RuntimeRevisionService;
  backend: FakeBackend;
  verifier: FakeVerifier;
}

let nextId = 1;
function fixture(path = ":memory:"): Fixture {
  const sqlite = new SqliteStore(path);
  const runtimeStore = sqlite;
  const backend = new FakeBackend();
  const verifier = new FakeVerifier();
  const service = new RuntimeRevisionService({
    store: runtimeStore,
    backend,
    capability: CAPABILITY,
    verifier,
    now: () => NOW,
    operationId: () => `op-${nextId++}`,
    operationToken: () => `token-${nextId++}`,
    revisionId: (operationId) => (operationId ? `revision-${operationId}` : `revision-${nextId++}`),
  });
  return { sqlite, runtimeStore, service, backend, verifier };
}

const tempRoots: string[] = [];
async function tempDb(name: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "runx-rt003-"));
  tempRoots.push(root);
  return join(root, `${name}.sqlite`);
}

afterEach(async () => {
  while (tempRoots.length > 0) {
    const root = tempRoots.pop();
    if (root) await rm(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// RT003-F4: real v0.3 database migration (frozen DDL fixture + raw-SQL build)
// ---------------------------------------------------------------------------

// RT003-F4a derivation — nothing is recomputed from current code. The fixture
// test/fixtures/rt003/v03-schema.sql is the exact SCHEMA_SQL template-literal
// body extracted from commit
// 52428a2fdfac78abd11ed4f70525b49b9f71a49e:packages/control-plane/src/store/schema.ts
// (extraction: take the bytes between the SCHEMA_SQL backtick pair; the SQL
// contains no backticks). The constant below is sha256 over the fixture file
// bytes, re-derived independently with `git show 52428a2… | <backtick slice>`
// during dispatch v0.4-RT003-B3; command + output are recorded under
// verify/v0.4-rt003/<run-id>/.
const V03_SCHEMA_FIXTURE_SHA256 = "8e30bfa9c28d2769294299bd6ea9921206835316f767ca33e678526b674029f5";
const V03_SCHEMA_FIXTURE = join(import.meta.dirname, "fixtures", "rt003", "v03-schema.sql");

const LEGACY_RUNTIME_DIGEST = ManifestDigestSchema.parse(`sha256:${"c".repeat(64)}`);

// The four RT003 tables/indexes SCHEMA_SQL adds on top of the v0.3 schema.
const RT003_TABLES = [
  "runtime_build_sources",
  "runtime_build_operations",
  "runtime_revisions",
  "runtime_consumer_references",
] as const;
const RT003_INDEXES = [
  "idx_runtime_build_operation_request",
  "idx_runtime_build_operation_state",
  "idx_runtime_revision_tenant_created",
  "idx_runtime_consumer_revision",
] as const;

async function readV03SchemaFixture(): Promise<string> {
  return readFile(V03_SCHEMA_FIXTURE, "utf8");
}

/**
 * Build a real v0.3 file-backed database with `node:sqlite` `DatabaseSync`
 * only (never the candidate `SqliteStore`): execute the frozen v0.3 fixture
 * DDL, then insert representative v0.3 rows with raw SQL using the v0.3
 * column shapes — a Job whose serialized spec carries the legacy `runtime`
 * ref (image + digest, no revision id) and the durable NodeImage registry
 * (one revision + active state).
 */
async function buildV03Database(path: string): Promise<{ jobId: string; spec: JobSpec }> {
  const db = new DatabaseSync(path);
  const jobId = "job-v03-legacy-1";
  const spec = makeSpec({
    job: { idempotency_key: "v03-legacy-job", tenant: "tenant-legacy" },
    runtime: { image: "registry.internal/example/node", digest: LEGACY_RUNTIME_DIGEST },
  });
  try {
    db.exec(await readV03SchemaFixture());
    db.prepare(
      `INSERT INTO jobs (id, tenant, idempotency_key, state, attempt, lease_id, placement_id,
         cancel_requested, spec_json, result_json, created_at, updated_at, queued_at, started_at,
         finished_at, last_error, not_before)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).run(
      jobId,
      "tenant-legacy",
      "v03-legacy-job",
      "Completed",
      1,
      null,
      null,
      0,
      JSON.stringify(spec),
      null,
      "2026-09-15T00:00:00Z",
      "2026-09-15T00:01:00Z",
      "2026-09-15T00:00:00Z",
      "2026-09-15T00:00:30Z",
      "2026-09-15T00:01:00Z",
      null,
      null,
    );
    const revision = makeNodeImage({ revision_id: "ni-v03-legacy", created_at: "2026-09-15T00:00:00Z" });
    db.prepare(`INSERT INTO node_image_revisions (revision_id, payload_json, created_at) VALUES (?,?,?)`).run(
      revision.revision_id,
      JSON.stringify(revision),
      revision.created_at,
    );
    db.prepare(
      `INSERT INTO node_image_registry_state (singleton, active_revision_id, initialized_at, updated_at)
       VALUES (1,?,?,?)`,
    ).run(revision.revision_id, "2026-09-15T00:00:00Z", "2026-09-15T00:00:00Z");
  } finally {
    db.close();
  }
  return { jobId, spec };
}

/** Full logical dump of a database file: every schema object + every table's rows. */
function dumpDatabase(path: string) {
  const db = new DatabaseSync(path);
  try {
    const tables = db
      .prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name`)
      .all()
      .map((row) => (row as { name: string }).name);
    return {
      objects: db.prepare(`SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name`).all(),
      rows: tables.map((table) => ({
        table,
        rows: db.prepare(`SELECT * FROM "${table}" ORDER BY rowid`).all(),
      })),
    };
  } finally {
    db.close();
  }
}

describe("RT003 runtime revision binding", () => {
  it("RT003-P1 / K1: build -> VERIFYING -> independently verified atomic READY", async () => {
    const f = fixture();
    try {
      const op = await f.service.requestBuild({ principal: principal(), requestKey: "build-key", request: request() });
      expect(op.state).toBe("VERIFYING");
      expect(f.backend.calls).toBe(1);
      expect(f.runtimeStore.listRevisions()).toEqual([]);

      const result = await f.service.verifyAndCommitReady(principal(), op.operation_id);
      expect(result.kind).toBe("ready");
      if (result.kind !== "ready") throw new Error("expected READY");
      expect(result.revision.repository).toBe(REPOSITORY);
      expect(result.revision.manifest_digest).toBe(DIGEST_A);
      expect(result.revision.publication).toMatchObject({ complete: true, platform_verified: true });
      expect(f.runtimeStore.getBuildOperation(op.operation_id)?.state).toBe("READY");
      expect(f.runtimeStore.listRevisions()).toHaveLength(1);
      expect(f.verifier.calls).toHaveLength(1);
    } finally {
      f.sqlite.close();
    }
  });

  it("RT003-K1 adversarial: fabricated verified candidate cannot bypass independent verifier", async () => {
    const f = fixture();
    try {
      const op = await f.service.requestBuild({ principal: principal(), requestKey: "build-key", request: request() });
      const verified = await f.service.verifyForReady(principal(), op.operation_id);
      expect(verified.kind).toBe("verified");
      if (verified.kind !== "verified") throw new Error("expected verified candidate");
      const forged = { ...verified.candidate };
      expect(() => f.service.commitVerifiedReady(forged)).toThrowError(RuntimeRevisionServiceError);
      expect(f.runtimeStore.getBuildOperation(op.operation_id)?.state).toBe("VERIFYING");
      expect(f.runtimeStore.listRevisions()).toHaveLength(0);
      expect(f.service.commitVerifiedReady(verified.candidate).state).toBe("READY");
    } finally {
      f.sqlite.close();
    }
  });

  it("RT003-P2: prebuilt registration requires immutable digest/index/platform and independent verification", async () => {
    const f = fixture();
    try {
      const revision = await f.service.registerPrebuilt({
        principal: principal(),
        revisionId: "prebuilt-1",
        repository: REPOSITORY,
        manifestDigest: DIGEST_A,
        manifestMediaType: MEDIA,
        platform: PLATFORM,
        prebuiltIndex: "index-linux-amd64",
      });
      expect(revision.source_kind).toBe("prebuilt");
      expect(revision.build_id).toBeNull();
      expect(revision.prebuilt_index).toBe("index-linux-amd64");
      expect(revision.state).toBe("READY");
      expect(f.backend.calls).toBe(0);
      expect(f.verifier.calls).toHaveLength(1);
    } finally {
      f.sqlite.close();
    }
  });

  it("RT003-P3 / K5: Job and Environment projection are exactly the same repository+digest", async () => {
    const f = fixture();
    try {
      const revision = await f.service.registerPrebuilt({
        principal: principal(),
        revisionId: "projection-1",
        repository: REPOSITORY,
        manifestDigest: DIGEST_A,
        manifestMediaType: MEDIA,
        platform: PLATFORM,
        prebuiltIndex: "index-linux-amd64",
      });
      const job = f.service.projectForJob(principal(), revision.revision_id);
      const environment = f.service.projectForEnvironment(principal(), revision.revision_id);
      expect(job).toEqual({ image: REPOSITORY, digest: DIGEST_A });
      expect(environment).toEqual(job);
      expect(job).not.toHaveProperty("provenance_ref");
      expect(job).not.toHaveProperty("evidence_ref");
    } finally {
      f.sqlite.close();
    }
  });

  it("RT003-K5 adversarial: projection does not produce an Environment-private identity fork", async () => {
    const f = fixture();
    try {
      const revision = await f.service.registerPrebuilt({
        principal: principal(),
        revisionId: "projection-2",
        repository: REPOSITORY,
        manifestDigest: DIGEST_A,
        manifestMediaType: MEDIA,
        platform: PLATFORM,
        prebuiltIndex: "index-linux-amd64",
      });
      expect(f.service.projectForEnvironment(principal(), revision.revision_id)).toStrictEqual(
        f.service.projectForJob(principal(), revision.revision_id),
      );
    } finally {
      f.sqlite.close();
    }
  });

  it("RT003-P4: old prebuilt Job runtime ref still resolves through injected AgentGateway callback", async () => {
    const runtimeRegistry = (ref: { image: string; digest: string }): RuntimeRevision | undefined =>
      RuntimeRevisionSchema.parse({
        name: "legacy-prebuilt",
        image: ref.image,
        digest: ref.digest,
        arch: "x86_64",
        libc: "glibc",
        requirements: { kernel_min: null, kvm: false },
        size_bytes: null,
        description: "legacy callback",
        registered_at: NOW,
      });
    const h = makeHarness({}, { runtimeRegistry });
    try {
      h.pool.registerNode(makeNode({ node_id: "node-legacy" }));
      const job = h.jobs.submit(makeSpec({ job: { idempotency_key: "legacy-runtime" } })).job;
      await h.scheduler.tick();
      const response = await h.gateway.heartbeat(
        {
          agent_id: "agent-legacy",
          lease_id: "node-legacy",
          epoch: 1,
          role: "pool",
          state: "idle",
          running_job_id: null,
          idle_since: null,
          node_image_revision: null,
          resources: null,
          observed_at: NOW,
          agent_version: "0.1.0",
        },
        { agent_id: "agent-legacy", lease_id: "node-legacy", epoch: 1 },
      );
      expect(response.assignment?.job_id).toBe(job.job_id);
      expect(response.assignment?.runtime?.name).toBe("legacy-prebuilt");
      expect(response.assignment?.runtime?.digest).toBe(job.spec.runtime.digest);
    } finally {
      h.store.close();
    }
  });

  it.skip("RT003-P5: independent cold digest retrieval is owned by the separate exact-SHA local validator", () => {});

  it("RT003-N1: adapter success plus verifier failure stays non-READY; retry never redispatches backend", async () => {
    const f = fixture();
    try {
      const op = await f.service.requestBuild({ principal: principal(), requestKey: "verify-fail", request: request() });
      f.verifier.outcome = "unavailable";
      const first = await f.service.verifyAndCommitReady(principal(), op.operation_id);
      expect(first.kind).toBe("not-ready");
      expect(f.runtimeStore.getBuildOperation(op.operation_id)?.state).toBe("PUBLICATION_AMBIGUOUS");
      expect(f.runtimeStore.listRevisions()).toHaveLength(0);
      expect(f.backend.calls).toBe(1);

      f.verifier.outcome = "verified";
      const retry = await f.service.retryVerification(principal(), op.operation_id);
      expect(retry.kind).toBe("ready");
      expect(f.backend.calls).toBe(1);
    } finally {
      f.sqlite.close();
    }
  });

  it("RT003-N2 / K1 adversarial: stale token completion is rejected with zero operation/revision mutation", async () => {
    const f = fixture();
    try {
      const op = await f.service.requestBuild({ principal: principal(), requestKey: "stale", request: request() });
      const verified = await f.service.verifyForReady(principal(), op.operation_id);
      if (verified.kind !== "verified") throw new Error("expected verified candidate");
      expect(() =>
        f.runtimeStore.commitReady({
          operationId: verified.candidate.operation_id,
          tenant: verified.candidate.tenant,
          inputHash: verified.candidate.input_hash,
          operationToken: "stale-token",
          revision: verified.candidate.revision,
          updatedAt: NOW,
        }),
      ).toThrowError(RuntimeRevisionStoreError);
      expect(f.runtimeStore.getBuildOperation(op.operation_id)?.state).toBe("VERIFYING");
      expect(f.runtimeStore.listRevisions()).toHaveLength(0);
    } finally {
      f.sqlite.close();
    }
  });

  it("RT003-N3 / K4: non-admin cross-tenant get/list is indistinguishable from absence; admin is deliberate", async () => {
    const f = fixture();
    try {
      await f.service.registerPrebuilt({
        principal: principal(),
        revisionId: "private-a",
        repository: REPOSITORY,
        manifestDigest: DIGEST_A,
        manifestMediaType: MEDIA,
        platform: PLATFORM,
        prebuiltIndex: "index-linux-amd64",
      });
      expect(f.service.getRevision(principal("tenant-b"), "private-a")).toBeUndefined();
      expect(f.service.getRevision(principal("tenant-b"), "missing")).toBeUndefined();
      expect(f.service.listRevisions(principal("tenant-b"))).toEqual([]);
      const admin = f.service.getRevision(principal("admin", true), "private-a");
      expect(admin?.tenant).toBe(TENANT);
      expect(admin?.evidence_ref).toBe("verify/ok.txt");
    } finally {
      f.sqlite.close();
    }
  });

  it("RT003-K4 adversarial: wrong tenant cannot add a consumer reference to a private revision", async () => {
    const f = fixture();
    try {
      await f.service.registerPrebuilt({
        principal: principal(),
        revisionId: "private-ref",
        repository: REPOSITORY,
        manifestDigest: DIGEST_A,
        manifestMediaType: MEDIA,
        platform: PLATFORM,
        prebuiltIndex: "index-linux-amd64",
      });
      expect(() =>
        f.service.addConsumerReference(
          principal("tenant-b"),
          { tenant: TENANT, revision_id: "private-ref", consumer_kind: "job", consumer_id: "job-x" },
        ),
      ).toThrowError(RuntimeRevisionServiceError);
    } finally {
      f.sqlite.close();
    }
  });

  it("RT003-N4: mutable tag, config media type and selected-platform mismatch are rejected before READY", async () => {
    const f = fixture();
    try {
      await expect(
        f.service.registerPrebuilt({
          principal: principal(),
          repository: `${REPOSITORY}:latest`,
          manifestDigest: DIGEST_A,
          manifestMediaType: MEDIA,
          platform: PLATFORM,
          prebuiltIndex: "index-linux-amd64",
        }),
      ).rejects.toThrow();
      expect(f.runtimeStore.listRevisions()).toHaveLength(0);

      await expect(
        f.service.registerPrebuilt({
          principal: principal(),
          repository: REPOSITORY,
          manifestDigest: DIGEST_A,
          manifestMediaType: "application/vnd.oci.image.config.v1+json",
          platform: PLATFORM,
          prebuiltIndex: "index-linux-amd64",
        }),
      ).rejects.toThrow();
      expect(f.runtimeStore.listRevisions()).toHaveLength(0);

      f.verifier.outcome = "mismatch-platform";
      await expect(
        f.service.registerPrebuilt({
          principal: principal(),
          repository: REPOSITORY,
          manifestDigest: DIGEST_A,
          manifestMediaType: MEDIA,
          platform: PLATFORM,
          prebuiltIndex: "index-linux-amd64",
        }),
      ).rejects.toThrowError(RuntimeRevisionServiceError);
      expect(f.runtimeStore.listRevisions()).toHaveLength(0);
    } finally {
      f.sqlite.close();
    }
  });

  it("RT003-N5 / K3: same key+same input converges; different input conflicts; concurrent replay does not redispatch", async () => {
    const f = fixture();
    try {
      const firstRequest = request();
      const [first, replay] = await Promise.all([
        f.service.requestBuild({ principal: principal(), requestKey: "idempotent", request: firstRequest }),
        f.service.requestBuild({ principal: principal(), requestKey: "idempotent", request: firstRequest }),
      ]);
      expect(replay.operation_id).toBe(first.operation_id);
      expect(f.backend.calls).toBe(1);

      await expect(
        f.service.requestBuild({
          principal: principal(),
          requestKey: "idempotent",
          request: request({ requestId: "request-2", contextHash: "context-hash-b" }),
        }),
      ).rejects.toThrowError(RuntimeRevisionServiceError);
      expect(f.backend.calls).toBe(1);
    } finally {
      f.sqlite.close();
    }
  });

  it("RT003-K3 adversarial: Store claim cannot represent one request key with two input hashes", () => {
    const f = fixture();
    try {
      const req = request();
      const common = {
        tenant: TENANT,
        requestKey: "store-key",
        operationToken: "token-direct",
        source: req.source,
        request: req,
        createdAt: NOW,
      };
      f.runtimeStore.claimBuildOperation({ ...common, operationId: "op-direct-1", inputHash: "hash-a" });
      expect(() =>
        f.runtimeStore.claimBuildOperation({ ...common, operationId: "op-direct-2", inputHash: "hash-b" }),
      ).toThrowError(RuntimeRevisionStoreError);
    } finally {
      f.sqlite.close();
    }
  });

  it("RT003-N6 / K2: READY repository/digest/platform/source identity is append-only", async () => {
    const f = fixture();
    try {
      const ready = await f.service.registerPrebuilt({
        principal: principal(),
        revisionId: "immutable-1",
        repository: REPOSITORY,
        manifestDigest: DIGEST_A,
        manifestMediaType: MEDIA,
        platform: PLATFORM,
        prebuiltIndex: "index-linux-amd64",
      });
      expect(() =>
        f.runtimeStore.replaceRevision(
          RuntimeRevisionRecordForMutation(ready, { repository: "registry.example.test/runx/other" }),
        ),
      ).toThrowError(RuntimeRevisionStoreError);
      expect(() =>
        f.runtimeStore.replaceRevision(RuntimeRevisionRecordForMutation(ready, { prebuilt_index: "different-index" })),
      ).toThrowError(RuntimeRevisionStoreError);
      expect(f.runtimeStore.getRevision(ready.revision_id)?.repository).toBe(REPOSITORY);
      expect(f.runtimeStore.getRevision(ready.revision_id)?.prebuilt_index).toBe("index-linux-amd64");
    } finally {
      f.sqlite.close();
    }
  });

  it("RT003-F1: crash after verification but before READY commit reopens as non-READY with no orphan revision", async () => {
    const path = await tempDb("crash-before-ready");
    const first = fixture(path);
    const op = await first.service.requestBuild({ principal: principal(), requestKey: "crash-key", request: request() });
    const verified = await first.service.verifyForReady(principal(), op.operation_id);
    expect(verified.kind).toBe("verified");
    expect(first.runtimeStore.listRevisions()).toHaveLength(0);
    first.sqlite.close();

    const reopened = fixture(path);
    try {
      const recovered = reopened.service.reconstructNonTerminalOperations(principal());
      expect(recovered.map((item) => [item.operation_id, item.state])).toContainEqual([op.operation_id, "VERIFYING"]);
      expect(reopened.runtimeStore.listRevisions()).toHaveLength(0);
      expect(reopened.backend.calls).toBe(0);
    } finally {
      reopened.sqlite.close();
    }
  });

  it("RT003-F2: restart preserves READY and ambiguous facts and performs no automatic backend effect", async () => {
    const path = await tempDb("restart-facts");
    const first = fixture(path);
    const readyOp = await first.service.requestBuild({ principal: principal(), requestKey: "ready-key", request: request() });
    await first.service.verifyAndCommitReady(principal(), readyOp.operation_id);
    first.backend.mode = "ambiguous";
    const ambiguous = await first.service.requestBuild({
      principal: principal(),
      requestKey: "ambiguous-key",
      request: request({ requestId: "request-ambiguous", sourceId: "source-ambiguous", contextHash: "context-ambiguous" }),
    });
    expect(ambiguous.state).toBe("PUBLICATION_AMBIGUOUS");
    const readyRevision = first.runtimeStore.listRevisions()[0];
    first.sqlite.close();

    const reopened = fixture(path);
    try {
      expect(reopened.runtimeStore.getRevision(readyRevision!.revision_id)?.manifest_digest).toBe(DIGEST_A);
      const recovered = reopened.service.reconstructNonTerminalOperations(principal());
      expect(recovered.map((item) => [item.operation_id, item.state])).toContainEqual([
        ambiguous.operation_id,
        "PUBLICATION_AMBIGUOUS",
      ]);
      expect(reopened.backend.calls).toBe(0);
    } finally {
      reopened.sqlite.close();
    }
  });

  it("RT003-F3 / K6: retained, uncertain and unknown references block purge; only proven zero is eligible", async () => {
    const f = fixture();
    try {
      const ready = await f.service.registerPrebuilt({
        principal: principal(),
        revisionId: "retention-1",
        repository: REPOSITORY,
        manifestDigest: DIGEST_A,
        manifestMediaType: MEDIA,
        platform: PLATFORM,
        prebuiltIndex: "index-linux-amd64",
      });
      expect(f.service.getPurgeEligibility(principal(), ready.revision_id)).toBe(true);
      const ref = { tenant: TENANT, revision_id: ready.revision_id, consumer_kind: "job" as const, consumer_id: "job-1" };
      f.service.addConsumerReference(principal(), ref, "retained");
      expect(f.service.getPurgeEligibility(principal(), ready.revision_id)).toBe(false);
      expect(f.service.removeConsumerReference(principal(), ref)).toBe(true);
      expect(f.service.getPurgeEligibility(principal(), ready.revision_id)).toBe(true);
      f.service.addConsumerReference(principal(), { ...ref, consumer_id: "job-uncertain" }, "uncertain");
      expect(f.service.getPurgeEligibility(principal(), ready.revision_id)).toBe(false);
      expect(f.service.getPurgeEligibility(principal(), ready.revision_id, false)).toBe(false);
    } finally {
      f.sqlite.close();
    }
  });

  it("RT003-K6 adversarial: direct uncertainty cannot be downgraded to retained by replay", async () => {
    const f = fixture();
    try {
      const ready = await f.service.registerPrebuilt({
        principal: principal(),
        revisionId: "uncertain-sticky",
        repository: REPOSITORY,
        manifestDigest: DIGEST_A,
        manifestMediaType: MEDIA,
        platform: PLATFORM,
        prebuiltIndex: "index-linux-amd64",
      });
      const ref = { tenant: TENANT, revision_id: ready.revision_id, consumer_kind: "environment" as const, consumer_id: "env-1" };
      f.runtimeStore.addConsumerReference(ref, "uncertain", NOW);
      f.runtimeStore.addConsumerReference(ref, "retained", NOW);
      expect(f.runtimeStore.listConsumerReferences(TENANT, ready.revision_id)[0]?.certainty).toBe("uncertain");
      expect(f.service.getPurgeEligibility(principal(), ready.revision_id)).toBe(false);
    } finally {
      f.sqlite.close();
    }
  });

  it("RT003-F4a: frozen v0.3 DDL fixture integrity — sha256 pinned from 52428a2", async () => {
    const sql = await readV03SchemaFixture();
    const sha256 = createHash("sha256").update(sql, "utf8").digest("hex");
    // Integrity only: the fixture must be byte-exact the v0.3 SCHEMA_SQL
    // (see the derivation comment above V03_SCHEMA_FIXTURE_SHA256).
    expect(sha256).toBe(V03_SCHEMA_FIXTURE_SHA256);
    // Structural sanity that the pinned bytes really predate RT003.
    expect(sql).not.toContain("runtime_revisions");
    expect(sql).toContain("CREATE TABLE IF NOT EXISTS node_image_registry_state");
  });

  it("RT003-F4: additive startup migrates a real v0.3 database — durable facts unchanged, RT003 tables created empty, no re-seed, reopen idempotent", async () => {
    const path = await tempDb("v03-migration");
    const { jobId, spec } = await buildV03Database(path);

    // (a) startup succeeds against the v0.3 database.
    const migrated = new SqliteStore(path);
    try {
      // (b) the Job and its serialized legacy runtime ref read back
      // semantically unchanged (image + digest, no revision id).
      const job = migrated.getJob(jobId);
      expect(job?.spec).toEqual(spec);
      expect(job?.spec.runtime).toEqual({
        image: "registry.internal/example/node",
        digest: LEGACY_RUNTIME_DIGEST,
      });
      expect(Object.keys(job?.spec.runtime ?? {}).sort()).toEqual(["digest", "image"]);

      // (c) durable NodeImage registry facts (revision ids + active id)
      // are unchanged, with no seed or auto-promotion at open time.
      const snapshot = migrated.getNodeImageRegistrySnapshot();
      expect(snapshot.initialized).toBe(true);
      expect(snapshot.activeRevisionId).toBe("ni-v03-legacy");
      expect(snapshot.revisions.map((revision) => revision.revision_id)).toEqual(["ni-v03-legacy"]);
      // No RT003 facts were materialized by the migration itself.
      expect(migrated.listRevisions()).toEqual([]);
    } finally {
      migrated.close();
    }

    // (d) all four RT003 tables/indexes exist and every table is empty
    // (checked raw: the store holds the single-active exclusive lock while open).
    {
      const raw = new DatabaseSync(path);
      try {
        const rtNames = [...RT003_TABLES, ...RT003_INDEXES];
        const objects = raw
          .prepare(
            `SELECT type, name FROM sqlite_master WHERE name IN (${rtNames.map(() => "?").join(",")}) ORDER BY type, name`,
          )
          .all(...rtNames)
          .map((row) => row as { type: string; name: string });
        for (const table of RT003_TABLES) {
          expect(objects).toContainEqual({ type: "table", name: table });
          expect(raw.prepare(`SELECT COUNT(*) AS count FROM "${table}"`).get()).toEqual({ count: 0 });
        }
        for (const index of RT003_INDEXES) {
          expect(objects).toContainEqual({ type: "index", name: index });
        }
      } finally {
        raw.close();
      }
    }

    const beforeReopen = dumpDatabase(path);

    // (e) a second open is idempotent, and reopening with a different config
    // seed proves durable authority: no re-seed, no auto-promotion.
    const reopened = new SqliteStore(path);
    try {
      const seeded = reopened.seedNodeImageRegistry(
        [makeNodeImage({ revision_id: "ni-config-v2", created_at: "2026-10-02T20:00:00Z" })],
        "ni-config-v2",
        NOW,
      );
      expect(seeded.initialized).toBe(true);
      expect(seeded.activeRevisionId).toBe("ni-v03-legacy");
      expect(seeded.revisions.map((revision) => revision.revision_id)).toEqual(["ni-v03-legacy"]);
      expect(reopened.getJob(jobId)?.spec).toEqual(spec);
      expect(reopened.listRevisions()).toEqual([]);
    } finally {
      reopened.close();
    }

    expect(dumpDatabase(path)).toEqual(beforeReopen);
  });

  it("RT003-F4b: additive startup recreates RT003 tables without changing representative pre-existing durable facts", async () => {
    const path = await tempDb("migration");
    const h = makeHarness({ dbPath: path });
    h.pool.registerNode(makeNode({ node_id: "migration-node" }));
    const job = h.jobs.submit(makeSpec({ job: { idempotency_key: "migration-job" } })).job;
    await h.scheduler.tick();
    // createControlPlane seeds the durable registry once at startup (empty
    // config still initializes it), so the durable fact is added through the
    // runtime registration path; seedNodeImageRegistry would be a no-op here.
    h.store.registerNodeImageRevision(makeNodeImage({ revision_id: "migration-image" }), true, NOW);
    h.store.upsertEnforcementBinding({
      job_id: job.job_id,
      lease_id: "migration-node",
      epoch: 1,
      policy_revision: "policy-v0.3",
      enforcer_id: "nft",
      enforcer_revision: "nft-v1",
      netns_name: "ns-migration",
      veth_host: "vh-migration",
      veth_job: "vj-migration",
      job_addr_cidr: "10.88.0.2/30",
      job_gateway: "10.88.0.1",
      status: "installing",
      last_reason: null,
      created_at: NOW,
      updated_at: NOW,
    });
    const assignmentsBefore = h.store.findAssignmentsForJob(job.job_id);
    expect(assignmentsBefore).toHaveLength(1);
    h.store.close();

    const raw = new DatabaseSync(path);
    raw.exec(`
      DROP TABLE runtime_consumer_references;
      DROP TABLE runtime_revisions;
      DROP TABLE runtime_build_operations;
      DROP TABLE runtime_build_sources;
    `);
    raw.close();

    const migrated = new SqliteStore(path);
    try {
      expect(migrated.getJob(job.job_id)?.spec.runtime).toEqual(job.spec.runtime);
      expect(migrated.findAssignmentsForJob(job.job_id)).toEqual(assignmentsBefore);
      expect(migrated.getNodeImageRegistrySnapshot().activeRevisionId).toBe("migration-image");
      expect(migrated.getEnforcementBinding(job.job_id, "migration-node", 1)?.policy_revision).toBe("policy-v0.3");
      const probe = new DatabaseSync(":memory:");
      probe.exec(SCHEMA_SQL);
      const expectedTables = probe
        .prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'runtime_%' ORDER BY name`)
        .all()
        .map((row) => (row as { name: string }).name);
      probe.close();
      expect(migrated.listRevisions()).toEqual([]);
      expect(expectedTables).toEqual([
        "runtime_build_operations",
        "runtime_build_sources",
        "runtime_consumer_references",
        "runtime_revisions",
      ]);
    } finally {
      migrated.close();
    }
  });
});

function RuntimeRevisionRecordForMutation(
  record: Parameters<SqliteStore["replaceRevision"]>[0],
  patch: Partial<Parameters<SqliteStore["replaceRevision"]>[0]>,
) {
  return { ...record, ...patch };
}
