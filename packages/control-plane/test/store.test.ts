/**
 * Store tests: roundtrips, unique idempotency key, log dedupe by seq,
 * atomic pool capacity math, assignment delivery semantics.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { newId } from "@ecf/contracts";
import type { PlacementDecision } from "@ecf/contracts";
import { SqliteStore } from "../src/store/sqlite.ts";
import type { JobRecord, LeaseRecord } from "../src/store/sqlite.ts";
import { LOG_LIST_DEFAULT_LIMIT, LOG_LIST_MAX_LIMIT } from "../src/store/sqlite.ts";
import type { ReuseCatalogRecord } from "../src/reuse-catalog.ts";
import { makeNode, makeSpec } from "./fakes.ts";

const NOW = "2026-09-20T00:00:00Z";

function makeJob(overrides: Partial<JobRecord> = {}): JobRecord {
  return {
    job_id: newId("job"),
    spec: makeSpec({ job: { idempotency_key: newId("key") } }),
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
    ...overrides,
  };
}

function makeLease(overrides: Partial<LeaseRecord> = {}): LeaseRecord {
  return {
    lease_id: newId("lease"),
    tenant: "default",
    epoch: 1,
    provider: "aliyun",
    account: "acc",
    resource_class: "elastic",
    resource_id: null,
    region: "cn-home",
    zone: "cn-home-a",
    failure_domain: null,
    isolation: "vm",
    enforcement: "both",
    billing: "spot",
    state: "Requested",
    expires_at: "2026-09-20T01:00:00Z",
    idle_until: null,
    interruptible: true,
    idempotency_key: newId("idem"),
    node_image: null,
    offer: null,
    created_at: NOW,
    updated_at: NOW,
    last_error: null,
    ttl_seconds: 3600,
    deployment: "test-deploy",
    purpose: "job",
    ...overrides,
  };
}

describe("SqliteStore", () => {
  let store: SqliteStore;
  beforeEach(() => {
    store = new SqliteStore(":memory:");
  });

  it("roundtrips jobs including nested spec and result JSON", () => {
    const job = makeJob();
    store.insertJob(job);
    const got = store.getJob(job.job_id);
    expect(got).toBeDefined();
    expect(got?.job_id).toBe(job.job_id);
    expect(got?.spec.execution.command).toEqual(["pnpm", "test"]);
    expect(got?.state).toBe("Queued");
    expect(got?.cancel_requested).toBe(false);
    expect(got?.result).toBeNull();

    store.updateJob(job.job_id, {
      state: "Completed",
      result: { state: "Completed", exit_code: 0, artifacts: [], attempts: 1, finished_at: NOW },
      cancel_requested: true,
    }, NOW);
    const done = store.getJob(job.job_id);
    expect(done?.state).toBe("Completed");
    expect(done?.result?.exit_code).toBe(0);
    expect(done?.cancel_requested).toBe(true);
    expect(done?.updated_at).toBe(NOW);
  });

  it("enforces UNIQUE(tenant, idempotency_key) but allows the same key across tenants", () => {
    const a = makeJob({ spec: makeSpec({ job: { idempotency_key: "dup", tenant: "t1" } }) });
    store.insertJob(a);
    const b = makeJob({ spec: makeSpec({ job: { idempotency_key: "dup", tenant: "t1" } }) });
    expect(() => store.insertJob(b)).toThrow();
    const c = makeJob({ spec: makeSpec({ job: { idempotency_key: "dup", tenant: "t2" } }) });
    expect(() => store.insertJob(c)).not.toThrow();
    expect(store.getJobByIdempotencyKey("t1", "dup")?.job_id).toBe(a.job_id);
    expect(store.getJobByIdempotencyKey("t2", "dup")?.job_id).toBe(c.job_id);
    expect(store.getJobByIdempotencyKey("t3", "dup")).toBeUndefined();
  });

  it("updateJob distinguishes null (clear) from undefined (untouched)", () => {
    const job = makeJob({ lease_id: "lease-x", last_error: "boom" });
    store.insertJob(job);
    store.updateJob(job.job_id, { lease_id: null }, NOW);
    const cleared = store.getJob(job.job_id);
    expect(cleared?.lease_id).toBeNull();
    expect(cleared?.last_error).toBe("boom"); // untouched
  });

  it("filters jobs by state and tenant, FIFO by created_at", () => {
    store.insertJob(makeJob({ created_at: "2026-09-20T00:00:02Z", state: "Queued" }));
    store.insertJob(makeJob({ created_at: "2026-09-20T00:00:01Z", state: "Queued" }));
    store.insertJob(makeJob({ created_at: "2026-09-20T00:00:03Z", state: "Running" }));
    const queued = store.listJobs({ state: "Queued" });
    expect(queued.map((j) => j.created_at)).toEqual(["2026-09-20T00:00:01Z", "2026-09-20T00:00:02Z"]);
    expect(store.listJobs({ state: ["Running"] })).toHaveLength(1);
  });

  it("roundtrips leases with state filters", () => {
    const lease = makeLease({ offer: null });
    store.insertLease(lease);
    expect(store.getLease(lease.lease_id)?.interruptible).toBe(true);
    expect(store.getLease(lease.lease_id)?.ttl_seconds).toBe(3600);
    store.updateLease(lease.lease_id, { state: "Bound", resource_id: "i-1", epoch: 2 }, NOW);
    expect(store.getLease(lease.lease_id)?.state).toBe("Bound");
    expect(store.getLease(lease.lease_id)?.epoch).toBe(2);
    expect(store.listLeases({ states: ["Bound", "Active"] })).toHaveLength(1);
    expect(store.listLeases({ state: "Released" })).toHaveLength(0);
  });

  it("dedupes logs by (job_id, seq) and tolerates out-of-order arrival", () => {
    const jobId = "job-1";
    const entry = (seq: number, text: string) => ({ job_id: jobId, seq, stream: "stdout" as const, text, at: NOW });
    expect(store.insertLog(entry(0, "a"))).toBe(true);
    expect(store.insertLog(entry(5, "f"))).toBe(true);
    expect(store.insertLog(entry(2, "c"))).toBe(true);
    // duplicate seq is ignored, not overwritten
    expect(store.insertLog(entry(2, "EVIL"))).toBe(false);
    const logs = store.listLogs(jobId);
    expect(logs.map((l) => l.seq)).toEqual([0, 2, 5]);
    expect(logs.map((l) => l.text)).toEqual(["a", "c", "f"]);
    expect(store.listLogs(jobId, 2).map((l) => l.seq)).toEqual([5]);
    expect(store.listLogs("other-job")).toEqual([]);
  });

  it("listLogs is a bounded page: default limit, explicit limit and clamping (T06 F-G02)", () => {
    const jobId = "job-logs-bounded";
    const entry = (seq: number) => ({ job_id: jobId, seq, stream: "stdout" as const, text: `t${seq}`, at: NOW });
    const total = LOG_LIST_MAX_LIMIT + 10;
    for (let seq = 0; seq < total; seq++) store.insertLog(entry(seq));

    // Omitted limit: bounded default in stable ascending seq order — never
    // the full history.
    const defaulted = store.listLogs(jobId);
    expect(defaulted).toHaveLength(LOG_LIST_DEFAULT_LIMIT);
    expect(defaulted[0]?.seq).toBe(0);
    expect(defaulted[defaulted.length - 1]?.seq).toBe(LOG_LIST_DEFAULT_LIMIT - 1);

    // Explicit limit is honored.
    expect(store.listLogs(jobId, undefined, 5).map((l) => l.seq)).toEqual([0, 1, 2, 3, 4]);

    // Continuation from an afterSeq cursor.
    expect(store.listLogs(jobId, 4, 3).map((l) => l.seq)).toEqual([5, 6, 7]);

    // Explicit over-large limit clamps to the store maximum (defense in
    // depth; the API layer rejects >max with 400 before this point).
    const clamped = store.listLogs(jobId, undefined, 10_000_000);
    expect(clamped).toHaveLength(LOG_LIST_MAX_LIMIT);

    // afterSeq beyond the last seq: empty page, not an error.
    expect(store.listLogs(jobId, total + 100, 5)).toEqual([]);
  });

  it("ignores duplicate artifact ids", () => {
    const a = { id: "art-1", job_id: "job-1", kind: "artifact", uri: "oss://b/k", size_bytes: 10, sha256: null, content_type: null, created_at: NOW };
    expect(store.insertArtifact(a)).toBe(true);
    expect(store.insertArtifact({ ...a, uri: "oss://b/other" })).toBe(false);
    expect(store.listArtifacts("job-1")).toHaveLength(1);
    expect(store.listArtifacts("job-1")[0]?.uri).toBe("oss://b/k");
  });

  it("stores placement decisions and merges evidence updates", () => {
    const decision: PlacementDecision = {
      decision_id: "pdc-1",
      job_id: "job-1",
      job_attempt: 1,
      at: NOW,
      catalog_fetched_at: NOW,
      spec_hash: "abc123",
      candidates_considered: 3,
      rejections: [{ candidate: "pool:node-1", stage: "fixed_pool_capacity", reason: "full" }],
      selected: { kind: "fixed_pool", node_id: "node-1", vcpu: 2, memory_gib: 4, region: "cn-home" },
      fallback_chain: ["fixed_pool_capacity"],
      fixed_pool_state: { online_nodes: 1, total_cpu: 8, free_cpu: 6, total_memory_gib: 16, free_memory_gib: 12, at: NOW },
      storage_locality: { storage_region: "cn-home", compute_region: "cn-home", same_region: true, internal_endpoints_available: true },
      network: { egress_class: "registries", max_external_bytes: 100, max_external_cost: null, estimated_external_bytes: 100 },
      estimated_cost: { compute: 1, disk: 0, storage: 0, network: 0.2, runtime_materialization: 0, retry: 0, total: 1.2 },
      node_image_revision: "ni-1",
      runtime: { digest: "sha256:x", image: "img", cache_hit_expected: true },
    };
    store.insertEvidence(decision);
    store.updateEvidence("pdc-1", {
      acquire_result: { status: "acquired", resource_id: "i-9" },
      lease_id: "lease-9",
      runtime_cache_hit: true,
      outcome_state: "Completed",
      updated_at: NOW,
    });
    const ev = store.getEvidence("pdc-1");
    expect(ev?.decision.spec_hash).toBe("abc123");
    expect(ev?.acquire_result?.resource_id).toBe("i-9");
    expect(ev?.lease_id).toBe("lease-9");
    expect(ev?.runtime_cache_hit).toBe(true);
    expect(ev?.outcome_state).toBe("Completed");
    expect(store.listEvidenceForJob("job-1")).toHaveLength(1);
    expect(store.listEvidenceForJob("job-2")).toHaveLength(0);
  });

  it("allocates and releases pool capacity atomically with a capacity guard", () => {
    store.upsertPoolNode(makeNode({ node_id: "n1", cpu_total: 4, memory_gib_total: 8 }), NOW);
    expect(store.allocatePoolCapacity("n1", 4, 8, NOW)).toBe(true);
    // oversubscription fails on either dimension
    expect(store.allocatePoolCapacity("n1", 1, 0.5, NOW)).toBe(false);
    expect(store.getPoolNode("n1")?.cpu_allocated).toBe(4);
    expect(store.releasePoolCapacity("n1", 3, 6, NOW)).toBe(true);
    const node = store.getPoolNode("n1");
    expect(node?.cpu_allocated).toBe(1);
    expect(node?.memory_gib_allocated).toBe(2);
    // over-release clamps at zero
    store.releasePoolCapacity("n1", 10, 10, NOW);
    expect(store.getPoolNode("n1")?.cpu_allocated).toBe(0);
    expect(store.getPoolNode("n1")?.memory_gib_allocated).toBe(0);
    // offline nodes never allocate
    store.upsertPoolNode(makeNode({ node_id: "n2", status: "offline" }), NOW);
    expect(store.allocatePoolCapacity("n2", 1, 1, NOW)).toBe(false);
    expect(store.allocatePoolCapacity("missing", 1, 1, NOW)).toBe(false);
  });

  it("upserts agents and network usage", () => {
    store.upsertAgent({ agent_id: "a1", lease_id: "l1", epoch: 1, token_hash: null, last_seen: NOW, state: "booting" });
    store.upsertAgent({ agent_id: "a1", lease_id: "l1", epoch: 2, token_hash: null, last_seen: "2026-09-20T00:01:00Z", state: "idle" });
    expect(store.getAgent("a1")?.epoch).toBe(2);
    expect(store.getAgent("a1")?.state).toBe("idle");
    expect(store.listAgents()).toHaveLength(1);

    store.upsertNetworkUsage({ job_id: "j1", lease_id: "l1", external_bytes: 100, internal_bytes: 5, estimated_cost: 0.1, updated_at: NOW });
    store.upsertNetworkUsage({ job_id: null, lease_id: "l1", external_bytes: 200, internal_bytes: 6, estimated_cost: 0.2, updated_at: NOW });
    expect(store.getNetworkUsageByLease("l1")?.external_bytes).toBe(200);
    expect(store.getNetworkUsageByLease("l1")?.job_id).toBe("j1"); // COALESCE keeps the first job binding
    expect(store.getNetworkUsageByJob("j1")?.internal_bytes).toBe(6);
  });

  it("keeps catalog snapshots and returns the latest", () => {
    store.insertCatalog({ id: "c1", fetched_at: "2026-09-19T00:00:00Z", payload: { v: 1 } });
    store.insertCatalog({ id: "c2", fetched_at: "2026-09-20T00:00:00Z", payload: { v: 2 } });
    expect(store.getLatestCatalog()?.id).toBe("c2");
    expect((store.getLatestCatalog()?.payload as { v: number }).v).toBe(2);
  });

  it("delivers assignments once, redelivering only while the job is Acquiring", () => {
    const job = makeJob({ job_id: "job-a", state: "Acquiring" });
    store.insertJob(job);
    store.insertAssignment({ lease_id: "l1", job_id: "job-a", issued_at: NOW, delivered: false });
    expect(store.nextAssignment("l1")?.job_id).toBe("job-a");
    store.markAssignmentDelivered("l1", "job-a");
    // still Acquiring → redelivery (agent restart tolerance)
    expect(store.nextAssignment("l1")?.job_id).toBe("job-a");
    store.updateJob("job-a", { state: "Preparing" }, NOW);
    expect(store.nextAssignment("l1")).toBeUndefined();
    // cancelled jobs are never delivered
    const job2 = makeJob({ job_id: "job-b", state: "Queued", cancel_requested: true });
    store.insertJob(job2);
    store.insertAssignment({ lease_id: "l1", job_id: "job-b", issued_at: NOW, delivered: false });
    expect(store.nextAssignment("l1")).toBeUndefined();
    store.deleteAssignmentsForJob("job-b");
    expect(store.listAssignments("l1")).toHaveLength(1);
  });

  // -- T-002 (#170) reuse catalog: store-level roundtrip/idempotency ---------

  it("roundtrips reuse catalog rows and fails closed on fingerprint/canonical drift", () => {
    const record: ReuseCatalogRecord = {
      fingerprint: "f".repeat(64),
      canonical_json: '{"ecosystem":"oci","object_kind":"oci_blob"}',
      ecosystem: "oci",
      object_kind: "oci_blob",
      sharing_scope: "tenant_private",
      tenant_id: "tenant-a",
      authority_id: "registry-1",
      size_bytes: 4096,
      state: "FETCHING",
      verified: false,
      verification: null,
      admission: { integrity_evidence_kind: "digest" },
      body_ref: null,
      publication_epoch: 1,
      staging_token: "tok-1",
      rejection_code: null,
      reason: null,
      evicted_bytes: null,
      eviction_reason: null,
      created_at: NOW,
      updated_at: NOW,
      available_at: null,
    };
    const claimed = store.claimReuseCatalogPublication({ record, stagingToken: "tok-1", now: NOW });
    expect(claimed.kind).toBe("created");
    expect(store.getReuseCatalogRecord(record.fingerprint)).toEqual(record);

    // Publication bookkeeping: exactly one fenced row for the first epoch.
    const publications = store.listReuseCatalogPublications(record.fingerprint);
    expect(publications).toHaveLength(1);
    expect(publications[0]).toMatchObject({ publication_epoch: 1, staging_token: "tok-1", outcome: "open" });

    // Same fingerprint + different canonical identity is a bounded conflict.
    expect(() =>
      store.claimReuseCatalogPublication({
        record: { ...record, canonical_json: '{"drift":true}' },
        stagingToken: "tok-2",
        now: NOW,
      }),
    ).toThrowError(expect.objectContaining({ name: "ReuseCatalogStoreError" }));

    // JSON columns and booleans survive the row codec.
    store.transitionReuseCatalog({
      fingerprint: record.fingerprint,
      from: "FETCHING",
      to: "STAGING",
      publicationEpoch: 1,
      stagingToken: "tok-1",
      updatedAt: NOW,
    });
    store.transitionReuseCatalog({
      fingerprint: record.fingerprint,
      from: "STAGING",
      to: "VERIFIED",
      publicationEpoch: 1,
      stagingToken: "tok-1",
      patch: { verified: true, verification: { algorithm: "sha256", value: "a".repeat(64) } },
      updatedAt: NOW,
    });
    const verified = store.getReuseCatalogRecord(record.fingerprint);
    expect(verified?.verified).toBe(true);
    expect(verified?.verification).toEqual({ algorithm: "sha256", value: "a".repeat(64) });
    expect(verified?.state).toBe("VERIFIED");

    // Publication closes the open publication row; eviction + re-admission
    // opens a fresh monotonic epoch under a new token.
    store.transitionReuseCatalog({
      fingerprint: record.fingerprint,
      from: "VERIFIED",
      to: "AVAILABLE",
      publicationEpoch: 1,
      stagingToken: "tok-1",
      patch: { body_ref: "reuse/oci/blobs/f" },
      updatedAt: NOW,
    });
    expect(store.listReuseCatalogPublications(record.fingerprint)[0]?.outcome).toBe("published");
    store.transitionReuseCatalog({
      fingerprint: record.fingerprint,
      from: "AVAILABLE",
      to: "EVICTING",
      publicationEpoch: 1,
      stagingToken: "tok-1",
      patch: { eviction_reason: "storage_pressure" },
      updatedAt: NOW,
    });
    store.transitionReuseCatalog({
      fingerprint: record.fingerprint,
      from: "EVICTING",
      to: "EVICTED",
      publicationEpoch: 1,
      stagingToken: "tok-1",
      patch: { evicted_bytes: 4096 },
      updatedAt: NOW,
    });
    const readmitted = store.claimReuseCatalogPublication({
      record: { ...record, staging_token: "tok-2" },
      stagingToken: "tok-2",
      now: "2026-09-20T00:01:00Z",
    });
    expect(readmitted.kind).toBe("readmitted");
    expect(readmitted.record.publication_epoch).toBe(2);
    expect(readmitted.record.staging_token).toBe("tok-2");
    expect(readmitted.record.state).toBe("FETCHING");
    const publicationsAfter = store.listReuseCatalogPublications(record.fingerprint);
    expect(publicationsAfter).toHaveLength(2);
    expect(publicationsAfter[1]).toMatchObject({ publication_epoch: 2, staging_token: "tok-2", outcome: "open" });
  });

  it("applies reuse catalog DDL idempotently on file-backed reopen (additive migration)", () => {
    const dir = mkdtempSync(join(tmpdir(), "reuse-store-"));
    try {
      const path = join(dir, "control-plane.sqlite3");
      const first = new SqliteStore(path);
      first.close();
      const second = new SqliteStore(path);
      expect(second.getReuseCatalogRecord("a".repeat(64))).toBeUndefined();
      expect(second.listUnfinishedReuseCatalog()).toEqual([]);
      second.close();
      const raw = new DatabaseSync(path);
      const tables = raw
        .prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'reuse_%' ORDER BY name`)
        .all() as { name: string }[];
      expect(tables.map((t) => t.name)).toEqual(["reuse_catalog", "reuse_catalog_publications"]);
      raw.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
