# ENV002 implementation map — Refresh R2

> **BOUND — authoritative state.** Bound by claude-code:runx-v04-controller to `version/v0.4.0@23b62f2db216286a2d49c68a1c6ab8e5da50d4ee`; `PACK_CURRENT` for its builder dispatch. Any wording below describing this pack as a DRAFT, unbound, advisory, non-executable or `PACK_INVALID` describes the pre-binding preparation state and is superseded. Placeholder checks refer only to literal `<BIND_AT_…>` tokens; none remain.

Binding rule: all RT003 identifiers below were checked against PR #148 source at dispatch-pinned `f9379de39bcba8b5a4102a0413a4e4e158ef2b34`; current observed PR head `737d31d13beb31173cf0bb00d810430bcfc0decb` changes only tests/fixtures/evidence relative to that source shape. The Controller must still re-check every `23b62f2db216286a2d49c68a1c6ab8e5da50d4ee` item against the actual merge commit.

## 1. Exact seams on analysis base `2ac9aa9ad593df35fea8a735ccd5fc8acf1547c9`

### ENV001 / CHK001 — read only

`packages/contracts/src/environment.ts` owns `EnvironmentSchema`, `RuntimeOwnerSchema`, `EnvironmentOperationSchema`, `EnvironmentExecutionSchema`, `environmentOperationInputHash`, `resolveEnvironmentIdempotency`, `isEnvironmentOperationActive` and `admitEnvironmentOperation(...)`. ENV002 imports; it does not edit S0 contracts.

`packages/contracts/src/checkpoint.ts` owns workspace contract/checkpoint shapes. ENV002 persists opaque checkpoint identity/counter only.

### ALLOC001 — merged and read only

`packages/control-plane/src/allocation.ts` now exports the live `AllocationManager`, `EnvironmentAllocationIdentity`, `EnvironmentAcquireInput/Result` and `EnvironmentReleaseInput/Result`. `store/schema.ts:130-160` already contains the `allocations` table and `store/sqlite.ts:259-271` already exposes allocation intent/read/update methods. ENV002 must reuse those facts and never create a second allocation ledger or fake Job row.

### RT003 — `23b62f2db216286a2d49c68a1c6ab8e5da50d4ee` checked

Observed PR #148 source exports:

- `RuntimeRevisionService.getRevision(principal, revisionId)` — visibility/READY read authority;
- `RuntimeRevisionService.addConsumerReference(...)`, `removeConsumerReference(...)`, `getPurgeEligibility(...)`;
- Store methods `getRevision`, `addConsumerReference`, `removeConsumerReference`, `listConsumerReferences`;
- schema tables `runtime_build_sources`, `runtime_build_operations`, `runtime_revisions`, `runtime_consumer_references`.

ENV002 must use those exact merged names or stop if they differ.

## 2. Transport ownership

| Path | Writer | Mutation rule |
|---|---|---|
| `packages/control-plane/src/environments.ts`, optional `environments/**` | Web Builder | new files only |
| Environment lifecycle/store test files + `test/fixtures/env002/**` | Web Builder | new files only |
| focused ENV002 L3 | Web Builder | new file |
| `packages/control-plane/src/store/schema.ts` | local builder | line-local additions, zero deleted lines |
| `packages/control-plane/src/store/sqlite.ts` | local builder | line-local additions, zero deleted lines |
| `verify/v0.4-env002/**` | local validator | evidence only after code C |

No `src/index.ts`, package manifest, root manifest, gateway, runner or contracts edit is necessary.

## 3. Local insertion map — `store/schema.ts`

Operate on the post-RT003 merged file. Exact first anchor:

```text
CREATE TABLE IF NOT EXISTS runtime_consumer_references (
```

Insert ENV002 DDL **after the complete `runtime_consumer_references` table** and before the next existing concern comment (at observed PR source this is the Woodpecker section). Add only these concern-owned tables/constraints; names are fixed unless the Controller records a collision at binding.

```sql
-- ENV002: durable Environment authority.
CREATE TABLE IF NOT EXISTS environments (
  env_id                     TEXT PRIMARY KEY,
  tenant                     TEXT NOT NULL,
  revision_id                TEXT NOT NULL,
  workspace_contract_json    TEXT NOT NULL,
  compute_json               TEXT NOT NULL,
  network_json               TEXT NOT NULL,
  state                      TEXT NOT NULL,
  generation                 INTEGER NOT NULL,
  state_version              INTEGER NOT NULL,
  current_owner_id           TEXT,
  current_checkpoint_id      TEXT,
  next_checkpoint_revision   INTEGER NOT NULL DEFAULT 1,
  active_operation_id        TEXT,
  deleted_at                 TEXT,
  purge_status               TEXT NOT NULL DEFAULT 'NONE',
  created_at                 TEXT NOT NULL,
  updated_at                 TEXT NOT NULL,
  CHECK (generation >= 1),
  CHECK (state_version >= 0),
  CHECK (next_checkpoint_revision >= 1),
  CHECK (state IN ('CREATING','READY','SAVING','RELEASING','RESUMING','DELETING','RELEASED','DELETED')),
  CHECK (purge_status IN ('NONE','PENDING','DEFERRED'))
);

CREATE TABLE IF NOT EXISTS environment_runtime_owners (
  owner_id              TEXT PRIMARY KEY,
  env_id                TEXT NOT NULL,
  generation            INTEGER NOT NULL,
  allocation_json       TEXT NOT NULL,
  node_id               TEXT NOT NULL,
  agent_incarnation_id  TEXT NOT NULL,
  materialization_id    TEXT NOT NULL,
  actual_digest         TEXT NOT NULL,
  workspace_instance    TEXT NOT NULL,
  capability_id         TEXT NOT NULL,
  enforcer_id           TEXT,
  ended_at              TEXT,
  created_at            TEXT NOT NULL,
  FOREIGN KEY (env_id) REFERENCES environments(env_id),
  CHECK (generation >= 1)
);

CREATE TABLE IF NOT EXISTS environment_operations (
  op_id                  TEXT PRIMARY KEY,
  operation_token        TEXT NOT NULL UNIQUE,
  env_id                 TEXT NOT NULL,
  expected_generation    INTEGER NOT NULL,
  expected_state_version INTEGER NOT NULL,
  kind                   TEXT NOT NULL,
  idempotency_key        TEXT NOT NULL,
  input_hash             TEXT NOT NULL,
  phase                  TEXT NOT NULL,
  pinned_owner_id        TEXT,
  pinned_checkpoint_id   TEXT,
  effect_ids_json        TEXT NOT NULL DEFAULT '[]',
  result_json            TEXT,
  error                  TEXT,
  requires_verification  INTEGER NOT NULL DEFAULT 0,
  created_at             TEXT NOT NULL,
  updated_at             TEXT NOT NULL,
  FOREIGN KEY (env_id) REFERENCES environments(env_id),
  UNIQUE (env_id, idempotency_key),
  CHECK (expected_generation >= 1),
  CHECK (expected_state_version >= 0),
  CHECK (kind IN ('CREATE','EXECUTE','SAVE','RELEASE','RESUME','DELETE')),
  CHECK (phase IN ('ADMITTED','RUNNING','COMPLETED','FAILED')),
  CHECK (requires_verification IN (0,1))
);

CREATE TABLE IF NOT EXISTS environment_executions (
  execution_id         TEXT PRIMARY KEY,
  env_id               TEXT NOT NULL,
  owner_id             TEXT NOT NULL,
  generation           INTEGER NOT NULL,
  agent_incarnation_id TEXT NOT NULL,
  op_id                TEXT NOT NULL,
  spec_json             TEXT NOT NULL,
  status                TEXT NOT NULL,
  gate_id               TEXT,
  stdout_ref            TEXT,
  stderr_ref            TEXT,
  result_json           TEXT,
  created_at            TEXT NOT NULL,
  updated_at            TEXT NOT NULL,
  FOREIGN KEY (env_id) REFERENCES environments(env_id),
  CHECK (generation >= 1),
  CHECK (status IN ('ACCEPTED','STARTED','TERMINAL','AMBIGUOUS'))
);
```

Do **not** duplicate `runtime_consumer_references` or `allocations`. Same-tenant revision membership is checked transactionally against RT003 rows because the live revision primary identity is `revision_id`; do not invent a parallel cross-concern FK table.

Second anchor: existing index block after RT003 indexes. Append:

```sql
CREATE UNIQUE INDEX IF NOT EXISTS idx_environment_live_owner
  ON environment_runtime_owners(env_id) WHERE ended_at IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_environment_active_op
  ON environment_operations(env_id) WHERE phase IN ('ADMITTED','RUNNING');
CREATE UNIQUE INDEX IF NOT EXISTS idx_environment_live_execution
  ON environment_executions(env_id) WHERE status IN ('ACCEPTED','STARTED');
CREATE INDEX IF NOT EXISTS idx_environment_tenant_state ON environments(tenant, state);
CREATE INDEX IF NOT EXISTS idx_environment_revision ON environments(revision_id);
CREATE INDEX IF NOT EXISTS idx_environment_op_history ON environment_operations(env_id, created_at, op_id);
CREATE INDEX IF NOT EXISTS idx_environment_exec_history ON environment_executions(env_id, created_at, execution_id);
```

Third anchor: the `TABLES` array. Insert the four table names immediately after the observed RT003 `runtime_consumer_references` entry and before the next pre-existing concern entry. Add lines only.

## 4. Local insertion map — `store/sqlite.ts`

### 4.1 Imports/types

Anchor after the complete observed RT003 `@ecf/contracts` import block. Add a separate ENV002 import block; do not rewrite the existing import:

```ts
import {
  EnvironmentExecutionSchema,
  EnvironmentOperationSchema,
  EnvironmentSchema,
  RuntimeOwnerSchema,
  RuntimeConsumerReferenceSchema,
} from "@ecf/contracts";
import type {
  Environment,
  EnvironmentExecution,
  EnvironmentOperation,
  RuntimeOwner,
  RuntimeConsumerReference,
  Timestamp,
} from "@ecf/contracts";
```

If `Timestamp` or `RuntimeConsumerReference` is already imported after RT003 merge, omit only the duplicate **new** import line; do not alter the pre-existing import block.

Add Store-local records/input types immediately before the `/** The persistence port; SqliteStore is the only MVP implementation. */` anchor. Required exported DTOs:

```ts
export interface EnvironmentCreateClaimInput {
  environment: Environment;
  operation: EnvironmentOperation;
  operationToken: string;
  consumerReference: RuntimeConsumerReference;
  createdAt: Timestamp;
}
export type EnvironmentCreateClaimResult =
  | { kind: "created"; environment: Environment; operation: EnvironmentOperation }
  | { kind: "replay"; environment: Environment; operation: EnvironmentOperation };

export interface EnvironmentFence {
  envId: string;
  opId: string;
  operationToken: string;
  generation: number;
  ownerId: string | null;
  stateVersion: number;
}

export interface EnvironmentReadyFacts {
  owner: RuntimeOwner;
  revisionId: string;
  actualDigest: string;
  rootMaterialized: true;
  enforcerReady: true;
}

export type EnvironmentPurgeStatus = "NONE" | "PENDING" | "DEFERRED";
export class EnvironmentStoreError extends Error {
  readonly code: "validation" | "conflict" | "not_found" | "tombstoned" | "incompatible_schema";
}
```

`EnvironmentReadyFacts` is intentionally positive-only: callers cannot represent `rootMaterialized:false` or `enforcerReady:false` as a successful READY input. Tests must still use direct runtime construction/casts to prove Store validation fails closed.

### 4.2 Store interface methods

Anchor: observed RT003 tail:

```text
  listConsumerReferences(tenant: string, revisionId: string): RuntimeReferenceFact[];
}
```

Insert **before** the closing `}`:

```ts
  // -- ENV002 environment lifecycle ------------------------------------------
  claimEnvironmentCreate(input: EnvironmentCreateClaimInput): EnvironmentCreateClaimResult;
  getEnvironment(envId: string): Environment | undefined;
  listEnvironments(tenant: string, limit: number): Environment[];
  getEnvironmentOperation(opId: string): EnvironmentOperation | undefined;
  claimEnvironmentOperation(input: {
    environment: Environment;
    operation: EnvironmentOperation;
    operationToken: string;
    admittedByEnv001: true;
    createdAt: Timestamp;
  }): EnvironmentOperation;
  recordEnvironmentAllocation(input: {
    fence: EnvironmentFence;
    allocationId: string;
    effectId: string;
    updatedAt: Timestamp;
  }): EnvironmentOperation;
  advanceEnvironmentOperation(input: {
    fence: EnvironmentFence;
    phase: "RUNNING" | "COMPLETED" | "FAILED";
    result?: unknown;
    error?: string | null;
    updatedAt: Timestamp;
  }): EnvironmentOperation;
  commitEnvironmentReady(input: {
    fence: EnvironmentFence;
    facts: EnvironmentReadyFacts;
    updatedAt: Timestamp;
  }): Environment;
  admitEnvironmentExecution(input: {
    fence: EnvironmentFence;
    execution: EnvironmentExecution;
    createdAt: Timestamp;
  }): EnvironmentExecution;
  recordEnvironmentExecutionOutcome(input: {
    fence: EnvironmentFence;
    executionId: string;
    status: "TERMINAL" | "AMBIGUOUS";
    stdoutRef?: string | null;
    stderrRef?: string | null;
    result?: unknown;
    updatedAt: Timestamp;
  }): EnvironmentExecution;
  finalizeEnvironmentDelete(input: {
    fence: EnvironmentFence;
    closure: { kind: "allocation_released"; allocationId: string } | { kind: "confirmed_absent" };
    purgeStatus: "PENDING" | "DEFERRED";
    deletedAt: Timestamp;
  }): Environment;
  listEnvironmentHistory(envId: string, limit: number): {
    operations: EnvironmentOperation[];
    executions: EnvironmentExecution[];
  };
  listNonTerminalEnvironmentOperations(tenant?: string): EnvironmentOperation[];
```

The concrete implementation may add only store-private helper types needed to map rows; public semantics/signatures above must not be weakened.

### 4.3 Schema compatibility startup

Anchor before `export class SqliteStore implements Store`. Add:

```ts
export const ENV002_SCHEMA_VERSION = 1;

export class IncompatibleStoreSchemaError extends Error {
  constructor(readonly persistedVersion: number, readonly supportedVersion: number) {
    super(`control-plane schema ${persistedVersion} is newer than supported ${supportedVersion}`);
    this.name = "IncompatibleStoreSchemaError";
  }
}

function prepareCompatibleSchema(db: DatabaseSync): void {
  const row = db.prepare("PRAGMA user_version").get() as Record<string, unknown> | undefined;
  const persisted = Number(row?.["user_version"] ?? 0);
  if (!Number.isInteger(persisted) || persisted < 0) throw new IncompatibleStoreSchemaError(persisted, ENV002_SCHEMA_VERSION);
  if (persisted > ENV002_SCHEMA_VERSION) throw new IncompatibleStoreSchemaError(persisted, ENV002_SCHEMA_VERSION);
  if (persisted === ENV002_SCHEMA_VERSION) return;
  db.exec("BEGIN IMMEDIATE");
  try {
    db.exec(SCHEMA_SQL);
    db.exec(`PRAGMA user_version = ${ENV002_SCHEMA_VERSION}`);
    db.exec("COMMIT");
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch { /* preserve original */ }
    throw error;
  }
}
```

Constructor exact anchor after the existing single-active admission:

```ts
if (path !== ":memory:") acquireSingleActiveLock(this.db, path);
this.db.exec(SCHEMA_SQL);
```

Insert one line **between** them, no deletion:

```ts
prepareCompatibleSchema(this.db);
```

The existing `this.db.exec(SCHEMA_SQL)` remains idempotent. This ensures newer-version refusal occurs after the single-active lock but before ordinary schema/service use and allows zero-deletion local mutation.

### 4.4 Row mappers and transaction methods

Anchor immediately before the `// Implementation` / `export class SqliteStore implements Store` region. Add strict row mappers that pass decoded objects through `EnvironmentSchema.parse`, `RuntimeOwnerSchema.parse`, `EnvironmentOperationSchema.parse`, and `EnvironmentExecutionSchema.parse`; corrupt durable rows fail closed.

Append the ENV002 class methods after the complete RT003 method block, before the class closing brace. Use the exact RT003 transaction skeleton already present in the merged file: `BEGIN IMMEDIATE` → re-read authority rows → validate → writes → `COMMIT`; catch → rollback → throw typed `EnvironmentStoreError`. Do not execute callbacks or external effects inside the transaction.

Required atomic shapes:

- `claimEnvironmentCreate`: parse Environment/Operation/reference; require CREATE/CREATING; query RT003 revision by id and tenant; resolve `(env_id,idempotency_key)` replay/conflict; insert Environment + CREATE op + **same** `runtime_consumer_references` row in one transaction.
- `claimEnvironmentOperation`: re-read Environment; reject deleted/tombstoned; require exact generation/state_version and no conflicting active op; require caller supplied `admittedByEnv001 === true`; DB partial unique index is race authority; insert operation and set `active_operation_id`/increment state_version atomically.
- `recordEnvironmentAllocation`: re-read active op and exact `allocations` row; allocation consumer/env/generation/owner must match fence; append exact effect identity only, never call allocation code.
- `advanceEnvironmentOperation`: compare all K3 fields; for terminal phase clear matching `active_operation_id` and increment state_version in same transaction.
- `commitEnvironmentReady`: re-read Environment/op/RT003 revision/allocation; require revision tenant and READY record, `facts.actualDigest === runtime_revisions.manifest_digest`, positive-only root/enforcer facts, exact RuntimeOwner identity and no live-owner row; insert owner + READY update + CREATE completion atomically.
- `admitEnvironmentExecution`: require READY, current owner/generation, no active live execution; insert. Partial unique index resolves races.
- `recordEnvironmentExecutionOutcome`: exact fence + execution identity; reject tombstone/stale; update execution only; never touch allocation state.
- `finalizeEnvironmentDelete`: exact DELETE fence; verify closure against `allocations` (`state='released'` and id exact) or prove no allocation row for confirmed_absent; tombstone/end owner/remove only exact `(tenant,revision_id,'environment',env_id)` RT003 consumer row/finish op atomically; never delete revision.
- `listEnvironmentHistory`: hard clamp/reject outside `1..100`; tenant authorization is performed by service and Store query stays scoped to env id. Deterministic order `(created_at DESC, stable id DESC)`.
- `listNonTerminalEnvironmentOperations`: return ADMITTED/RUNNING with `requires_verification=1` projection after reopen; do not mutate or replay effects merely by listing.

## 5. Web service map — `environments.ts`

Create `EnvironmentService` with dependencies:

```ts
export interface EnvironmentServiceDeps {
  store: Store;
  revisions: RuntimeRevisionService;       // 23b62f2db216286a2d49c68a1c6ab8e5da50d4ee-checked
  allocations: AllocationManager;
  now?: () => Timestamp;
  environmentId?: () => string;
  operationId?: () => string;
  operationToken?: () => string;
  ownerId?: () => string;
  executionId?: () => string;
}
```

Required methods: `create`, `get/list`, `claimOperation`, `advancePhase`, `completeOperation`, `commitReady`, `admitExecution`, `recordExecutionOutcome`, `listHistory`, `finalizeDelete`, `reconstructNonTerminalOperations`.

Service rules:
- parse exported ENV001 records/schemas at ingress;
- call `admitEnvironmentOperation` exactly; no duplicate state matrix;
- call RT003 visibility/consumer authority; no second revision registry;
- call ALLOC001 acquire outside Store transaction; no direct pool/lease/provider authority;
- translate Store typed conflicts without retrying effects;
- principal tenant is trusted context, never request-body authority.

## 6. Tests / fixtures

Web tests import `environments.ts` directly, so no package index edit is needed. Required files may be split as:

- `test/environment-lifecycle.test.ts` — P/N, direct construction and service semantics;
- `test/environment-store.test.ts` — Store race/CAS/tombstone/ref retention;
- `test/environment-store-restart.test.ts` — F1/F2 file-backed reopen;
- `test/environment-store-migration.test.ts` — F3/F4 compatibility;
- `test/fixtures/env002/v03-schema.sql` — public-safe historical schema fixture if needed.

Each `describe` owns its temp DB/dir and teardown. Optional Docker/registry smoke is separately gated and cannot substitute for Store/domain oracles.

## 7. Builder order

1. Controller binds RT003 merge + exact base and validates these anchors.
2. Web Builder: L3 → oracle tests/direct adversarial tests → new Environment service. Push web code; **do not touch S1 shared files**.
3. Local S1 Builder: mechanically add the mapped schema/sqlite pieces, zero deleted lines, run only checks authorized by its dispatch, push combined code C.
4. Local Validator: clean WSL gates on C; evidence-only E under `verify/v0.4-env002/**`.
5. Fresh independent Web Reviewer on exact candidate.

## 8. Hard exclusions

No contract edits, index/composition edits, allocator internals, provider calls, gateway/runner, checkpoint codec, Release/Resume orchestration, API/UI, fake Job rows, root manifests, automatic replay, registry deletion, HA/multi-active or Version Closure claims.
