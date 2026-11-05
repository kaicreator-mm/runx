/**
 * ENV002 local S1 store-step tests (dispatch v0.4-ENV002-B1, AC3).
 *
 * Direct-construction adversarial coverage for every Store-level ENV002-DC-*
 * case in the bound Execution Pack TEST_MATRIX, plus file-backed open/reopen
 * proof that the ENV002 schema additions are idempotent and that pre-ENV002
 * (v0.3 + RT003) rows are migrated additively and untouched. Service-level
 * P/N coverage (environments.ts) is written by the Web Builder in step 2.
 *
 * File-backed suites run only under RUNX_ENV002_FILE_SQLITE=1; each describe
 * owns a private temp directory and removes it after the run.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  EnvironmentExecutionSchema,
  EnvironmentOperationSchema,
  EnvironmentSchema,
  ManifestDigestSchema,
  ManifestMediaTypeSchema,
  RuntimeConsumerReferenceSchema,
  RuntimeOwnerSchema,
  RuntimeRevisionRecordSchema,
  admitEnvironmentOperation,
} from "@ecf/contracts";
import type {
  Environment,
  EnvironmentExecution,
  EnvironmentOperation,
  RuntimeOwner,
  Timestamp,
} from "@ecf/contracts";
import {
  ENV002_SCHEMA_VERSION,
  EnvironmentStoreError,
  IncompatibleStoreSchemaError,
  SqliteStore,
} from "../src/store/sqlite.ts";
import type {
  EnvironmentCreateClaimInput,
  EnvironmentFence,
  EnvironmentReadyFacts,
  JobRecord,
} from "../src/store/sqlite.ts";
import { makeSpec } from "./fakes.ts";

const NOW: Timestamp = "2026-10-03T08:00:00Z";
const TENANT = "tenant-env";
const OTHER_TENANT = "tenant-other";
const DIGEST = ManifestDigestSchema.parse(`sha256:${"c".repeat(64)}`);
const OTHER_DIGEST = ManifestDigestSchema.parse(`sha256:${"d".repeat(64)}`);
const MEDIA = ManifestMediaTypeSchema.parse("application/vnd.oci.image.manifest.v1+json");
const FILE_SQLITE_ENABLED = process.env.RUNX_ENV002_FILE_SQLITE === "1";

let seq = 0;
function nextId(prefix: string): string {
  seq += 1;
  return `${prefix}-${seq.toString(36).padStart(4, "0")}`;
}

// ---------------------------------------------------------------------------
// Frozen-record fixtures (ENV001/RT003/ALLOC001 exports only)
// ---------------------------------------------------------------------------

function makeRevision(tenant: string = TENANT) {
  return RuntimeRevisionRecordSchema.parse({
    contract_version: "0.4.0-rt001-r1",
    revision_id: nextId("rev"),
    tenant,
    source_kind: "prebuilt",
    prebuilt_index: "index-linux-amd64",
    platform: "linux/amd64",
    repository: "registry.example.test/runx/runtime",
    manifest_digest: DIGEST,
    manifest_media_type: MEDIA,
    state: "READY",
    publication: { complete: true, platform_verified: true, verified_at: NOW },
    created_at: NOW,
  });
}

function makeEnvironment(revisionId: string, overrides: Partial<Environment> = {}): Environment {
  return EnvironmentSchema.parse({
    env_id: nextId("env"),
    tenant: TENANT,
    revision_id: revisionId,
    workspace_contract: { root: "/workspace/env", contract_version: "0.4.0-chk001-r1" },
    compute: { cpu: 2, memory_gib: 4, max_seconds: 1800 },
    network: {},
    state: "CREATING",
    generation: 1,
    state_version: 0,
    current_owner_id: null,
    current_checkpoint_id: null,
    next_checkpoint_revision: 1,
    active_operation_id: null,
    deleted_at: null,
    ...overrides,
  });
}

function makeCreateOperation(env: Environment): EnvironmentOperation {
  return EnvironmentOperationSchema.parse({
    op_id: nextId("op"),
    env_id: env.env_id,
    expected_generation: env.generation,
    expected_state_version: env.state_version,
    kind: "CREATE",
    idempotency_key: `create-${env.env_id}`,
    input_hash: `sha256:${"1".repeat(64)}`,
    phase: "ADMITTED",
  });
}

function makeReference(env: Environment) {
  return RuntimeConsumerReferenceSchema.parse({
    tenant: env.tenant,
    revision_id: env.revision_id,
    consumer_kind: "environment",
    consumer_id: env.env_id,
  });
}

function makeClaim(
  env: Environment,
  operation: EnvironmentOperation,
  token = `tok-${operation.op_id}`,
): EnvironmentCreateClaimInput {
  return { environment: env, operation, operationToken: token, consumerReference: makeReference(env), createdAt: NOW };
}

function makeOwner(env: Environment, ownerId = nextId("own")): RuntimeOwner {
  return RuntimeOwnerSchema.parse({
    owner_id: ownerId,
    env_id: env.env_id,
    generation: env.generation,
    allocation: { kind: "fixed_pool", allocation_id: `pool-${ownerId}` },
    node_id: "node-env-1",
    agent_incarnation_id: "agent-inc-1",
    materialization_id: `mat-${ownerId}`,
    actual_digest: DIGEST,
    workspace_instance: `ws-${ownerId}`,
    capability_id: "env-cap-1",
    enforcer_id: "enforcer-1",
    ended_at: null,
  });
}

function makeExecution(env: Environment, ownerId: string, opId: string): EnvironmentExecution {
  return EnvironmentExecutionSchema.parse({
    execution_id: nextId("exec"),
    env_id: env.env_id,
    owner_id: ownerId,
    generation: env.generation,
    agent_incarnation_id: "agent-inc-1",
    op_id: opId,
    spec: { command: ["pnpm", "test"], timeout_seconds: 900 },
    status: "ACCEPTED",
  });
}

// ---------------------------------------------------------------------------
// Flow helpers
// ---------------------------------------------------------------------------

function seedRevision(store: SqliteStore, tenant: string = TENANT) {
  const record = makeRevision(tenant);
  store.insertPrebuiltReady(record);
  return record;
}

function seedAllocation(store: SqliteStore, envId: string, generation: number, ownerId: string): string {
  const allocationId = `pool-${ownerId}`;
  store.claimAllocationIntent({
    allocation_id: allocationId,
    consumer_kind: "environment",
    consumer_id: envId,
    generation,
    owner_id: ownerId,
    acquire_effect_key: `effect-${allocationId}`,
    input_hash: `sha256:${"2".repeat(64)}`,
    resource_kind: "fixed_pool",
    node_id: "node-env-1",
    cpu: 2,
    memory_gib: 4,
    lease_id: null,
    lease_epoch: null,
    state: "live",
    release_effect_key: null,
    release_outcome: null,
    last_error: null,
    created_at: NOW,
    updated_at: NOW,
  });
  return allocationId;
}

function createTracked(store: SqliteStore, tenant: string = TENANT) {
  const revision = seedRevision(store, tenant);
  const env = makeEnvironment(revision.revision_id);
  const operation = makeCreateOperation(env);
  const token = `tok-${operation.op_id}`;
  const claim = store.claimEnvironmentCreate(makeClaim(env, operation, token));
  if (claim.kind !== "created") throw new Error("fixture create did not converge");
  return { env: claim.environment, operation: claim.operation, token, revision };
}

function recordAllocationObserved(store: SqliteStore, env: Environment, opId: string, token: string, ownerId: string) {
  const allocationId = seedAllocation(store, env.env_id, env.generation, ownerId);
  store.recordEnvironmentAllocation({
    fence: {
      envId: env.env_id,
      opId,
      operationToken: token,
      generation: env.generation,
      ownerId,
      stateVersion: env.state_version,
    },
    allocationId,
    effectId: `effect-${allocationId}`,
    updatedAt: NOW,
  });
  return allocationId;
}

function readyEnvironment(store: SqliteStore) {
  const created = createTracked(store);
  const owner = makeOwner(created.env);
  const allocationId = recordAllocationObserved(
    store,
    created.env,
    created.operation.op_id,
    created.token,
    owner.owner_id,
  );
  const facts: EnvironmentReadyFacts = {
    owner,
    revisionId: created.env.revision_id,
    actualDigest: DIGEST,
    rootMaterialized: true,
    enforcerReady: true,
  };
  const ready = store.commitEnvironmentReady({
    fence: {
      envId: created.env.env_id,
      opId: created.operation.op_id,
      operationToken: created.token,
      generation: created.env.generation,
      ownerId: null,
      stateVersion: created.env.state_version,
    },
    facts,
    updatedAt: NOW,
  });
  return { ...created, ready, owner, allocationId };
}

function claimOperation(
  store: SqliteStore,
  envId: string,
  kind: "EXECUTE" | "SAVE" | "RELEASE" | "RESUME" | "DELETE",
) {
  const current = store.getEnvironment(envId) as Environment;
  const operation = EnvironmentOperationSchema.parse({
    op_id: nextId("op"),
    env_id: envId,
    expected_generation: current.generation,
    expected_state_version: current.state_version,
    kind,
    idempotency_key: `${kind.toLowerCase()}-${nextId("k")}`,
    input_hash: `sha256:${"3".repeat(64)}`,
    phase: "ADMITTED",
  });
  const token = `tok-${operation.op_id}`;
  const claimed = store.claimEnvironmentOperation({
    environment: current,
    operation,
    operationToken: token,
    admittedByEnv001: true,
    createdAt: NOW,
  });
  return { operation: claimed, token };
}

function envErrorCode(fn: () => unknown): string {
  try {
    fn();
  } catch (err) {
    if (err instanceof EnvironmentStoreError) return err.code;
    throw err;
  }
  throw new Error("expected the Store call to throw EnvironmentStoreError");
}

/** Pre-ENV002 (v0.3 + RT003 merged) public-safe DDL subset: no ENV002 tables. */
const LEGACY_V03_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS jobs (
  id              TEXT PRIMARY KEY,
  tenant          TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  state           TEXT NOT NULL DEFAULT 'Queued',
  attempt         INTEGER NOT NULL DEFAULT 1,
  lease_id        TEXT,
  placement_id    TEXT,
  cancel_requested INTEGER NOT NULL DEFAULT 0,
  spec_json       TEXT NOT NULL,
  result_json     TEXT,
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL,
  queued_at       TEXT,
  started_at      TEXT,
  finished_at     TEXT,
  last_error      TEXT,
  not_before      TEXT,
  UNIQUE (tenant, idempotency_key)
);
CREATE TABLE IF NOT EXISTS leases (
  lease_id        TEXT PRIMARY KEY,
  tenant          TEXT NOT NULL DEFAULT 'default',
  epoch           INTEGER NOT NULL DEFAULT 1,
  provider        TEXT NOT NULL,
  account         TEXT NOT NULL DEFAULT '',
  resource_class  TEXT NOT NULL DEFAULT 'elastic',
  resource_id     TEXT,
  region          TEXT,
  zone            TEXT,
  isolation       TEXT NOT NULL DEFAULT 'vm',
  enforcement     TEXT NOT NULL DEFAULT 'both',
  billing         TEXT NOT NULL DEFAULT 'spot',
  state           TEXT NOT NULL DEFAULT 'Requested',
  expires_at      TEXT NOT NULL,
  idle_until      TEXT,
  interruptible   INTEGER NOT NULL DEFAULT 1,
  idempotency_key TEXT NOT NULL,
  ttl_seconds     INTEGER NOT NULL DEFAULT 3600,
  node_image_json TEXT,
  offer_json      TEXT,
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL,
  last_error      TEXT,
  deployment      TEXT NOT NULL DEFAULT '',
  purpose         TEXT NOT NULL DEFAULT 'job'
);
CREATE TABLE IF NOT EXISTS assignments (
  lease_id  TEXT NOT NULL,
  job_id    TEXT NOT NULL,
  issued_at TEXT NOT NULL,
  delivered INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (lease_id, job_id)
);
CREATE TABLE IF NOT EXISTS runtime_revisions (
  revision_id     TEXT PRIMARY KEY,
  tenant          TEXT NOT NULL,
  state           TEXT NOT NULL,
  source_kind     TEXT NOT NULL,
  source_id       TEXT,
  build_id        TEXT,
  prebuilt_index  TEXT,
  repository      TEXT NOT NULL,
  manifest_digest TEXT NOT NULL,
  platform        TEXT NOT NULL,
  record_json     TEXT NOT NULL,
  created_at      TEXT NOT NULL,
  CHECK (state = 'READY'),
  CHECK (source_kind IN ('dockerfile','prebuilt'))
);
CREATE TABLE IF NOT EXISTS runtime_consumer_references (
  tenant        TEXT NOT NULL,
  revision_id   TEXT NOT NULL,
  consumer_kind TEXT NOT NULL,
  consumer_id   TEXT NOT NULL,
  certainty     TEXT NOT NULL DEFAULT 'retained',
  created_at    TEXT NOT NULL,
  PRIMARY KEY (tenant, revision_id, consumer_kind, consumer_id),
  CHECK (consumer_kind IN ('job','environment')),
  CHECK (certainty IN ('retained','uncertain'))
);
`;

// ---------------------------------------------------------------------------
// Store-level lifecycle + adversarial cases (:memory:)
// ---------------------------------------------------------------------------

describe("ENV002 Store — environment lifecycle (S1)", () => {
  let store: SqliteStore;
  beforeEach(() => {
    store = new SqliteStore();
  });
  afterEach(() => {
    store.close();
  });

  it("ENV002-P1: create tracks a CREATING environment with its CREATE op, environment consumer reference and no Job row", () => {
    const revision = seedRevision(store);
    const env = makeEnvironment(revision.revision_id);
    const operation = makeCreateOperation(env);

    const claim = store.claimEnvironmentCreate(makeClaim(env, operation));
    expect(claim.kind).toBe("created");
    if (claim.kind !== "created") return;
    expect(claim.environment.state).toBe("CREATING");
    expect(claim.operation.kind).toBe("CREATE");
    expect(claim.operation.phase).toBe("ADMITTED");
    expect(claim.environment.active_operation_id).toBe(claim.operation.op_id);

    const refs = store.listConsumerReferences(TENANT, revision.revision_id);
    expect(refs).toHaveLength(1);
    expect(refs[0]?.reference.consumer_kind).toBe("environment");
    expect(refs[0]?.reference.consumer_id).toBe(env.env_id);
    expect(store.listEnvironments(TENANT, 10).map((e) => e.env_id)).toEqual([env.env_id]);
    // MUST_NOT_FAKE_JOB: the Environment lane never touches the Job ledger.
    expect(store.listJobs()).toHaveLength(0);
  });

  it("ENV002-P3 + ENV002-N2: same key same input replays one operation; same key different input conflicts", () => {
    const revision = seedRevision(store);
    const env = makeEnvironment(revision.revision_id);
    const operation = makeCreateOperation(env);

    const first = store.claimEnvironmentCreate(makeClaim(env, operation));
    const replay = store.claimEnvironmentCreate(makeClaim(env, operation));
    expect(first.kind).toBe("created");
    expect(replay.kind).toBe("replay");
    if (first.kind === "created" && replay.kind === "replay") {
      expect(replay.operation.op_id).toBe(first.operation.op_id);
      expect(replay.environment.env_id).toBe(env.env_id);
    }

    const conflicting = EnvironmentOperationSchema.parse({
      ...operation,
      op_id: nextId("op"),
      input_hash: `sha256:${"9".repeat(64)}`,
    });
    expect(envErrorCode(() => store.claimEnvironmentCreate(makeClaim(env, conflicting)))).toBe("conflict");
    expect(store.listEnvironmentHistory(env.env_id, 10).operations).toHaveLength(1);
  });

  it("ENV002-N7: absent or cross-tenant revisions reject before any durable Environment/reference/effect row", () => {
    const missing = makeEnvironment("rev-missing");
    expect(envErrorCode(() => store.claimEnvironmentCreate(makeClaim(missing, makeCreateOperation(missing))))).toBe(
      "not_found",
    );
    expect(store.getEnvironment(missing.env_id)).toBeUndefined();

    const foreign = seedRevision(store, OTHER_TENANT);
    const env = makeEnvironment(foreign.revision_id);
    expect(envErrorCode(() => store.claimEnvironmentCreate(makeClaim(env, makeCreateOperation(env))))).toBe(
      "not_found",
    );
    expect(store.getEnvironment(env.env_id)).toBeUndefined();
    expect(store.listConsumerReferences(TENANT, foreign.revision_id)).toHaveLength(0);
    expect(store.listJobs()).toHaveLength(0);
  });

  it("ENV002-P2: commitEnvironmentReady with the full four-fact input commits READY plus exactly one live owner", () => {
    const flow = readyEnvironment(store);
    expect(flow.ready.state).toBe("READY");
    expect(flow.ready.state_version).toBe(1);
    expect(flow.ready.current_owner_id).toBe(flow.owner.owner_id);
    expect(flow.ready.active_operation_id).toBeNull();
    expect(store.getEnvironmentOperation(flow.operation.op_id)?.phase).toBe("COMPLETED");
  });

  it("ENV002-DC-K5: READY facts are positive-only — false/omitted/absent-owner/mismatched-digest variants all fail closed", () => {
    const created = createTracked(store);
    const owner = makeOwner(created.env);
    recordAllocationObserved(store, created.env, created.operation.op_id, created.token, owner.owner_id);
    const fence: EnvironmentFence = {
      envId: created.env.env_id,
      opId: created.operation.op_id,
      operationToken: created.token,
      generation: created.env.generation,
      ownerId: null,
      stateVersion: created.env.state_version,
    };
    const base = { owner, revisionId: created.env.revision_id, actualDigest: DIGEST };

    for (const missing of [
      { rootMaterialized: undefined, enforcerReady: true },
      { rootMaterialized: true, enforcerReady: false },
      { rootMaterialized: null, enforcerReady: true },
      { rootMaterialized: true, enforcerReady: null },
    ]) {
      const facts = { ...base, ...missing } as unknown as EnvironmentReadyFacts;
      expect(envErrorCode(() => store.commitEnvironmentReady({ fence, facts, updatedAt: NOW }))).toBe("validation");
    }

    // Compile-time proof: rootMaterialized:false is not representable.
    {
      // @ts-expect-error ENV002-K5: rootMaterialized cannot be false on success input
      const facts: EnvironmentReadyFacts = { ...base, rootMaterialized: false, enforcerReady: true };
      expect(envErrorCode(() => store.commitEnvironmentReady({ fence, facts, updatedAt: NOW }))).toBe("validation");
    }
    // Runtime-forced casts fail closed inside the transaction.
    {
      const facts = { ...base, rootMaterialized: false, enforcerReady: true } as unknown as EnvironmentReadyFacts;
      expect(envErrorCode(() => store.commitEnvironmentReady({ fence, facts, updatedAt: NOW }))).toBe("validation");
    }
    {
      const facts = { ...base, rootMaterialized: true, enforcerReady: undefined } as unknown as EnvironmentReadyFacts;
      expect(envErrorCode(() => store.commitEnvironmentReady({ fence, facts, updatedAt: NOW }))).toBe("validation");
    }
    {
      const facts = { ...base, rootMaterialized: true, enforcerReady: true, owner: undefined } as unknown as EnvironmentReadyFacts;
      expect(() => store.commitEnvironmentReady({ fence, facts, updatedAt: NOW })).toThrow();
    }
    {
      const facts: EnvironmentReadyFacts = { ...base, actualDigest: OTHER_DIGEST, rootMaterialized: true, enforcerReady: true };
      expect(envErrorCode(() => store.commitEnvironmentReady({ fence, facts, updatedAt: NOW }))).toBe("conflict");
    }
    {
      const driftedOwner = { ...owner, actual_digest: OTHER_DIGEST } as RuntimeOwner;
      const facts: EnvironmentReadyFacts = { ...base, owner: driftedOwner, rootMaterialized: true, enforcerReady: true };
      expect(envErrorCode(() => store.commitEnvironmentReady({ fence, facts, updatedAt: NOW }))).toBe("validation");
    }
    {
      const facts: EnvironmentReadyFacts = { ...base, revisionId: "rev-other", rootMaterialized: true, enforcerReady: true };
      expect(envErrorCode(() => store.commitEnvironmentReady({ fence, facts, updatedAt: NOW }))).toBe("validation");
    }
    // Every rejection above happened before any write: the environment is
    // still CREATING and the corrected input commits.
    expect(store.getEnvironment(created.env.env_id)?.state).toBe("CREATING");
    const ready = store.commitEnvironmentReady({
      fence,
      facts: { ...base, rootMaterialized: true, enforcerReady: true },
      updatedAt: NOW,
    });
    expect(ready.state).toBe("READY");
  });

  it("ENV002-DC-K3 + ENV002-N6 + ENV002-X1: each independently falsified fence dimension yields a typed conflict and byte-identical rows", () => {
    const flow = readyEnvironment(store);
    const envId = flow.env.env_id;
    const exec = claimOperation(store, envId, "EXECUTE");
    const envNow = store.getEnvironment(envId) as Environment;
    const fence: EnvironmentFence = {
      envId,
      opId: exec.operation.op_id,
      operationToken: exec.token,
      generation: envNow.generation,
      ownerId: envNow.current_owner_id ?? null,
      stateVersion: envNow.state_version,
    };
    const beforeEnv = store.getEnvironment(envId);
    const beforeOp = store.getEnvironmentOperation(exec.operation.op_id);

    expect(
      envErrorCode(() => store.advanceEnvironmentOperation({ fence: { ...fence, operationToken: "tok-wrong" }, phase: "RUNNING", updatedAt: NOW })),
    ).toBe("conflict");
    expect(
      envErrorCode(() => store.advanceEnvironmentOperation({ fence: { ...fence, generation: fence.generation + 1 }, phase: "RUNNING", updatedAt: NOW })),
    ).toBe("conflict");
    expect(
      envErrorCode(() => store.advanceEnvironmentOperation({ fence: { ...fence, ownerId: "own-ghost" }, phase: "RUNNING", updatedAt: NOW })),
    ).toBe("conflict");
    expect(
      envErrorCode(() => store.advanceEnvironmentOperation({ fence: { ...fence, stateVersion: fence.stateVersion + 5 }, phase: "RUNNING", updatedAt: NOW })),
    ).toBe("conflict");
    expect(
      envErrorCode(() => store.advanceEnvironmentOperation({ fence: { ...fence, opId: "op-ghost" }, phase: "RUNNING", updatedAt: NOW })),
    ).toBe("not_found");
    expect(store.getEnvironment(envId)).toStrictEqual(beforeEnv);
    expect(store.getEnvironmentOperation(exec.operation.op_id)).toStrictEqual(beforeOp);

    const completed = store.advanceEnvironmentOperation({ fence, phase: "COMPLETED", updatedAt: NOW });
    expect(completed.phase).toBe("COMPLETED");
    const afterEnv = store.getEnvironment(envId);
    expect(afterEnv?.state_version).toBe((beforeEnv?.state_version ?? 0) + 1);
    expect(afterEnv?.active_operation_id).toBeNull();

    // N6: replaying the now-stale fence mutates nothing.
    expect(envErrorCode(() => store.advanceEnvironmentOperation({ fence, phase: "COMPLETED", updatedAt: NOW }))).toBe(
      "conflict",
    );
    expect(store.getEnvironment(envId)).toStrictEqual(afterEnv);
  });

  it("ENV002-DC-K1-OPS: a second active-operation claim for the same environment is rejected with zero mutation", () => {
    const flow = readyEnvironment(store);
    const envId = flow.env.env_id;
    const first = claimOperation(store, envId, "EXECUTE");
    const current = store.getEnvironment(envId) as Environment;
    const second = EnvironmentOperationSchema.parse({
      op_id: nextId("op"),
      env_id: envId,
      expected_generation: current.generation,
      expected_state_version: current.state_version,
      kind: "EXECUTE",
      idempotency_key: `execute-${nextId("k")}`,
      input_hash: `sha256:${"4".repeat(64)}`,
      phase: "ADMITTED",
    });
    expect(
      envErrorCode(() =>
        store.claimEnvironmentOperation({
          environment: current,
          operation: second,
          operationToken: `tok-${second.op_id}`,
          admittedByEnv001: true,
          createdAt: NOW,
        }),
      ),
    ).toBe("conflict");
    const after = store.getEnvironment(envId) as Environment;
    expect(after.state_version).toBe(current.state_version);
    expect(after.active_operation_id).toBe(first.operation.op_id);
    expect(store.listEnvironmentHistory(envId, 10).operations).toHaveLength(2);
  });

  it("ENV002-DC-K1-OWNER: a second live owner cannot be attached — ENV001 denies and the Store rejects", () => {
    const flow = readyEnvironment(store);
    const envId = flow.env.env_id;
    const envNow = store.getEnvironment(envId) as Environment;
    // Exported ENV001 predicate denies CREATE on an existing environment.
    expect(admitEnvironmentOperation(envNow, "CREATE").admitted).toBe(false);
    // A direct second READY commit (stale CREATE fence, fresh owner identity) is rejected.
    const secondOwner = makeOwner(envNow);
    const facts: EnvironmentReadyFacts = {
      owner: secondOwner,
      revisionId: envNow.revision_id,
      actualDigest: DIGEST,
      rootMaterialized: true,
      enforcerReady: true,
    };
    expect(
      envErrorCode(() =>
        store.commitEnvironmentReady({
          fence: {
            envId,
            opId: flow.operation.op_id,
            operationToken: flow.token,
            generation: envNow.generation,
            ownerId: null,
            stateVersion: envNow.state_version,
          },
          facts,
          updatedAt: NOW,
        }),
      ),
    ).toBe("conflict");
    expect(store.getEnvironment(envId)?.current_owner_id).toBe(flow.owner.owner_id);
  });

  it("ENV002-DC-K2 + ENV002-N3: ENV001 admission is table-driven and a stale verdict is re-read and rejected", () => {
    // Every transitional/non-idle state denies EXECUTE through the exported predicate.
    for (const state of ["CREATING", "SAVING", "RELEASING", "RESUMING", "DELETING", "RELEASED", "DELETED"] as const) {
      const env = makeEnvironment("rev-x", { state, deleted_at: state === "DELETED" ? NOW : null });
      expect(admitEnvironmentOperation(env, "EXECUTE").admitted).toBe(false);
    }
    // Store recheck: after the CREATE op fails, the durable row stays CREATING
    // and an EXECUTE claim with an exactly matching tuple is still rejected by
    // the frozen ENV001 matrix — a caller cannot bypass admission.
    const created = createTracked(store);
    store.advanceEnvironmentOperation({
      fence: {
        envId: created.env.env_id,
        opId: created.operation.op_id,
        operationToken: created.token,
        generation: created.env.generation,
        ownerId: null,
        stateVersion: created.env.state_version,
      },
      phase: "FAILED",
      error: "seed failure",
      updatedAt: NOW,
    });
    const drifted = store.getEnvironment(created.env.env_id) as Environment;
    const execute = EnvironmentOperationSchema.parse({
      op_id: nextId("op"),
      env_id: created.env.env_id,
      expected_generation: drifted.generation,
      expected_state_version: drifted.state_version,
      kind: "EXECUTE",
      idempotency_key: `execute-${nextId("k")}`,
      input_hash: `sha256:${"3".repeat(64)}`,
      phase: "ADMITTED",
    });
    expect(
      envErrorCode(() =>
        store.claimEnvironmentOperation({
          environment: drifted,
          operation: execute,
          operationToken: `tok-${execute.op_id}`,
          admittedByEnv001: true,
          createdAt: NOW,
        }),
      ),
    ).toBe("conflict");

    // Stale verdict between admit and transaction: the claim tuple no longer
    // matches the durable (generation, state_version) and is rejected.
    const flow = readyEnvironment(store);
    const staleEnv = flow.ready;
    const staleOp = EnvironmentOperationSchema.parse({
      op_id: nextId("op"),
      env_id: staleEnv.env_id,
      expected_generation: staleEnv.generation,
      expected_state_version: staleEnv.state_version,
      kind: "EXECUTE",
      idempotency_key: `execute-${nextId("k")}`,
      input_hash: `sha256:${"3".repeat(64)}`,
      phase: "ADMITTED",
    });
    expect(
      store.claimEnvironmentOperation({
        environment: staleEnv,
        operation: staleOp,
        operationToken: `tok-${staleOp.op_id}`,
        admittedByEnv001: true,
        createdAt: NOW,
      }).op_id,
    ).toBe(staleOp.op_id);
    const staleVariant = EnvironmentOperationSchema.parse({
      ...staleOp,
      op_id: nextId("op"),
      idempotency_key: `execute-${nextId("k")}`,
    });
    expect(
      envErrorCode(() =>
        store.claimEnvironmentOperation({
          environment: staleEnv,
          operation: staleVariant,
          operationToken: `tok-${staleVariant.op_id}`,
          admittedByEnv001: true,
          createdAt: NOW,
        }),
      ),
    ).toBe("conflict");
  });

  it("ENV002-N4 + ENV002-DC-K4: after tombstone, claims/READY/execution callbacks reject with zero mutation and normal listing hides", () => {
    const flow = readyEnvironment(store);
    const envId = flow.env.env_id;
    const exec = claimOperation(store, envId, "EXECUTE");
    const execution = makeExecution(flow.ready, flow.owner.owner_id, exec.operation.op_id);
    const svAfterClaim = (store.getEnvironment(envId) as Environment).state_version;
    const execFence: EnvironmentFence = {
      envId,
      opId: exec.operation.op_id,
      operationToken: exec.token,
      generation: flow.env.generation,
      ownerId: flow.owner.owner_id,
      stateVersion: svAfterClaim,
    };
    store.admitEnvironmentExecution({ fence: execFence, execution, createdAt: NOW });
    store.recordEnvironmentExecutionOutcome({ fence: execFence, executionId: execution.execution_id, status: "TERMINAL", updatedAt: NOW });
    store.advanceEnvironmentOperation({ fence: execFence, phase: "COMPLETED", updatedAt: NOW });

    const deleteClaim = claimOperation(store, envId, "DELETE");
    store.updateAllocation(flow.allocationId, { state: "released", release_outcome: "closed" }, NOW);
    const deleted = store.finalizeEnvironmentDelete({
      fence: {
        envId,
        opId: deleteClaim.operation.op_id,
        operationToken: deleteClaim.token,
        generation: flow.env.generation,
        ownerId: flow.owner.owner_id,
        stateVersion: (store.getEnvironment(envId) as Environment).state_version,
      },
      closure: { kind: "allocation_released", allocationId: flow.allocationId },
      purgeStatus: "PENDING",
      deletedAt: NOW,
    });
    expect(deleted.state).toBe("DELETED");
    expect(deleted.deleted_at).toBe(NOW);

    const tomb = store.getEnvironment(envId) as Environment;
    expect(envErrorCode(() => claimOperation(store, envId, "EXECUTE"))).toBe("tombstoned");
    expect(
      envErrorCode(() =>
        store.commitEnvironmentReady({
          fence: {
            envId,
            opId: flow.operation.op_id,
            operationToken: flow.token,
            generation: flow.env.generation,
            ownerId: null,
            stateVersion: tomb.state_version,
          },
          facts: {
            owner: flow.owner,
            revisionId: flow.env.revision_id,
            actualDigest: DIGEST,
            rootMaterialized: true,
            enforcerReady: true,
          },
          updatedAt: NOW,
        }),
      ),
    ).toBe("tombstoned");
    expect(
      envErrorCode(() =>
        store.recordEnvironmentExecutionOutcome({
          fence: {
            envId,
            opId: exec.operation.op_id,
            operationToken: exec.token,
            generation: flow.env.generation,
            ownerId: flow.owner.owner_id,
            stateVersion: tomb.state_version,
          },
          executionId: execution.execution_id,
          status: "AMBIGUOUS",
          updatedAt: NOW,
        }),
      ),
    ).toBe("tombstoned");
    expect(store.getEnvironment(envId)).toStrictEqual(tomb);
    expect(store.listEnvironments(TENANT, 10)).toHaveLength(0);
  });

  it("ENV002-P4 + ENV002-DC-K6 + ENV002-F5: delete with exact closure removes only its own consumer reference; the revision and other consumers remain", () => {
    const flow = readyEnvironment(store);
    const envId = flow.env.env_id;
    const jobRef = RuntimeConsumerReferenceSchema.parse({
      tenant: TENANT,
      revision_id: flow.revision.revision_id,
      consumer_kind: "job",
      consumer_id: "job-independent",
    });
    store.addConsumerReference(jobRef, "retained", NOW);

    const deleteClaim = claimOperation(store, envId, "DELETE");
    store.updateAllocation(flow.allocationId, { state: "released", release_outcome: "closed" }, NOW);
    const deleted = store.finalizeEnvironmentDelete({
      fence: {
        envId,
        opId: deleteClaim.operation.op_id,
        operationToken: deleteClaim.token,
        generation: flow.env.generation,
        ownerId: flow.owner.owner_id,
        stateVersion: (store.getEnvironment(envId) as Environment).state_version,
      },
      closure: { kind: "allocation_released", allocationId: flow.allocationId },
      purgeStatus: "PENDING",
      deletedAt: NOW,
    });
    expect(deleted.state).toBe("DELETED");

    const refs = store.listConsumerReferences(TENANT, flow.revision.revision_id);
    expect(refs).toHaveLength(1);
    expect(refs[0]?.reference).toStrictEqual(jobRef);
    expect(store.getRevision(flow.revision.revision_id)?.revision_id).toBe(flow.revision.revision_id);
  });

  it("ENV002-N5: a non-DELETE active operation prevents the DELETE claim with zero reference/tombstone mutation", () => {
    const flow = readyEnvironment(store);
    const envId = flow.env.env_id;
    claimOperation(store, envId, "EXECUTE");
    const current = store.getEnvironment(envId) as Environment;
    const deleteOp = EnvironmentOperationSchema.parse({
      op_id: nextId("op"),
      env_id: envId,
      expected_generation: current.generation,
      expected_state_version: current.state_version,
      kind: "DELETE",
      idempotency_key: `delete-${nextId("k")}`,
      input_hash: `sha256:${"5".repeat(64)}`,
      phase: "ADMITTED",
    });
    expect(
      envErrorCode(() =>
        store.claimEnvironmentOperation({
          environment: current,
          operation: deleteOp,
          operationToken: `tok-${deleteOp.op_id}`,
          admittedByEnv001: true,
          createdAt: NOW,
        }),
      ),
    ).toBe("conflict");
    expect(store.getEnvironment(envId)).toStrictEqual(current);
    expect(store.listConsumerReferences(TENANT, flow.revision.revision_id)).toHaveLength(1);
  });

  it("ENV002-K1 executions: at most one live execution; the terminal outcome is fully fenced and never frees the allocation", () => {
    const flow = readyEnvironment(store);
    const envId = flow.env.env_id;
    const exec = claimOperation(store, envId, "EXECUTE");
    const current = store.getEnvironment(envId) as Environment;
    const fence: EnvironmentFence = {
      envId,
      opId: exec.operation.op_id,
      operationToken: exec.token,
      generation: current.generation,
      ownerId: current.current_owner_id ?? null,
      stateVersion: current.state_version,
    };
    const execution = makeExecution(current, current.current_owner_id as string, exec.operation.op_id);
    const admitted = store.admitEnvironmentExecution({ fence, execution, createdAt: NOW });
    expect(admitted.status).toBe("ACCEPTED");

    expect(
      envErrorCode(() =>
        store.admitEnvironmentExecution({ fence, execution: makeExecution(current, current.current_owner_id as string, exec.operation.op_id), createdAt: NOW }),
      ),
    ).toBe("conflict");
    expect(
      envErrorCode(() =>
        store.recordEnvironmentExecutionOutcome({
          fence: { ...fence, operationToken: "tok-wrong" },
          executionId: execution.execution_id,
          status: "TERMINAL",
          stdoutRef: "out-1",
          updatedAt: NOW,
        }),
      ),
    ).toBe("conflict");

    const done = store.recordEnvironmentExecutionOutcome({
      fence,
      executionId: execution.execution_id,
      status: "TERMINAL",
      stdoutRef: "out-1",
      stderrRef: "err-1",
      result: { exit_code: 0 },
      updatedAt: NOW,
    });
    expect(done.status).toBe("TERMINAL");
    // ENV001-F01 at the Store: a command finishing never frees the reservation.
    expect(store.getAllocation(flow.allocationId)?.state).toBe("live");
    expect(
      envErrorCode(() =>
        store.recordEnvironmentExecutionOutcome({ fence, executionId: execution.execution_id, status: "AMBIGUOUS", updatedAt: NOW }),
      ),
    ).toBe("conflict");
  });

  it("ENV002-DC-M1: a full direct create/READY/delete sequence leaves the durable jobs ledger unchanged", () => {
    const keepJob: JobRecord = {
      job_id: "job-keep",
      spec: makeSpec({ job: { idempotency_key: "keep-1", tenant: TENANT } }),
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
    store.insertJob(keepJob);
    const before = store.getJob("job-keep");

    const flow = readyEnvironment(store);
    const envId = flow.env.env_id;
    const deleteClaim = claimOperation(store, envId, "DELETE");
    store.updateAllocation(flow.allocationId, { state: "released", release_outcome: "closed" }, NOW);
    store.finalizeEnvironmentDelete({
      fence: {
        envId,
        opId: deleteClaim.operation.op_id,
        operationToken: deleteClaim.token,
        generation: flow.env.generation,
        ownerId: flow.owner.owner_id,
        stateVersion: (store.getEnvironment(envId) as Environment).state_version,
      },
      closure: { kind: "allocation_released", allocationId: flow.allocationId },
      purgeStatus: "DEFERRED",
      deletedAt: NOW,
    });

    expect(store.getJob("job-keep")).toStrictEqual(before);
    expect(store.listJobs()).toHaveLength(1);
  });

  it("ENV002-DC-M3: Store methods expose data-only inputs — an injected callback is never invoked", () => {
    let invoked = 0;
    const poisoned = () => {
      invoked += 1;
      return "side effect";
    };
    const flow = readyEnvironment(store);
    const envId = flow.env.env_id;
    const exec = claimOperation(store, envId, "EXECUTE");
    const current = store.getEnvironment(envId) as Environment;
    const fence: EnvironmentFence = {
      envId,
      opId: exec.operation.op_id,
      operationToken: exec.token,
      generation: current.generation,
      ownerId: current.current_owner_id ?? null,
      stateVersion: current.state_version,
    };
    const poisonedInput = { fence, phase: "RUNNING", updatedAt: NOW, callback: poisoned } as unknown as Parameters<
      SqliteStore["advanceEnvironmentOperation"]
    >[0];
    store.advanceEnvironmentOperation(poisonedInput);
    expect(invoked).toBe(0);

    store.advanceEnvironmentOperation({
      fence,
      phase: "COMPLETED",
      result: { done: true, callback: poisoned },
      updatedAt: NOW,
    });
    expect(invoked).toBe(0);
    const stored = store.getEnvironmentOperation(exec.operation.op_id);
    expect((stored?.result as { done?: boolean } | null)?.done).toBe(true);
  });

  it("ENV002-P3 + ENV002-N2: operation replay before and after completion preserves the original claim", () => {
    const flow = readyEnvironment(store);
    const environment = flow.ready;
    const operation = EnvironmentOperationSchema.parse({ ...makeCreateOperation(environment), kind: "EXECUTE", idempotency_key: nextId("execute") });
    const input = { environment, operation, operationToken: `tok-${operation.op_id}`, admittedByEnv001: true as const, createdAt: NOW };
    const first = store.claimEnvironmentOperation(input);
    expect(first.pinned_owner_id).toBe(flow.owner.owner_id);
    const current = store.getEnvironment(environment.env_id)!;
    expect(store.claimEnvironmentOperation(input)).toStrictEqual(first);
    expect(store.getEnvironment(environment.env_id)).toStrictEqual(current);
    expect(envErrorCode(() => store.claimEnvironmentOperation({ ...input, environment: { ...environment, tenant: OTHER_TENANT } }))).toBe("conflict");
    expect(envErrorCode(() => store.claimEnvironmentOperation({ ...input, operation: { ...operation, input_hash: "changed" } }))).toBe("conflict");
    const completed = store.advanceEnvironmentOperation({
      fence: { envId: environment.env_id, opId: operation.op_id, operationToken: input.operationToken,
        generation: current.generation, ownerId: current.current_owner_id ?? null, stateVersion: current.state_version },
      phase: "COMPLETED", updatedAt: NOW,
    });
    const after = store.getEnvironment(environment.env_id);
    expect(store.claimEnvironmentOperation(input)).toStrictEqual(completed);
    expect(store.getEnvironment(environment.env_id)).toStrictEqual(after);
  });

  it("ENV002-P1 + ENV002-X4: allocation observation rejects invented effects and mismatched identities without mutation", () => {
    const flow = createTracked(store);
    const owner = makeOwner(flow.env);
    const allocationId = seedAllocation(store, flow.env.env_id, flow.env.generation, owner.owner_id);
    const fence: EnvironmentFence = { envId: flow.env.env_id, opId: flow.operation.op_id, operationToken: flow.token,
      generation: flow.env.generation, ownerId: owner.owner_id, stateVersion: flow.env.state_version };
    const before = store.getEnvironmentOperation(flow.operation.op_id);
    for (const bad of [
      { fence, effectId: "invented" },
      { fence: { ...fence, ownerId: "wrong-owner" }, effectId: `effect-${allocationId}` },
      { fence: { ...fence, generation: 99 }, effectId: `effect-${allocationId}` },
    ]) {
      expect(envErrorCode(() => store.recordEnvironmentAllocation({ ...bad, allocationId, updatedAt: NOW }))).toBe("conflict");
      expect(store.getEnvironmentOperation(flow.operation.op_id)).toStrictEqual(before);
    }
    store.updateAllocation(allocationId, { state: "ambiguous" }, NOW);
    const input = { fence, allocationId, effectId: `effect-${allocationId}`, updatedAt: NOW };
    store.recordEnvironmentAllocation(input);
    expect(store.recordEnvironmentAllocation(input).effect_ids).toEqual([input.effectId]);
    expect(store.getAllocation(allocationId)?.state).toBe("ambiguous");
  });

  it("ENV002-DC-K3 + ENV002-DC-K5: READY rechecks every fence dimension and exact durable allocation facts", () => {
    const flow = createTracked(store);
    const owner = makeOwner(flow.env);
    const allocationId = recordAllocationObserved(store, flow.env, flow.operation.op_id, flow.token, owner.owner_id);
    const fence: EnvironmentFence = { envId: flow.env.env_id, opId: flow.operation.op_id, operationToken: flow.token,
      generation: flow.env.generation, ownerId: null, stateVersion: flow.env.state_version };
    const facts: EnvironmentReadyFacts = { owner, revisionId: flow.env.revision_id, actualDigest: DIGEST,
      rootMaterialized: true, enforcerReady: true };
    const before = store.getEnvironment(flow.env.env_id);
    for (const patch of [{ operationToken: "stale" }, { generation: 9 }, { ownerId: "stale" }, { stateVersion: 9 }]) {
      expect(envErrorCode(() => store.commitEnvironmentReady({ fence: { ...fence, ...patch }, facts, updatedAt: NOW }))).toBe("conflict");
      expect(store.getEnvironment(flow.env.env_id)).toStrictEqual(before);
    }
    for (const state of ["intent", "ambiguous", "releasing", "released"] as const) {
      store.updateAllocation(allocationId, { state }, NOW);
      expect(envErrorCode(() => store.commitEnvironmentReady({ fence, facts, updatedAt: NOW }))).toBe("conflict");
      expect(store.getEnvironment(flow.env.env_id)).toStrictEqual(before);
    }
    store.updateAllocation(allocationId, { state: "live" }, NOW);
    for (const wrongOwner of [
      { ...owner, allocation: { kind: "fixed_pool" as const, allocation_id: "wrong-allocation" } },
      { ...owner, node_id: "wrong-node" }, { ...owner, owner_id: "wrong-owner" },
    ]) {
      expect(envErrorCode(() => store.commitEnvironmentReady({ fence, facts: { ...facts, owner: wrongOwner }, updatedAt: NOW }))).toBe("conflict");
    }
    expect(store.commitEnvironmentReady({ fence, facts, updatedAt: NOW }).state).toBe("READY");
  });

  it("ENV002-DC-K2 + ENV002-DC-K3: execution requires the current incarnation and exact outcome fence; ambiguity blocks new work", () => {
    const flow = readyEnvironment(store);
    const claim = claimOperation(store, flow.env.env_id, "EXECUTE");
    const current = store.getEnvironment(flow.env.env_id)!;
    const fence: EnvironmentFence = { envId: current.env_id, opId: claim.operation.op_id, operationToken: claim.token,
      generation: current.generation, ownerId: flow.owner.owner_id, stateVersion: current.state_version };
    const execution = makeExecution(current, flow.owner.owner_id, claim.operation.op_id);
    expect(envErrorCode(() => store.admitEnvironmentExecution({ fence, execution: { ...execution, agent_incarnation_id: "stale" }, createdAt: NOW }))).toBe("conflict");
    store.admitEnvironmentExecution({ fence, execution, createdAt: NOW });
    const before = store.listEnvironmentHistory(current.env_id, 100);
    for (const patch of [{ operationToken: "stale" }, { generation: 9 }, { ownerId: "stale" }, { stateVersion: 9 }]) {
      expect(envErrorCode(() => store.recordEnvironmentExecutionOutcome({ fence: { ...fence, ...patch }, executionId: execution.execution_id, status: "TERMINAL", updatedAt: NOW }))).toBe("conflict");
      expect(store.listEnvironmentHistory(current.env_id, 100)).toStrictEqual(before);
    }
    store.recordEnvironmentExecutionOutcome({ fence, executionId: execution.execution_id, status: "AMBIGUOUS", updatedAt: NOW });
    store.advanceEnvironmentOperation({ fence, phase: "FAILED", updatedAt: NOW });
    for (const kind of ["EXECUTE", "SAVE", "RELEASE", "DELETE"] as const) {
      expect(envErrorCode(() => claimOperation(store, current.env_id, kind))).toBe("conflict");
    }
    expect(store.getAllocation(flow.allocationId)?.state).toBe("live");
  });

  it("ENV002-DC-K4 + ENV002-DC-K6: DELETE refuses forged closure, then tombstone rejects original CREATE replay", () => {
    const flow = readyEnvironment(store);
    const claim = claimOperation(store, flow.env.env_id, "DELETE");
    const current = store.getEnvironment(flow.env.env_id)!;
    const fence: EnvironmentFence = { envId: current.env_id, opId: claim.operation.op_id, operationToken: claim.token,
      generation: current.generation, ownerId: flow.owner.owner_id, stateVersion: current.state_version };
    for (const closure of [{ kind: "confirmed_absent" as const }, { kind: "allocation_released" as const, allocationId: flow.allocationId }]) {
      expect(envErrorCode(() => store.finalizeEnvironmentDelete({ fence, closure, purgeStatus: "PENDING", deletedAt: NOW }))).toBe("conflict");
      expect(store.getEnvironment(current.env_id)).toStrictEqual(current);
      expect(store.listConsumerReferences(TENANT, flow.env.revision_id)).toHaveLength(1);
    }
    store.updateAllocation(flow.allocationId, { state: "released" }, NOW);
    store.finalizeEnvironmentDelete({ fence, closure: { kind: "allocation_released", allocationId: flow.allocationId }, purgeStatus: "PENDING", deletedAt: NOW });
    expect(envErrorCode(() => store.claimEnvironmentCreate(makeClaim(flow.env, flow.operation, flow.token)))).toBe("tombstoned");
    expect(store.listEnvironments(TENANT, 10)).toHaveLength(0);
  });

  it("ENV002-P5: history listing is hard-bounded in 1..100, deterministic and scoped to the environment", () => {
    const flowA = readyEnvironment(store);
    const flowB = readyEnvironment(store);
    const envA = flowA.env.env_id;

    // Three additional EXECUTE cycles; equal created_at ties break
    // deterministically on op_id (newest first).
    let clock = 0;
    const at = () => `2026-10-03T08:0${(clock += 1)}:00Z` as Timestamp;
    for (let i = 0; i < 3; i += 1) {
      const claim = claimOperation(store, envA, "EXECUTE");
      const fence: EnvironmentFence = {
        envId: envA,
        opId: claim.operation.op_id,
        operationToken: claim.token,
        generation: flowA.env.generation,
        ownerId: flowA.owner.owner_id,
        stateVersion: (store.getEnvironment(envA) as Environment).state_version,
      };
      store.advanceEnvironmentOperation({ fence, phase: "RUNNING", updatedAt: at() });
      store.advanceEnvironmentOperation({ fence, phase: "COMPLETED", updatedAt: at() });
    }

    expect(envErrorCode(() => store.listEnvironmentHistory(envA, 0))).toBe("validation");
    expect(envErrorCode(() => store.listEnvironmentHistory(envA, 101))).toBe("validation");
    const page = store.listEnvironmentHistory(envA, 2);
    expect(page.operations).toHaveLength(2);
    const all = store.listEnvironmentHistory(envA, 100);
    expect(all.operations).toHaveLength(4);
    // Deterministic: all ops share one created_at, so the (created_at DESC,
    // op_id DESC) rule degrades to op_id DESC — newest insertion first.
    const expectedOrder = [...all.operations].sort((a, b) => (a.op_id < b.op_id ? 1 : -1)).map((o) => o.op_id);
    expect(all.operations.map((o) => o.op_id)).toEqual(expectedOrder);
    // Scoped: envA history contains only envA rows; flowB's history only its own.
    expect(all.operations.some((o) => o.env_id !== envA)).toBe(false);
    const historyB = store.listEnvironmentHistory(flowB.env.env_id, 100);
    expect(historyB.operations.map((o) => o.env_id)).toEqual([flowB.env.env_id]);
    expect(all.executions).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// File-backed persistence (RUNX_ENV002_FILE_SQLITE=1)
// ---------------------------------------------------------------------------

describe.skipIf(!FILE_SQLITE_ENABLED)("ENV002 file-backed persistence (RUNX_ENV002_FILE_SQLITE=1)", () => {
  let dir: string;
  const handles: Array<{ close(): void }> = [];
  function openStore(path: string): SqliteStore {
    const store = new SqliteStore(path);
    handles.push(store);
    return store;
  }
  function openRaw(path: string): DatabaseSync {
    const db = new DatabaseSync(path);
    handles.push(db);
    return db;
  }
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "ecf-env002-"));
  });
  afterEach(() => {
    for (const handle of handles.splice(0)) { try { handle.close(); } catch { /* already closed */ } }
    rmSync(dir, { recursive: true, force: true });
  });
  const dbPath = () => join(dir, "control-plane.sqlite");

  it.each(["CREATING", "READY", "SAVING", "RELEASING", "RESUMING", "DELETING", "RELEASED", "DELETED"] as const)(
    "ENV002-DC-K2 + ENV002-N3: durable %s admission matches every frozen ENV001 operation kind",
    (state) => {
      for (const kind of ["CREATE", "EXECUTE", "SAVE", "RELEASE", "RESUME", "DELETE"] as const) {
        const path = join(dir, `${state}-${kind}.sqlite`);
        let store = openStore(path);
        const flow = readyEnvironment(store);
        store.close();
        const raw = openRaw(path);
        raw.prepare("UPDATE environments SET state=?, current_checkpoint_id='checkpoint-fixture', deleted_at=? WHERE env_id=?")
          .run(state, state === "DELETED" ? NOW : null, flow.env.env_id);
        raw.close();
        store = openStore(path);
        const environment = store.getEnvironment(flow.env.env_id)!;
        const operation = EnvironmentOperationSchema.parse({ ...makeCreateOperation(environment), kind, idempotency_key: nextId("matrix") });
        const verdict = admitEnvironmentOperation(environment, operation.kind);
        const invoke = () => store.claimEnvironmentOperation({ environment, operation, operationToken: nextId("token"), admittedByEnv001: true, createdAt: NOW });
        if (verdict.admitted) expect(invoke().kind).toBe(kind);
        else {
          expect(invoke).toThrow();
          expect(store.getEnvironment(environment.env_id)).toStrictEqual(environment);
          expect(store.getEnvironmentOperation(operation.op_id)).toBeUndefined();
        }
        store.close();
      }
    },
  );

  it("ENV002-E1: sequential open/close cycles prove the ENV002 additions are idempotent", () => {
    const path = dbPath();
    let store = openStore(path);
    const flow = readyEnvironment(store);
    const envId = flow.env.env_id;
    store.close();

    store = openStore(path);
    expect(store.getEnvironment(envId)?.state).toBe("READY");
    store.close();
    let raw = openRaw(path);
    expect(raw.prepare("PRAGMA user_version").get()?.user_version).toBe(ENV002_SCHEMA_VERSION);
    raw.close();

    const third = openStore(path);
    expect(third.listEnvironments(TENANT, 10).map((e) => e.env_id)).toEqual([envId]);
    third.close();
  });

  it("ENV002-F1: non-terminal phases survive close/reopen as requiring verification and listing never mutates", () => {
    const path = dbPath();
    let store = openStore(path);
    const flow = readyEnvironment(store);
    const envId = flow.env.env_id;
    const exec = claimOperation(store, envId, "EXECUTE");
    const fence: EnvironmentFence = {
      envId,
      opId: exec.operation.op_id,
      operationToken: exec.token,
      generation: flow.env.generation,
      ownerId: flow.owner.owner_id,
      stateVersion: (store.getEnvironment(envId) as Environment).state_version,
    };
    store.advanceEnvironmentOperation({ fence, phase: "RUNNING", updatedAt: NOW });
    store.close();

    store = openStore(path);
    const nonterminal = store.listNonTerminalEnvironmentOperations();
    expect(nonterminal.map((o) => o.op_id)).toEqual([exec.operation.op_id]);
    expect(store.listNonTerminalEnvironmentOperations(OTHER_TENANT)).toHaveLength(0);
    // Read-only reconstruction: repeated listing mutates nothing durable.
    store.listNonTerminalEnvironmentOperations();
    store.close();

    const raw = openRaw(path);
    const row = raw.prepare("SELECT phase, requires_verification FROM environment_operations WHERE op_id = ?").get(
      exec.operation.op_id,
    );
    expect(row?.phase).toBe("RUNNING");
    expect(row?.requires_verification).toBe(1);
    expect(raw.prepare("SELECT COUNT(*) AS n FROM environment_operations").get()?.n).toBe(2);
    raw.close();

    // Exact identities survive.
    store = openStore(path);
    expect(store.getEnvironmentOperation(exec.operation.op_id)?.phase).toBe("RUNNING");
    const env = store.getEnvironment(envId);
    expect(env?.state).toBe("READY");
    expect(env?.current_owner_id).toBe(flow.owner.owner_id);
    store.close();
  });

  it.each(["CREATE", "EXECUTE", "SAVE", "RELEASE", "RESUME", "DELETE"] as const)(
    "ENV002-F1 + ENV002-DC-M2: %s ADMITTED/RUNNING reconstructs exact identities without replay",
    (kind) => {
      for (const phase of ["ADMITTED", "RUNNING"] as const) {
        const path = join(dir, `${kind}-${phase}.sqlite`);
        let store = openStore(path);
        const flow = kind === "CREATE" ? createTracked(store) : readyEnvironment(store);
        if (kind === "RESUME") {
          // Downstream Release is out of scope: seed its durable boundary only.
          store.close();
          const raw = openRaw(path);
          raw.prepare("UPDATE environments SET state='RELEASED', current_checkpoint_id='checkpoint-fixture' WHERE env_id=?").run(flow.env.env_id);
          raw.close();
          store = openStore(path);
        }
        const claim = kind === "CREATE" ? flow : claimOperation(store, flow.env.env_id, kind);
        const env = store.getEnvironment(flow.env.env_id)!;
        const fence: EnvironmentFence = { envId: env.env_id, opId: claim.operation.op_id, operationToken: claim.token,
          generation: env.generation, ownerId: env.current_owner_id ?? null, stateVersion: env.state_version };
        if (phase === "RUNNING") store.advanceEnvironmentOperation({ fence, phase, updatedAt: NOW });
        const before = { env: store.getEnvironment(env.env_id), history: store.listEnvironmentHistory(env.env_id, 100),
          allocations: store.listLiveAllocations(), refs: store.listConsumerReferences(TENANT, env.revision_id) };
        store.close();
        store = openStore(path);
        const reconstructed = store.listNonTerminalEnvironmentOperations(TENANT);
        expect(reconstructed).toHaveLength(1);
        expect(reconstructed[0]).toMatchObject({ op_id: claim.operation.op_id, phase, requires_verification: true });
        store.listNonTerminalEnvironmentOperations();
        expect({ env: store.getEnvironment(env.env_id), history: store.listEnvironmentHistory(env.env_id, 100),
          allocations: store.listLiveAllocations(), refs: store.listConsumerReferences(TENANT, env.revision_id) }).toStrictEqual(before);
        // The Store has no allocator dependency or callback; reconstruction only reads.
        expect(store.listJobs()).toHaveLength(0);
        store.close();
      }
    },
  );

  it("ENV002-F2 + ENV002-DC-M2: a failed partial create keeps the owned allocation durable, tracked and untouched after reopen", () => {
    const path = dbPath();
    let store = openStore(path);
    const created = createTracked(store);
    const owner = makeOwner(created.env);
    const allocationId = recordAllocationObserved(
      store,
      created.env,
      created.operation.op_id,
      created.token,
      owner.owner_id,
    );
    store.advanceEnvironmentOperation({
      fence: { envId: created.env.env_id, opId: created.operation.op_id, operationToken: created.token,
        generation: created.env.generation, ownerId: null, stateVersion: created.env.state_version },
      phase: "FAILED", error: "materialization failed after allocation", updatedAt: NOW,
    });
    store.close();

    store = openStore(path);
    const allocation = store.findLiveAllocation("environment", created.env.env_id, created.env.generation);
    expect(allocation?.allocation_id).toBe(allocationId);
    expect(allocation?.state).toBe("live");
    expect(allocation?.owner_id).toBe(owner.owner_id);
    expect(store.getEnvironment(created.env.env_id)?.state).toBe("CREATING");
    const nonterminal = store.listNonTerminalEnvironmentOperations();
    expect(nonterminal).toHaveLength(0);
    expect(store.getEnvironmentOperation(created.operation.op_id)).toMatchObject({ phase: "FAILED", error: "materialization failed after allocation" });
    const history = store.listEnvironmentHistory(created.env.env_id, 10);
    expect(history.operations.find((o) => o.op_id === created.operation.op_id)?.effect_ids).toContain(
      `effect-${allocationId}`,
    );
    // No allocator exists behind the Store: reconstruction is read/fence only.
    const before = store.getAllocation(allocationId);
    store.listNonTerminalEnvironmentOperations();
    expect(store.getAllocation(allocationId)).toStrictEqual(before);
    store.close();
  });

  it("ENV002-F3: a newer persisted schema refuses to open and leaves the stored version and unknown state untouched", () => {
    const path = dbPath();
    let store = openStore(path);
    const flow = readyEnvironment(store);
    store.close();

    let raw = openRaw(path);
    raw.exec(`PRAGMA user_version = ${ENV002_SCHEMA_VERSION + 1}`);
    raw.exec("CREATE TABLE future_authority (id TEXT PRIMARY KEY); INSERT INTO future_authority VALUES ('retain-me')");
    raw.close();

    let error: unknown;
    try {
      store = openStore(path);
      store.close();
    } catch (err) {
      error = err;
    }
    expect(error).toBeInstanceOf(IncompatibleStoreSchemaError);
    const incompatible = error as IncompatibleStoreSchemaError;
    expect(incompatible.persistedVersion).toBe(ENV002_SCHEMA_VERSION + 1);
    expect(incompatible.supportedVersion).toBe(ENV002_SCHEMA_VERSION);

    raw = openRaw(path);
    expect(raw.prepare("PRAGMA user_version").get()?.user_version).toBe(ENV002_SCHEMA_VERSION + 1);
    expect(raw.prepare("SELECT COUNT(*) AS n FROM environments").get()?.n).toBe(1);
    expect(raw.prepare("SELECT id FROM future_authority").get()?.id).toBe("retain-me");
    expect(
      raw.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='environment_operations'").get(),
    ).toBeTruthy();
    raw.close();
  });

  it("ENV002-F4: a pre-ENV002 v0.3/RT003 database migrates additively; legacy meaning is preserved, ENV002 tables start empty and reopen is idempotent", () => {
    const path = dbPath();
    const legacy = openRaw(path);
    legacy.exec(LEGACY_V03_SCHEMA_SQL);
    legacy
      .prepare(
        `INSERT INTO jobs (id, tenant, idempotency_key, state, attempt, spec_json, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)`,
      )
      .run(
        "job-v03",
        "default",
        "key-v03",
        "Queued",
        1,
        JSON.stringify(makeSpec({ job: { idempotency_key: "key-v03", tenant: "default" } })),
        NOW,
        NOW,
      );
    const legacyRevision = makeRevision("default");
    legacy
      .prepare(
        `INSERT INTO runtime_revisions (revision_id, tenant, state, source_kind, source_id, build_id, prebuilt_index, repository, manifest_digest, platform, record_json, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        legacyRevision.revision_id,
        "default",
        "READY",
        "prebuilt",
        null,
        null,
        "index-linux-amd64",
        "registry.example.test/runx/runtime",
        DIGEST,
        "linux/amd64",
        JSON.stringify(legacyRevision),
        NOW,
      );
    legacy
      .prepare(
        `INSERT INTO runtime_consumer_references (tenant, revision_id, consumer_kind, consumer_id, certainty, created_at) VALUES (?,?,?,?,?,?)`,
      )
      .run("default", legacyRevision.revision_id, "job", "job-v03", "retained", NOW);
    legacy.prepare("INSERT INTO leases (lease_id,provider,expires_at,idempotency_key,created_at,updated_at,node_image_json) VALUES (?,?,?,?,?,?,?)")
      .run("lease-v03", "legacy-provider", NOW, "lease-key", NOW, NOW, '{"legacy":"unchanged"}');
    legacy.prepare("INSERT INTO assignments (lease_id,job_id,issued_at) VALUES (?,?,?)").run("lease-v03", "job-v03", NOW);
    const oldTables = ["jobs", "leases", "assignments", "runtime_revisions", "runtime_consumer_references"];
    // Additive migrations may append columns; preserve the original schema's
    // column values and order, not the obsolete assumption that SELECT * shape
    // is identical after a later owner adds nullable lease metadata.
    const legacyColumns = oldTables.map((table) =>
      (legacy.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>)
        .map(({ name }) => name));
    const legacyRows = oldTables.map((table) => legacy.prepare(`SELECT * FROM ${table}`).all());
    const readLegacyProjection = (db: DatabaseSync) => oldTables.map((table, index) => {
      const columns = legacyColumns[index]!;
      const identifiers = columns.map((name) => `"${name.replaceAll('"', '""')}"`).join(", ");
      return db.prepare(`SELECT ${identifiers} FROM ${table}`).all();
    });
    const assertLegacyCellFieldsNull = (db: DatabaseSync) => {
      const cellColumns = [
        "cell_id", "cell_config_revision", "worker_launch_plan_revision",
        "worker_launch_plan_digest", "worker_launch_plan_json",
      ];
      const row = db.prepare(`SELECT ${cellColumns.join(", ")} FROM leases WHERE lease_id = ?`)
        .get("lease-v03") as Record<string, unknown> | undefined;
      expect(row).toBeDefined();
      for (const column of cellColumns) expect(row?.[column]).toBeNull();
    };
    legacy.close();

    let store = openStore(path);
    store.close();
    let raw = openRaw(path);
    expect(raw.prepare("PRAGMA user_version").get()?.user_version).toBe(ENV002_SCHEMA_VERSION);
    expect(readLegacyProjection(raw)).toStrictEqual(legacyRows);
    assertLegacyCellFieldsNull(raw);
    raw.close();

    store = openStore(path);
    const job = store.getJob("job-v03");
    expect(job?.state).toBe("Queued");
    expect(job?.spec.job.idempotency_key).toBe("key-v03");
    const revision = store.getRevision(legacyRevision.revision_id);
    expect(revision?.manifest_digest).toBe(DIGEST);
    expect(store.listConsumerReferences("default", legacyRevision.revision_id)).toHaveLength(1);
    // No synthetic Environment rows for legacy Jobs; ENV002 authority starts empty.
    expect(store.listEnvironments("default", 10)).toHaveLength(0);
    expect(store.listNonTerminalEnvironmentOperations()).toHaveLength(0);
    store.close();

    store = openStore(path);
    expect(store.getJob("job-v03")).toBeDefined();
    store.close();
    raw = openRaw(path);
    expect(raw.prepare("PRAGMA user_version").get()?.user_version).toBe(ENV002_SCHEMA_VERSION);
    expect(raw.prepare("SELECT COUNT(*) AS n FROM environments").get()?.n).toBe(0);
    expect(readLegacyProjection(raw)).toStrictEqual(legacyRows);
    assertLegacyCellFieldsNull(raw);
    raw.close();
  });

  it("ENV002-F4: failed additive DDL rolls back tables and leaves user_version unchanged", () => {
    const path = dbPath();
    let raw = openRaw(path);
    raw.exec("CREATE TABLE jobs (id TEXT PRIMARY KEY); INSERT INTO jobs VALUES ('preserved')");
    raw.close();
    expect(() => openStore(path)).toThrow();
    raw = openRaw(path);
    expect(raw.prepare("PRAGMA user_version").get()?.user_version).toBe(0);
    expect(raw.prepare("SELECT * FROM jobs").all()).toEqual([{ id: "preserved" }]);
    expect(raw.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='environments'").get()).toBeUndefined();
    raw.close();
  });

  it("ENV002-DC-K4 after reopen: the tombstoned environment stays rejected for claims/callbacks and hidden from listing", () => {
    const path = dbPath();
    let store = openStore(path);
    const flow = readyEnvironment(store);
    const envId = flow.env.env_id;
    const deleteClaim = claimOperation(store, envId, "DELETE");
    store.updateAllocation(flow.allocationId, { state: "released", release_outcome: "closed" }, NOW);
    store.finalizeEnvironmentDelete({
      fence: {
        envId,
        opId: deleteClaim.operation.op_id,
        operationToken: deleteClaim.token,
        generation: flow.env.generation,
        ownerId: flow.owner.owner_id,
        stateVersion: (store.getEnvironment(envId) as Environment).state_version,
      },
      closure: { kind: "allocation_released", allocationId: flow.allocationId },
      purgeStatus: "PENDING",
      deletedAt: NOW,
    });
    store.close();

    store = openStore(path);
    expect(store.listEnvironments(TENANT, 10)).toHaveLength(0);
    const tomb = store.getEnvironment(envId) as Environment;
    expect(tomb.state).toBe("DELETED");
    expect(envErrorCode(() => claimOperation(store, envId, "EXECUTE"))).toBe("tombstoned");
    expect(
      envErrorCode(() =>
        store.commitEnvironmentReady({
          fence: {
            envId,
            opId: flow.operation.op_id,
            operationToken: flow.token,
            generation: flow.env.generation,
            ownerId: null,
            stateVersion: tomb.state_version,
          },
          facts: {
            owner: flow.owner,
            revisionId: flow.env.revision_id,
            actualDigest: DIGEST,
            rootMaterialized: true,
            enforcerReady: true,
          },
          updatedAt: NOW,
        }),
      ),
    ).toBe("tombstoned");
    store.close();

    // purge truth is durable (P4): PENDING survives the reopen.
    const raw = openRaw(path);
    expect(raw.prepare("SELECT purge_status FROM environments WHERE env_id = ?").get(envId)?.purge_status).toBe(
      "PENDING",
    );
    expect(
      raw.prepare("SELECT COUNT(*) AS n FROM environment_runtime_owners WHERE env_id = ? AND ended_at IS NULL").get(envId)
        ?.n,
    ).toBe(0);
    raw.close();
  });

  it("ENV002-N1 + ENV002-DC-K1-OWNER: the partial unique indexes are the database race authority behind the guards", () => {
    const path = dbPath();
    let store = openStore(path);
    const flow = readyEnvironment(store);
    const envId = flow.env.env_id;
    claimOperation(store, envId, "EXECUTE");
    store.close();

    // Raw writers that bypass every Store guard still fail at the database.
    const raw = openRaw(path);
    expect(() =>
      raw
        .prepare(
          `INSERT INTO environment_operations (op_id, operation_token, env_id, expected_generation, expected_state_version, kind, idempotency_key, input_hash, phase, effect_ids_json, requires_verification, created_at, updated_at) VALUES ('op-race','tok-race',?,1,1,'EXECUTE','key-race','sha256:${"6".repeat(64)}','ADMITTED','[]',1,?,?)`,
        )
        .run(envId, NOW, NOW),
    ).toThrow();
    expect(() =>
      raw
        .prepare(
          `INSERT INTO environment_runtime_owners (owner_id, env_id, generation, allocation_json, node_id, agent_incarnation_id, materialization_id, actual_digest, workspace_instance, capability_id, created_at) VALUES ('own-race',?,1,'{"kind":"fixed_pool","allocation_id":"pool-race"}','node-x','inc-x','mat-x','${DIGEST}','ws-x','cap-x',?)`,
        )
        .run(envId, NOW),
    ).toThrow();
    raw.close();

    store = openStore(path);
    const env = store.getEnvironment(envId);
    expect(env?.active_operation_id).not.toBeNull();
    expect(env?.current_owner_id).toBe(flow.owner.owner_id);
    store.close();
  });
});
