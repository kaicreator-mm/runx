# ENV002 implementation map — Environment Lifecycle

Execution is bound by `MANIFEST.yaml` to an exact `version/v0.4.0` base after all four prerequisite completion identities are merged. The file/export map below is the required starting map; the Controller must re-read the same paths on the bound base before Builder authorization.

## 1. Actual seams observed on analysis base `dbbf0dfad67c70d18b496fc8bd2ed806ea1d5c4a`

### ENV001 — read only

`packages/contracts/src/environment.ts` already contains the public durable records and predicates ENV002 must consume, including:

- `EnvironmentSchema` / `Environment` with `state`, `generation`, `state_version`, current owner/checkpoint, active operation and tombstone fields;
- `RuntimeOwnerSchema` / `RuntimeOwner` with allocation, owner/generation, actual digest, workspace instance, capability/enforcer and `ended_at`;
- `EnvironmentOperationSchema`, `EnvironmentOperationKindSchema`, `EnvironmentOperationPhaseSchema`, `isEnvironmentOperationActive`, `environmentOperationInputHash`, `resolveEnvironmentIdempotency`;
- `EnvironmentExecutionSchema`, execution terminal/idle helpers;
- `admitEnvironmentOperation(...)`, the sole frozen state/admission matrix predicate;
- `EnvironmentAllocationPort` and the Environment allocation consumer identity.

ENV002 imports these exports; `packages/contracts/**` is S0/read-only.

### CHK001 — read only

`packages/contracts/src/checkpoint.ts` already owns `WORKSPACE_CONTRACT_VERSION`, workspace-root/layout validation, checkpoint descriptors and publication predicates. ENV002 stores opaque current checkpoint identity/counters required by ENV001 but does not implement capture, archive/PAX, object storage, restore or publication.

### RT001/RT003 consumer reference — read only input, Store composition

`packages/contracts/src/runtime-revision.ts` defines `RuntimeConsumerReference{tenant,revision_id,consumer_kind,consumer_id}`, `canConsumeRuntimeRevision(...)` and `isRuntimeRevisionPurgeEligible(...)`. The RT003 pack at `docs/implementation/v0.4/execution-packs/RT003/DRAFT/` places the durable revision service in `packages/control-plane/src/runtime-revisions.ts` and plans consumer-reference persistence in the shared Store. ENV002 must re-verify the merged RT003 names/exports, call its READY/visibility read authority, and reuse its exact consumer-reference storage. No second runtime registry/reference ledger is allowed.

### ALLOC001 seam — read only input

The current read-only ALLOC001 PR #142 head observed by this analysis defines `packages/control-plane/src/allocation.ts`, deriving the Environment identity from the merged `EnvironmentAllocationPort`, and adds durable `allocations` truth to the existing Store. Its current `store/schema.ts` fragment adds one `allocations` table plus uniqueness for one live Environment allocation per generation/effect identity. ENV002 must re-read the merged ALLOC001 commit and consume the final Environment acquire/release/ownership observation surface; it must not edit allocator internals or create a second allocation table.

### Shared Store S1

At the analysis base:

- `packages/control-plane/src/store/schema.ts` is one additive `SCHEMA_SQL` string plus `TABLES`. This is the exact DDL/registration surface.
- `packages/control-plane/src/store/sqlite.ts` defines the `Store` interface, row mappers and `SqliteStore`. Its constructor enables foreign keys, performs file-backed single-active admission, then executes `SCHEMA_SQL`. State-transition guards currently live above the DAO.
- `packages/control-plane/src/index.ts` exports Store/schema and existing control-plane services. It stays read-only for ENV002; WIR001 owns production composition and no public package-root export is required to implement the internal concern.

S1 order is `RT003 -> ALLOC001 -> ENV002 -> CHK002`. Therefore the bound ENV002 code must start from schema/sqlite containing the actual merged RT003 and ALLOC001 fragments, append only ENV002's concern, and leave CHK002 absent.

## 2. Cohesive service placement

Default implementation: `packages/control-plane/src/environments.ts`.

Recommended internal dependency shape (names are F1 internal choices; semantics are fixed):

```text
EnvironmentServiceDeps
  store: Store
  revisions: merged RT003 read/visibility service or narrow injected port
  allocations: merged ALLOC001 Environment allocation seam
  clock/idFactory/opTokenFactory: deterministic testable helpers

EnvironmentService
  create(...)
  get/list(...)
  claimOperation(...)
  advancePhase(...)
  completeOperation(...)
  commitReady(...)
  admitExecution(...)
  recordExecutionOutcome(...)
  listHistory(...bounded...)
  finalizeDelete(...ownershipClosureFact...)
  reconstructNonTerminalOperations()
```

Do not add HTTP/auth parsing. A trusted principal shape may be local to the service (`tenant`, deliberate admin bit) and must always derive visibility scope from authenticated context, never request-body tenant.

## 3. Environment tables and constraints

Add the following concern-owned logical tables in `store/schema.ts` (exact names may be changed only at binding to avoid a merged collision; semantics may not change):

1. `environments` — ENV001 Environment fields plus purge status. Primary `env_id`; tenant/revision identity; state/generation/state_version/current owner/current checkpoint/next checkpoint revision/active op/deleted time.
2. `environment_runtime_owners` — serialized/columnized RuntimeOwner; partial unique index on `env_id` where `ended_at IS NULL` proves at most one live owner.
3. `environment_operations` — operation id/token, env, expected generation/state version, kind, idempotency key/input hash, phase, pinned owner/checkpoint, effect/result/error. Unique `(env_id,idempotency_key)` plus a partial unique active-op index on `env_id` for `ADMITTED|RUNNING`.
4. `environment_executions` — execution identity/fences/spec/status/private refs/result. Partial unique live-execution index on `env_id` for `ACCEPTED|STARTED`.

Use foreign keys/transactional checks against the actual merged RT003 reference/revision tables and ALLOC001 allocation identity where compatible with their final schema. Do not invent a cross-concern duplicate table merely to get a foreign key.

## 4. Store methods / atomic boundaries

Extend `Store` + `SqliteStore` only with cohesive ENV002 methods. Service-level sequences that must be atomic are single Store methods, not multiple unguarded calls:

- `claimEnvironmentCreate(...)`: idempotency check + Environment CREATING + CREATE op + RT003 Environment ConsumerReference in one transaction;
- `recordCreateAllocation(...)`: current op/generation/state_version CAS recording the exact merged ALLOC001 allocation/effect observation;
- `claimEnvironmentOperation(...)`: tombstone/tenant/current-state/active-op/idempotency admission in one transaction using the service's ENV001 admission verdict;
- `advanceEnvironmentOperation(...)` / terminal equivalent: exact env/op-token/generation/owner/state_version CAS;
- `commitEnvironmentReady(...)`: current CREATE fence + exact READY RT003 revision digest check + all four K5 facts + one live RuntimeOwner + Environment READY/op completion in one transaction;
- `admitEnvironmentExecution(...)`: READY/idle/current-owner/no-conflict check + single live execution insert;
- `recordEnvironmentExecutionOutcome(...)`: exact callback fence; tombstone/stale callbacks mutate zero rows;
- `finalizeEnvironmentDelete(...)`: current DELETE fence + typed ownership closure + tombstone/owner end + removal of only this Environment's RT003 ConsumerReference + purge PENDING/DEFERRED atomically;
- bounded `listEnvironmentHistory(...)` and `listNonTerminalEnvironmentOperations(...)` restart view.

External ALLOC001 actions and all future ENV003/node actions happen outside these transactions.

## 5. Schema compatibility gate

The current base executes `SCHEMA_SQL` directly and has no explicit compatibility version gate. ENV002-F3/F4 require adding one in the S1 `sqlite.ts` startup path without destructive migration:

- read an explicit SQLite schema compatibility version before normal use;
- reject `persisted_version > supported_version` with a distinct typed/startup error;
- for supported older versions (including v0.3/unversioned baseline), apply only additive migration in a transaction and advance the compatibility version after successful DDL;
- preserve file-backed single-active admission and existing error classification;
- never auto-downgrade or drop unknown state.

If merged RT003/ALLOC001 introduce a version mechanism first, ENV002 must extend that mechanism instead of creating a second one.

## 6. Oracle → code map

- `ENV002-K1 / P1 / N1`: partial unique live-owner/live-op constraints + create/op claim transactions.
- `ENV002-K2 / N3 / N5`: `admitEnvironmentOperation(...)` used as the sole state matrix; Store race guard remains authoritative.
- `ENV002-K3 / N6`: all phase/terminal/READY/callback writes use the full currentness fence.
- `ENV002-K4 / N4`: deleted/tombstoned predicate checked by every claim/callback and normal list query.
- `ENV002-K5 / P2`: one atomic READY method verifies all four positive facts and the immutable RT003 revision digest.
- `ENV002-K6 / P4 / F5`: exact single ConsumerReference removal; RT003 reference truth retains shared revisions.
- `ENV002-P3 / N2`: `(env,idempotency_key)->input_hash` replay/conflict transaction.
- `ENV002-P5`: bounded tenant history query.
- `ENV002-N7`: RT003 READY/visibility check before create transaction/effect.
- `ENV002-F1/F2`: file-backed reopen and durable effect/ownership reconstruction with no replay.
- `ENV002-F3/F4`: startup schema-version refusal + additive v0.3 compatibility migration.

## 7. Builder order

1. Claim-time verify exact manifest/base/dependencies/S1 holder; any placeholder, predecessor drift or unmapped Store collision stops execution.
2. Write `docs/implementation/v0.4/l3/ENV002_environment-lifecycle.md` first: exact merged RT003/ALLOC001 types, table DDL, transaction/CAS predicates, migration version and oracle ownership.
3. Write oracle-named tests first, especially N1/N2/N6 races/currentness, F1/F2 reopen, F3/F4 migration and F5 reference retention.
4. Add additive S1 schema/Store methods, then the Environment service. No external effect inside a DB transaction.
5. Web Builder pushes code commit C without gate claims. zcode Local Validator runs the bound gates on C in clean WSL and may add only `verify/v0.4-env002/**` evidence E.
6. A separate fresh Strong-capable Web Reviewer reviews exact E (or C if no evidence commit). Controller alone authorizes merge.

## 8. Hard exclusions

No edits to contracts, allocator internals, RT003 internals, gateway/runner/server composition, checkpoint capture/restore codec, Release/Resume workflows, API/UI, scheduler/lease semantics, fake Job rows, provider calls, root manifests/lockfile, registry deletion, automatic replay, HA/multi-active, INT001/VAL001/Release claims.
