/**
 * CQ00 real Store / OCI admission baseline. This uses actual SqliteStore,
 * RuntimeRevisionService and resolveV06OciAssignment, NOT an array-filter
 * replacement. Offline backend/verifier ports only fabricate independent
 * *external* registry success so legal persisted Store records can be created.
 *
 * Run on admitted clean checkout (Node 24, frozen pnpm install):
 * node node_modules/vitest/vitest.mjs run --config scripts/quality/vitest.config.ts scripts/quality/cq00-sqlite.test.ts
 *
 * CQ00_SCALE=100|1000|10000 (default 100).
 * Capture test stdout as redacted evidence; timings are observations, not PASS.
 */
import { describe, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { performance } from "node:perf_hooks";
import {
  BuildRequestSchema,
  RuntimeRevisionRecordSchema,
  buildInputFingerprint,
} from "@ecf/contracts";
import { SqliteStore } from "../../packages/control-plane/src/store/sqlite.ts";
import { RuntimeRevisionService } from "../../packages/control-plane/src/runtime-revisions.ts";
import { resolveV06OciAssignment } from "../../packages/control-plane/src/v06-oci-assignment-owner.ts";

const sizes = [100, 1000, 10000] as const;
const scale = Number(process.env["CQ00_SCALE"] ?? 100);
const now = "2026-10-20T00:00:00.000Z";
const repo = "registry.internal/cq00/managed";
const media = "application/vnd.oci.image.manifest.v1+json";
const digest = (letter: string) => "sha256:" + letter.repeat(64);
const hexDigest = (i: number) => "sha256:" + (i + 1).toString(16).padStart(64, "0");
const capability = {
  backend_id: "cq00-offline-buildkit",
  backend_version: "0.26.0",
  frontend: "dockerfile.v1",
  secret_references: true,
  supported_platforms: ["linux/amd64", "linux/arm64"],
};
const samples = (values: number[]) => {
  const asc = [...values].sort((a, b) => a - b);
  return { p50_ms: asc[Math.ceil(0.50 * asc.length) - 1],
    p95_ms: asc[Math.ceil(0.95 * asc.length) - 1],
    raw_ms: values.map(x => Number(x.toFixed(4))) };
};
const decision = (x: { kind: string; reason?: string }) =>
  x.kind + (x.reason ? ":" + x.reason : "");

async function persistManaged(
  store: SqliteStore, id: number, tenant: string, keyDigest: string,
  platform = "linux/amd64",
) {
  const requested = BuildRequestSchema.parse({
    request_id: "request-cq00-" + id,
    source: {
      source_id: "source-cq00-" + id,
      tenant,
      context_ref: "contexts/cq00-" + id + ".tar",
      context_hash: "context-cq00-" + id,
      dockerfile_path: "Dockerfile",
      uploaded_by: "cq00-fixture",
      source_revision: "cq00-test",
    },
    target: null,
    args: { NODE_ENV: "production" },
    platform,
    secrets: [],
  });
  const service = new RuntimeRevisionService({
    store,
    capability,
    backend: {
      async execute(req, cap) {
        return {
          kind: "SUCCEEDED_PUBLISHED",
          repository: repo,
          manifest_digest: keyDigest,
          manifest_media_type: media,
          platform: req.platform,
          input_fingerprint: buildInputFingerprint({
            context_hash: req.source.context_hash,
            dockerfile_path: req.source.dockerfile_path,
            target: req.target ?? null,
            args: req.args,
            platform: req.platform,
            backend_id: cap.backend_id,
            frontend: cap.frontend,
          }),
          provenance_ref: null,
          log_ref: null,
        };
      },
    },
    verifier: {
      async verify(input) {
        return { verified: true, ...input, evidence_ref: null };
      },
    },
    now: () => now,
    operationId: () => "op-cq00-" + id,
    operationToken: () => "operation-token-" + id,
    revisionId: () => "revision-managed-" + id,
  });
  const op = await service.requestBuild({
    principal: { tenant, isAdmin: false },
    requestKey: "request-key-cq00-" + id,
    request: requested,
  });
  if (op.state !== "VERIFYING") throw Error("real service did not enter VERIFYING");
  const result = await service.verifyAndCommitReady({ tenant, isAdmin: false }, op.operation_id);
  if (result.kind !== "ready") throw Error("real independent verifier did not commit READY");
  return result.revision;
}
function prebuilt(id: number, manifestDigest: string) {
  return RuntimeRevisionRecordSchema.parse({
    contract_version: "0.4.0-rt001-r1",
    revision_id: "revision-prebuilt-" + id,
    tenant: "tenant-a",
    visibility: "tenant",
    source_kind: "prebuilt",
    source_id: null,
    build_id: null,
    prebuilt_index: "index-prebuilt-" + id,
    platform: "linux/amd64",
    repository: "registry.internal/cq00/filler-" + id,
    manifest_digest: manifestDigest,
    manifest_media_type: media,
    config_image_id: null,
    requirements: { kernel_min: null, libc: null },
    provenance_ref: null,
    evidence_ref: null,
    created_at: now,
    state: "READY",
    publication: { complete: true, platform_verified: true, verified_at: now },
    build_token: null,
    input_fingerprint: null,
    error: null,
  });
}
describe("CQ00 real SQLite / OCI baseline (not a CI performance threshold)", () => {
  it("constructs real, schema-validated revision records and captures the baseline decisions", async () => {
    if (!sizes.includes(scale as typeof sizes[number])) throw Error("CQ00_SCALE must be 100, 1000, or 10000");
    const dir = mkdtempSync(join(tmpdir(), "runx-cq00-store-"));
    const dbPath = join(dir, "isolated.sqlite");
    let store: SqliteStore | undefined;
    try {
      store = new SqliteStore(dbPath);
      const loadStart = performance.now();
      // All fillers are written by the actual Store insertion path and parsed
      // by its real RuntimeRevisionRecordSchema, not by a fake SQL table.
      for (let i = 0; i < scale; i++) {
        store.insertPrebuiltReady(prebuilt(i, hexDigest(i)));
      }
      const targets = [
        ["zero", digest("a"), "not-managed", []],
        ["one", digest("b"), "qualified", [{ id: 1, tenant: "tenant-a" }]],
        ["two-foreign", digest("c"), "blocked:AMBIGUOUS_BUILD_IDENTITY",
          [{ id: 2, tenant: "tenant-a" }, { id: 3, tenant: "tenant-b" }]],
        ["three-platform", digest("d"), "blocked:AMBIGUOUS_BUILD_IDENTITY",
          [{ id: 4, tenant: "tenant-a" }, { id: 5, tenant: "tenant-a", platform: "linux/arm64" }, { id: 6, tenant: "tenant-a" }]],
        ["foreign-only", digest("e"), "blocked:AMBIGUOUS_BUILD_IDENTITY",
          [{ id: 7, tenant: "tenant-b" }]],
        ["managed-building", digest("f"), "pending:BUILD_NOT_QUALIFIED", []],
        // Prebuilt matching 'a' is not a Dockerfile-managed workload.
        ["matching-prebuilt", digest("a"), "not-managed", []],
      ] as const;
      for (const [, d, , records] of targets) {
        for (const item of records) {
          await persistManaged(store, item.id, item.tenant, d,
            ("platform" in item ? item.platform : "linux/amd64") as string);
        }
      }
      // A real persisted Dockerfile revision in a legal BUILDING state: the
      // Store's guarded replaceRevision validates both schema and immutable
      // publication identity, and the actual resolver must report pending.
      const pendingReady = await persistManaged(store, 8, "tenant-a", digest("f"));
      store.replaceRevision(RuntimeRevisionRecordSchema.parse({
        ...pendingReady, state: "BUILDING",
        publication: { complete:false, platform_verified:false, verified_at:null },
      }));
      // A real matching prebuilt READY row must stay NOT_MANAGED.
      const matchingPrebuilt = RuntimeRevisionRecordSchema.parse({
        ...prebuilt(scale + 1, digest("a")), repository: repo,
      });
      store.insertPrebuiltReady(matchingPrebuilt);
      const recordCount = store.listRevisions().length;
      expect(recordCount).toBe(scale + 9);
      const loading_ms = performance.now() - loadStart;
      const observations = [];
      for (const [name, target, expected] of targets) {
        let calls = 0;
        let parsed = 0;
        const tracked = {
          findOciRevisions: (image: string, manifestDigest: string) => {
            calls++;
            // Actual CQ04 indexed identity lookup. Do not benchmark legacy
            // full-scan listRevisions as if the resolver still invoked it.
            const records = store!.findOciRevisions(image, manifestDigest);
            parsed += records.length;
            return records;
          },
        };
        const invoke = () => resolveV06OciAssignment({
          store: tracked,
          ref: { image: repo, digest: target },
          jobTenant: "tenant-a",
          deploymentTenant: "tenant-a",
        });
        const forbidden = resolveV06OciAssignment({
          store: tracked,
          ref: { image: repo, digest: target },
          jobTenant: "tenant-b",
          deploymentTenant: "tenant-a",
        });
        expect(decision(forbidden)).toBe("blocked:DEPLOYMENT_TENANT_MISMATCH");
        expect(calls).toBe(0); // No Store read before deployment guard.
        // First-call is only "first invocation on this open process/Store"
        // (cold at this call site), NOT OS page-cache or fresh-process cold.
        const firstStart=performance.now();
        const first=invoke();
        const first_call_ms=performance.now()-firstStart;
        expect(decision(first)).toBe(expected);
        for (let warm = 0; warm < 5; warm++) invoke();
        const raw: number[] = [];
        for (let k = 0; k < 30; k++) {
          const start = performance.now();
          const actual = invoke();
          raw.push(performance.now() - start);
          expect(decision(actual)).toBe(expected);
        }
        const mem = process.memoryUsage();
        observations.push({
          scenario: name, expected_decision: expected, records: recordCount,
          calls, parsed_records: parsed, load_ms: Number(loading_ms.toFixed(3)),
          first_call_ms:Number(first_call_ms.toFixed(4)),
          first_call_kind:"PROCESS_FIRST_INVOCATION_AFTER_DB_LOAD_NOT_OS_COLD",
          warmup_count:5, warm_sample_count:30,
          heap_used_bytes: mem.heapUsed, rss_bytes: mem.rss, ...samples(raw),
        });
      }
      expect(observations).toHaveLength(7);
      // Bounded Store failure injection is applied only to the actual resolver,
      // not substituted for SqliteStore performance samples.
      let failures=0;
      const unavailable = resolveV06OciAssignment({
        store: {findOciRevisions: () => {failures++; throw new Error("CQ00 injected SQLite read failure");}},
        ref: {image:repo,digest:digest("b")},
        jobTenant:"tenant-a", deploymentTenant:"tenant-a",
      });
      expect(decision(unavailable)).toBe("unavailable:OCI_STORE_UNAVAILABLE");
      expect(failures).toBe(1);
      observations.push({scenario:"store-read-failure",expected_decision:decision(unavailable),
        injection:"BOUNDED_READ_FAILURE_NOT_TIMED_PRODUCT_STORE",calls:failures});
      // A=100 repeats the current *indexed* product resolver against a real
      // populated SqliteStore; repeated_parsed_rows counts matched limited
      // identity candidates, NOT all stored rows or heartbeat/reaper work.
      const aCount = Number(process.env["CQ00_ACQUIRING"] ?? 1);
      if (aCount !== 1 && aCount !== 100) throw Error("CQ00_ACQUIRING must be 1 or 100");
      let scanned=0;
      const cadenceStart=performance.now();
      for(let a=0;a<aCount;a++){
        const result=resolveV06OciAssignment({
          store: { findOciRevisions: (image: string, manifestDigest: string) => {
            const matched=store!.findOciRevisions(image,manifestDigest);
            scanned+=matched.length;
            return matched;
          } },
          ref:{image:repo,digest:digest("b")},jobTenant:"tenant-a",deploymentTenant:"tenant-a",
        });
        expect(result.kind).toBe("qualified");
      }
      const cadenceMs=performance.now()-cadenceStart;
      // Numeric results intentionally do not assert a performance threshold.
      // The final CQ11 comparison must use identical source contract,
      // runtime, fixture and profile; old CQ00 listRevisions runs are stale.
      console.log("CQ00_SQLITE_BASELINE " + JSON.stringify({
        schema: "runx/cq00/sqlite-baseline-v1", product_path: "real-SqliteStore",
        measured_resolver_read:"findOciRevisions(repository, manifestDigest) indexed LIMIT 2",
        legacy_listRevisions_samples:"NOT_COMPARABLE_DIFFERENT_CODE_PATH",
        load_path: "SqliteStore.insertPrebuiltReady+RuntimeRevisionService",
        scale, warm_samples_per_scenario:30, warmups:5,
        first_call_profile:"FIRST_INVOCATION_AFTER_LOAD_NOT_OS_COLD",
        observations,
        repeated_oci_resolver_calls:aCount,repeated_parsed_rows:scanned,
        repeated_elapsed_ms:Number(cadenceMs.toFixed(3)),
        real_heartbeat_reaper:"NOT_RUN_UNTIL_LOCAL_VALIDATOR",
        qualification: "OBSERVATION_ONLY_NOT_REAL_HOST_QUALIFICATION",
      }));
      // The actual SqliteStore already wrote this file-backed database.
      // Close its single-active connection BEFORE a separate read-only
      // EXPLAIN; do not create a second Store owner.
      store.close(); store=undefined;
      const inspect=new DatabaseSync(dbPath,{readOnly:true});
      try {
        const indexes=inspect.prepare(
          "SELECT name, sql FROM sqlite_master WHERE type='index' AND tbl_name='runtime_revisions' ORDER BY name",
        ).all();
        const plan=inspect.prepare(
          "EXPLAIN QUERY PLAN SELECT record_json FROM runtime_revisions WHERE json_extract(record_json, '$.source_kind') = 'dockerfile' AND json_extract(record_json, '$.repository') = ? AND json_extract(record_json, '$.manifest_digest') = ? LIMIT 2",
        ).all(repo, digest("b"));
        // Deterministic EXPLAIN oracle for the ACTUAL product identity lookup.
        // No CI timing threshold: index presence is a structural contract.
        expect(plan.some((row) =>
          String(row.detail).includes("idx_runtime_revision_oci_record_identity"),
        )).toBe(true);
        console.log("CQ00_SQLITE_QUERY_PLAN " + JSON.stringify({
          schema:"runx/cq00/query-plan-v1",
          actual_database:true, scale, indexes, query_plan:plan,
          optimization_verdict:"NOT_CLAIMED_BASELINE_ONLY",
        }));
      } finally {inspect.close();}
    } finally {
      store?.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
