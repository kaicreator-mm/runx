/**
 * CQ03A (#563) + T10 (#613) extraction oracles: the Store records/contract/
 * errors split and the T10 aggregate-repository split must be invisible to
 * every consumer.
 *
 * - Each error class has exactly ONE constructor definition (errors.ts);
 *   the sqlite.ts facade and the package index re-export the SAME binding,
 *   so `===` and instanceof hold across every pre-extraction import path.
 * - The Store interface remains the implemented contract of SqliteStore.
 * - T10: exactly ONE DatabaseSync handle and ONE Unit-of-Work/transaction
 *   authority own all SQL statements; repository modules route through the
 *   shared UoW, never import node:sqlite and never execute BEGIN/COMMIT/
 *   ROLLBACK themselves; the facade is a pure delegation surface.
 * - Cross-aggregate rollback and CAS-loser zero-mutation negatives hold on
 *   the split store (whole-operation atomicity preserved).
 */
import { mkdirSync, readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  EnvironmentOperationSchema,
  EnvironmentSchema,
  RuntimeConsumerReferenceSchema,
} from "@ecf/contracts";
import {
  EnvironmentStoreError,
  IncompatibleStoreSchemaError,
  ReuseCatalogStoreError,
  RuntimeRevisionStoreError,
  SqliteSingleActiveError,
  SqliteStore,
} from "../src/store/sqlite.ts";
import {
  EnvironmentStoreError as DirectEnvironmentStoreError,
  IncompatibleStoreSchemaError as DirectIncompatibleStoreSchemaError,
  ReuseCatalogStoreError as DirectReuseCatalogStoreError,
  RuntimeRevisionStoreError as DirectRuntimeRevisionStoreError,
  SqliteSingleActiveError as DirectSqliteSingleActiveError,
} from "../src/store/errors.ts";
import {
  IncompatibleStoreSchemaError as IndexIncompatibleStoreSchemaError,
  SqliteSingleActiveError as IndexSqliteSingleActiveError,
  SqliteStore as IndexSqliteStore,
} from "../src/index.ts";
import { RuntimeRevisionStoreError as RevisionsRuntimeRevisionStoreError } from "../src/runtime-revisions.ts";
import { makeNodeImage } from "./fakes.ts";
import { StoreUnitOfWork } from "../src/store/unit-of-work.ts";
import type { Store } from "../src/store/store-contract.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const STORE_DIR = join(HERE, "..", "src", "store");

function readStoreModule(name: string): string {
  return readFileSync(join(STORE_DIR, name), "utf8");
}

/** Statement executions that would start/end a SQLite transaction. */
const TX_STATEMENT = /(?:exec|prepare|run)\s*\(\s*[`'"]\s*(?:BEGIN|COMMIT|ROLLBACK)\b/;
const STORE_MODULES = readdirSync(STORE_DIR).filter((name) => name.endsWith(".ts"));

describe("CQ03A store extraction identity oracles", () => {
  it("each error class is one constructor shared by facade, errors.ts, index and service re-exports", () => {
    expect(EnvironmentStoreError).toBe(DirectEnvironmentStoreError);
    expect(IncompatibleStoreSchemaError).toBe(DirectIncompatibleStoreSchemaError);
    expect(ReuseCatalogStoreError).toBe(DirectReuseCatalogStoreError);
    expect(RuntimeRevisionStoreError).toBe(DirectRuntimeRevisionStoreError);
    expect(SqliteSingleActiveError).toBe(DirectSqliteSingleActiveError);
    expect(IndexIncompatibleStoreSchemaError).toBe(DirectIncompatibleStoreSchemaError);
    expect(IndexSqliteSingleActiveError).toBe(DirectSqliteSingleActiveError);
    expect(IndexSqliteStore).toBe(SqliteStore);
    expect(RevisionsRuntimeRevisionStoreError).toBe(DirectRuntimeRevisionStoreError);
  });

  it("instanceof holds across import paths and error payloads are unchanged", () => {
    const viaFacade = new EnvironmentStoreError("validation", "boom");
    expect(viaFacade).toBeInstanceOf(DirectEnvironmentStoreError);
    expect(viaFacade.code).toBe("validation");
    const viaDirect = new DirectSqliteSingleActiveError("db path", 5, "busy");
    expect(viaDirect).toBeInstanceOf(SqliteSingleActiveError);
    expect(viaDirect.sqliteErrcode).toBe(5);
    const schema = new IndexIncompatibleStoreSchemaError(9, 3);
    expect(schema).toBeInstanceOf(DirectIncompatibleStoreSchemaError);
    expect(schema.persistedVersion).toBe(9);
    expect(schema.supportedVersion).toBe(3);
    expect(schema.message).toBe("control-plane schema 9 is newer than supported 3");
  });

  it("SqliteStore still satisfies the Store contract and owns the database lifecycle", () => {
    const store: Store = new SqliteStore(":memory:");
    store.close();
  });
});

describe("T10 facade/repository/UoW identity oracles", () => {
  it("facade public method inventory is unchanged from the pre-split SqliteStore", () => {
    const expected = [
      "close",
      // v0.6 K01 product projections + SSH grants
      "getV06ProductRecord", "createV06ProductRecord", "compareAndSwapV06ProductRecord",
      "getV06SshAccessGrant", "getActiveV06SshAccessGrantByGatewayKey",
      "createV06SshAccessGrant", "transitionV06SshAccessGrant",
      // jobs aggregate
      "insertJob", "getJob", "getJobByIdempotencyKey", "listJobs", "listJobsByLease", "updateJob",
      "insertLog", "listLogs", "insertArtifact", "listArtifacts",
      "insertEvidence", "updateEvidence", "getEvidence", "listEvidenceForJob",
      // leases + ALLOC001 allocations
      "insertLease", "getLease", "listLeases", "findLiveLeaseByIdempotencyKey", "updateLease",
      // B02 #647: bounded keyset pages, terminal audit history, retention GC
      "listLeasesPage", "listLeaseHistoryPage", "archiveTerminalLeases",
      "claimAllocationIntent", "getAllocation", "findLiveAllocation", "findAllocationByAcquireEffect",
      "updateAllocation", "listLiveAllocations",
      // agents aggregate
      "upsertPoolNode", "getPoolNode", "listPoolNodes", "allocatePoolCapacity", "releasePoolCapacity",
      "upsertAgent", "getAgent", "listAgents", "findAgentByLease",
      "upsertNetworkUsage", "getNetworkUsageByLease", "getNetworkUsageByJob",
      "insertAssignment", "nextAssignment", "markAssignmentDelivered",
      "deleteAssignmentsForJob", "findAssignmentsForJob", "listAssignments",
      // registry snapshots
      "insertCatalog", "getLatestCatalog",
      "getNodeImageRegistrySnapshot", "seedNodeImageRegistry",
      "registerNodeImageRevision", "activateNodeImageRevision",
      // woodpecker
      "insertWoodpeckerLease", "getWoodpeckerLease", "listWoodpeckerLeases",
      // B02 #647: bounded hot-path agent-name lookup (never a full side-table map)
      "getAgentNamesByLease",
      // break-glass
      "createBreakGlassIntent", "claimBreakGlassOperation", "getBreakGlassByOperation",
      "findLiveBreakGlassByTarget", "listBreakGlassByTarget", "updateBreakGlassObservedAllocation",
      "updateBreakGlassState", "reactivateBreakGlassAfterRacedRelease", "listNonterminalBreakGlass",
      // enforcement bindings
      "upsertEnforcementBinding", "getEnforcementBinding", "findLiveEnforcementBinding",
      "listLiveEnforcementBindings", "transitionEnforcementBinding", "markLeaseEnforcementBindingsStale",
      // runtime revisions + K01 successor admission
      "claimBuildOperation", "transitionBuildOperation", "getBuildOperation", "listRecoverableBuildOperations",
      "commitReady", "insertPrebuiltReady", "getRevision", "listRevisions", "findOciRevisions",
      "replaceRevision", "getJobRevisionBinding", "claimJobWithReference",
      "addConsumerReference", "removeConsumerReference", "listConsumerReferences",
      // environments + checkpoints + release/resume
      "claimEnvironmentCreate", "getEnvironment", "listEnvironments",
      "getEnvironmentOperation", "getEnvironmentOperationByIdempotencyKey", "getEnvironmentOperationToken",
      "getEnvironmentOwner", "claimEnvironmentOperation", "recordEnvironmentAllocation",
      "advanceEnvironmentOperation", "commitEnvironmentReady", "admitEnvironmentExecution",
      "recordEnvironmentExecutionOutcome", "finalizeEnvironmentDelete",
      "recordEnvironmentPlacementRejection", "listEnvironmentPlacementRejections", "listEnvironmentHistory",
      "claimCheckpointSave", "publishCheckpoint", "failCheckpointSave", "getCheckpoint",
      "claimEnvironmentRelease", "publishEnvironmentReleaseCheckpoint", "recordEnvironmentReleaseEffect",
      "commitEnvironmentRelease", "restoreEnvironmentReleaseReady",
      "claimEnvironmentResume", "commitEnvironmentResumeReady", "failEnvironmentResume",
      "listNonTerminalEnvironmentOperations",
      // reuse catalog
      "claimReuseCatalogPublication", "getReuseCatalogRecord", "transitionReuseCatalog",
      "listUnfinishedReuseCatalog", "listReuseCatalogPublications",
      // M03 #657: resource-operation journal facade surface (Owner-authorized oracle co-change, #751)
      "claimResourceOperation", "getResourceOperation", "getResourceOperationByRequestKey",
      "transitionResourceOperation", "listResourceOperations",
      "listRecoverableResourceOperations", "publishImageReadyOperation",
      // #819 support JIT supplement (#819@6724264222): kind-specific agent_task terminal facade
      "publishAgentTaskSuccess",
      "updateResourceOperationOutput",
    ];
    const actual = Object.getOwnPropertyNames(SqliteStore.prototype)
      .filter((name) => name !== "constructor")
      .sort();
    expect(actual).toEqual([...expected].sort());
    const store: Store = new SqliteStore(":memory:");
    try {
      for (const name of expected) {
        if (name === "close") continue;
        expect(typeof (store as unknown as Record<string, unknown>)[name], name).toBe("function");
      }
    } finally {
      store.close();
    }
  });

  it("source guard: only unit-of-work.ts owns the handle and transaction statements", () => {
    for (const name of STORE_MODULES) {
      const source = readStoreModule(name);
      if (name === "unit-of-work.ts") {
        // The single authority: imports DatabaseSync and executes the
        // transaction statements (BEGIN/BEGIN IMMEDIATE/COMMIT/ROLLBACK).
        expect(source, name).toContain('from "node:sqlite"');
        expect(TX_STATEMENT.test(source), name).toBe(true);
        continue;
      }
      if (name === "migrations.ts" || name === "schema.ts") {
        // Pre-existing support modules: migrations RECEIVE the UoW's handle as
        // a parameter (migration.up(db)) — they never construct one.
        expect(source, name).not.toMatch(/new DatabaseSync/);
        expect(TX_STATEMENT.test(source), name).toBe(false);
        continue;
      }
      // Every repository module and the compatibility facade: no handle
      // construction, no node:sqlite import, no executed transaction
      // statement — all statements route through the shared StoreUnitOfWork.
      expect(source, name).not.toMatch(/new DatabaseSync/);
      expect(source, name).not.toContain('from "node:sqlite"');
      expect(TX_STATEMENT.test(source), name).toBe(false);
    }
    // Every repository constructor receives the shared Unit of Work.
    for (const name of STORE_MODULES) {
      if (!name.endsWith("-repository.ts")) continue;
      const source = readStoreModule(name);
      expect(source).toMatch(/constructor\(uow: StoreUnitOfWork/);
    }
  });

  it("store construction acquires the single-active lock before readiness and the same handle is closed", () => {
    // File-backed construction keeps the pre-split admission order (single-
    // active lock first, then schema/readiness) and the close path is the
    // Unit of Work's: a second opener on the same file fails closed with the
    // typed single-active error, and close() releases the same handle so a
    // subsequent opener succeeds.
    const dir = join(process.env.TEMP ?? process.env.TMPDIR ?? "/tmp", `ecf-t10-identity-${process.pid}-${Date.now()}`);
    mkdirSync(dir, { recursive: true });
    const path = join(dir, "identity.db");
    const owner = new SqliteStore(path);
    try {
      expect(() => new SqliteStore(path)).toThrow(SqliteSingleActiveError);
      expect(() => new SqliteStore(path)).toThrow(DirectSqliteSingleActiveError);
    } finally {
      owner.close();
    }
    // Same handle released by close(): a new single-active owner can start.
    const reopened = new SqliteStore(path);
    reopened.close();
  });
});

describe("T10 cross-aggregate rollback / CAS-loser zero-mutation negatives", () => {
  const NOW = "2026-10-05T08:00:00Z";

  it("environment CREATE against a non-visible revision mutates nothing across aggregates", () => {
    const store = new SqliteStore(":memory:");
    try {
      // The revision the environment requests has no durable row: the
      // visibility guard must fail before any durable write.
      const absent = `rev-t10-absent-${Math.random().toString(36).slice(2, 10)}`;
      const environment = EnvironmentSchema.parse({
        env_id: "env-t10-1", tenant: "tenant-t10", revision_id: absent,
        workspace_contract: { root: "/workspace/env", contract_version: "0.4.0-chk001-r1" },
        compute: { cpu: 2, memory_gib: 4, max_seconds: 1800 },
        network: {}, state: "CREATING", generation: 1, state_version: 0,
        current_owner_id: null, current_checkpoint_id: null,
        next_checkpoint_revision: 1, active_operation_id: null, deleted_at: null,
      });
      const operation = EnvironmentOperationSchema.parse({
        op_id: "op-t10-1", env_id: environment.env_id,
        expected_generation: environment.generation, expected_state_version: environment.state_version,
        kind: "CREATE", idempotency_key: "create-env-t10-1", input_hash: `sha256:${"1".repeat(64)}`,
        phase: "ADMITTED",
      });
      const consumerReference = RuntimeConsumerReferenceSchema.parse({
        tenant: environment.tenant, revision_id: absent,
        consumer_kind: "environment", consumer_id: environment.env_id,
      });
      let thrown: unknown;
      try {
        store.claimEnvironmentCreate({ environment, operation, operationToken: "tok-t10-1", consumerReference, createdAt: NOW });
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(EnvironmentStoreError);
      expect(thrown).toBeInstanceOf(DirectEnvironmentStoreError);
      // Cross-aggregate zero mutation: no environment row, no operation row,
      // and no runtime consumer reference was written.
      expect(store.getEnvironment("env-t10-1")).toBeUndefined();
      expect(store.getEnvironmentOperation("op-t10-1")).toBeUndefined();
      expect(store.getEnvironmentOperationByIdempotencyKey("env-t10-1", "create-env-t10-1")).toBeUndefined();
      expect(store.listConsumerReferences("tenant-t10", absent)).toEqual([]);
      expect(store.listEnvironments("tenant-t10", 10)).toEqual([]);
    } finally {
      store.close();
    }
  });

  it("node-image seed rollback leaves zero durable rows on conflicting payloads (cross-table rollback)", () => {
    const store = new SqliteStore(":memory:");
    try {
      const revision = makeNodeImage({ revision_id: "img-t10-1", created_at: NOW });
      const conflicting = makeNodeImage({
        revision_id: "img-t10-1",
        created_at: NOW,
        images: [{ provider: "aliyun", region: "cn-other", image_id: "m-conflicting" }],
      });
      expect(() =>
        store.seedNodeImageRegistry([revision, conflicting], null, NOW),
      ).toThrow(/conflicting payloads/);
      // Whole-operation rollback: neither the singleton state row nor any
      // revision row survived the failed BEGIN…ROLLBACK.
      const snapshot = store.getNodeImageRegistrySnapshot();
      expect(snapshot.initialized).toBe(false);
      expect(snapshot.revisions).toEqual([]);
      expect(snapshot.activeRevisionId).toBeNull();
    } finally {
      store.close();
    }
  });

  it("break-glass claim with a drifted region is a CAS loser with zero mutation", () => {
    const store = new SqliteStore(":memory:");
    try {
      const first = store.claimBreakGlassOperation({
        deployment: "dep-t10", provider: "prov-t10", leaseId: "lease-t10",
        instanceId: "i-t10", region: "r1", sshPort: 22, sourceCidr: "203.0.113.0/24",
        operationIdForGeneration: (generation: number) => `bg-t10-gen-${generation}`,
        createdAt: NOW,
      });
      expect(first.state).toBe("requested");
      expect(() =>
        store.claimBreakGlassOperation({
          deployment: "dep-t10", provider: "prov-t10", leaseId: "lease-t10",
          instanceId: "i-t10", region: "r2", sshPort: 22, sourceCidr: "203.0.113.0/24",
          operationIdForGeneration: (generation: number) => `bg-t10-gen-${generation}`,
          createdAt: NOW,
        }),
      ).toThrow(/region/);
      // Zero mutation: exactly one durable record, still the original region.
      const all = store.listBreakGlassByTarget("dep-t10", "prov-t10", "lease-t10", "i-t10");
      expect(all).toHaveLength(1);
      expect(all[0]?.operation_id).toBe(first.operation_id);
      expect(all[0]?.region).toBe("r1");
    } finally {
      store.close();
    }
  });

  it("v0.6 product-record CAS loser mutates zero rows (revision unchanged)", () => {
    const store = new SqliteStore(":memory:");
    try {
      const created = store.createV06ProductRecord({
        effective_tenant: "tenant-t10", record_kind: "service", record_id: "svc-t10-1",
        state: "ACTIVE", payload: { image_ref: "img/svc:1" },
        create_request_key: "req-t10-1", created_at: NOW, updated_at: NOW,
      });
      expect(created.revision).toBe(1);
      expect(() =>
        store.compareAndSwapV06ProductRecord({
          effective_tenant: "tenant-t10", record_kind: "service", record_id: "svc-t10-1",
          expected_revision: 42, next_state: "ACTIVE", next_payload: { image_ref: "img/svc:2" },
          updated_at: NOW,
        }),
      ).toThrow(/revision conflict/);
      const after = store.getV06ProductRecord({
        effective_tenant: "tenant-t10", record_kind: "service", record_id: "svc-t10-1",
      });
      expect(after?.revision).toBe(1);
      expect(after?.state).toBe("ACTIVE");
      expect(after?.payload).toEqual({ image_ref: "img/svc:1" });
    } finally {
      store.close();
    }
  });

  it("live foreign reuse-catalog publication claim loses the CAS with zero mutation", () => {
    const store = new SqliteStore(":memory:");
    try {
      const record = {
        fingerprint: `sha256:${"f".repeat(64)}`,
        canonical_json: "{\"name\":\"obj-t10\"}",
        ecosystem: "npm", object_kind: "package", sharing_scope: "tenant_private",
        tenant_id: "tenant-t10", authority_id: "auth-t10", size_bytes: 10,
        state: "FETCHING", verified: false, verification: null, admission: null,
        body_ref: null, publication_epoch: 1, staging_token: "stage-t10-a",
        rejection_code: null, reason: null, evicted_bytes: null, eviction_reason: null,
        created_at: NOW, updated_at: NOW, available_at: null,
      };
      const first = store.claimReuseCatalogPublication({
        record: record as never, stagingToken: "stage-t10-a", now: NOW,
      });
      expect(first.kind).toBe("created");
      expect(() =>
        store.claimReuseCatalogPublication({
          record: { ...record, staging_token: "stage-t10-b" } as never,
          stagingToken: "stage-t10-b", now: NOW,
        }),
      ).toThrow(/already owns this reuse catalog identity/);
      const after = store.getReuseCatalogRecord(record.fingerprint);
      expect(after?.state).toBe("FETCHING");
      expect(after?.publication_epoch).toBe(1);
      expect(after?.staging_token).toBe("stage-t10-a");
      expect(store.listReuseCatalogPublications(record.fingerprint)).toHaveLength(1);
    } finally {
      store.close();
    }
  });
});

describe("T06 bounded listLogs contract preserved on the split store", () => {
  it("default limit 200, explicit limit clamped to 1000, afterSeq pages contiguously", () => {
    const store = new SqliteStore(":memory:");
    try {
      store.insertJob({
        job_id: "job-logs-t10",
        spec: {
          job: { idempotency_key: "logs-t10", tenant: "t", source: "direct" },
          compute: { cpu: 1, memory_gib: 1, max_seconds: 60 },
          runtime: { image: "img", digest: "d" },
          storage: {},
          network: {},
          execution: { command: ["true"] },
        } as never,
        state: "Queued", attempt: 1, lease_id: null, placement_id: null, cancel_requested: false,
        created_at: "2026-10-05T08:00:00Z", updated_at: "2026-10-05T08:00:00Z",
        queued_at: null, started_at: null, finished_at: null, result: null, last_error: null, not_before: null,
      });
      for (let seq = 1; seq <= 1200; seq++) {
        expect(store.insertLog({ job_id: "job-logs-t10", seq, stream: "stdout", text: `line ${seq}`, at: "2026-10-05T08:00:00Z" })).toBe(true);
      }
      const defaultPage = store.listLogs("job-logs-t10");
      expect(defaultPage).toHaveLength(200);
      expect(defaultPage[0]?.seq).toBe(1);
      expect(defaultPage[199]?.seq).toBe(200);
      const clamped = store.listLogs("job-logs-t10", undefined, 5000);
      expect(clamped).toHaveLength(1000);
      // afterSeq pagination is contiguous and strictly ascending.
      let cursor = 0;
      let pages = 0;
      const seen: number[] = [];
      while (pages < 20) {
        const page = store.listLogs("job-logs-t10", cursor === 0 ? undefined : cursor, 250);
        if (page.length === 0) break;
        for (const entry of page) {
          expect(entry.seq).toBeGreaterThan(cursor);
          seen.push(entry.seq);
          cursor = entry.seq;
        }
        pages++;
      }
      expect(seen).toHaveLength(1200);
      expect(seen[0]).toBe(1);
      expect(seen[1199]).toBe(1200);
      for (let i = 1; i < seen.length; i++) expect(seen[i]).toBe((seen[i - 1] ?? 0) + 1);
    } finally {
      store.close();
    }
  });
});
