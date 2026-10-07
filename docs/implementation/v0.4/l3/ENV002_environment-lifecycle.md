# ENV002 Environment Lifecycle — L3 Implementation Evidence

Status: **Builder implementation evidence only**. This document does not claim independent review, Version Closure, Release PASS, or any validator gate result for the Web step.

## 1. Binding and scope

- Task: `kaicreator-mm/runx#122`
- Dispatch: `v0.4-ENV002-B2`
- Operator: `chatgpt-web:runx-builder`
- Task branch start: `411533dfda2b0cfdfeece6a2615974e531915bca`
- Integration SHA at dispatch: `23b62f2db216286a2d49c68a1c6ab8e5da50d4ee`
- Execution Pack: `60119155b207f91a238a7da3dadaf85027def81b:docs/implementation/v0.4/execution-packs/ENV002/23b62f2d/`
- Local Store step: `v0.4-ENV002-B1`, code C `be5bd93b47867606e3fb1f6d8fa689bf3e335464`, evidence head `411533dfda2b0cfdfeece6a2615974e531915bca`
- B1 evidence: `verify/v0.4-env002/run-20261003-codex-b1/`

B2 changes only new files:

- `packages/control-plane/src/environments.ts`
- `packages/control-plane/test/environment-lifecycle.test.ts`
- `docs/implementation/v0.4/l3/ENV002_environment-lifecycle.md`

No contract, Store/schema, package manifest, index barrel, gateway, runner, provider, API/UI, checkpoint codec, Release/Resume orchestration, or registry-GC file is changed.

## 2. Authority composition

`EnvironmentService` is an orchestration boundary, not a second state machine.

| Concern | Existing authority | B2 use |
|---|---|---|
| Environment records/admission | ENV001 `@ecf/contracts` | Parse exported schemas; call `admitEnvironmentOperation(...)` exactly |
| Runtime revision | RT003 `RuntimeRevisionService` + RT003 Store rows | `getRevision(...)` before Create/READY; Store re-reads revision in transaction |
| Allocation | ALLOC001 `AllocationManager` + allocation rows | `acquireEnvironment(...)` once after durable Create claim; no pool/lease/provider calls |
| Durable CAS / tombstone / owner / consumer ref | B1 `Store` methods | Consume exact typed methods; never reassemble their transaction kernels |
| Command execution record | ENV001 + B1 Store | Admit/outcome against exact fence; terminal outcome never releases allocation |
| Delete closure | ALLOC001 fact + B1 Store | Accept typed closure only; service never invokes release |

### Create order

1. Trusted principal supplies tenant context.
2. RT003 `getRevision(...)` must return a same-tenant READY revision.
3. Service canonicalizes immutable Create input with `environmentOperationInputHash`.
4. Default Environment identity is deterministic from `(tenant, requestKey)`. Therefore same key/different input targets the same durable Environment and conflicts instead of minting a second Environment.
5. Service constructs ENV001 `Environment` + `CREATE` operation and exact RT003 `RuntimeConsumerReference`.
6. `Store.claimEnvironmentCreate(...)` atomically commits Environment + operation + consumer reference.
7. Only after that method returns does the service call `AllocationManager.acquireEnvironment(...)`.
8. Allocated/pending ALLOC001 truth is attached through `Store.recordEnvironmentAllocation(...)` using the exact allocation id, owner id and acquire effect key.
9. Same-key/same-input Create replay returns the durable claim with `operationToken=null` and never invokes ALLOC001 again.

The optional ID factories are test/controlled overrides. If an override participates in an idempotent path it must itself be stable for that logical request. Production defaults are deterministic.

### Non-CREATE operation order

1. Read and authorize the current Environment.
2. Observe an already-durable same idempotency key first. Same kind+hash returns the existing operation; changed immutable input fails closed. The observation is unbounded and durable (P1, #196): the key resolves through the Store's unique (env, key) operation identity at any history age — never only within the 100-entry history window, which stays on display/listing paths and the latest-execution admission observation.
3. For a new operation, require exact expected `state_version`.
4. Read latest execution observation and call ENV001 `admitEnvironmentOperation(...)`.
5. Construct the frozen ENV001 operation shape.
6. `Store.claimEnvironmentOperation(...)` re-runs admission and currentness under its transaction and increments durable `state_version`.

### READY

`EnvironmentService.commitReady(...)` accepts only `EnvironmentReadyFacts`. It requires positive root/enforcer facts, parses the exact `RuntimeOwner`, checks current visible RT003 revision/digest, then delegates to `Store.commitEnvironmentReady(...)`. The Store remains the transaction authority for:

- K3 fence;
- exact RT003 tenant/READY/digest;
- exact live ALLOC001 allocation identity;
- one-live-owner invariant;
- atomic owner attach + READY + active-op completion.

### Execution

`admitExecution(...)` builds only the ENV001 execution record. `recordExecutionOutcome(...)` changes only the execution record through the Store. Neither method calls allocator release, provider, node or storage code.

### Delete

`finalizeDelete(...)` accepts only:

- `{kind:"allocation_released", allocationId}`; or
- `{kind:"confirmed_absent"}`.

It does not call `AllocationManager.releaseEnvironment`. The Store validates ownership closure, tombstones the Environment, ends the owner, completes DELETE, and removes only that Environment's RT003 consumer reference.

### Restart/reconstruction

`reconstructNonTerminalOperations(...)` performs exactly one Store projection. It returns verification-required non-terminal operations and invokes no allocator/provider/node/storage effect. It grants no operation token.

## 3. Failure handling

- Store typed failures become `EnvironmentServiceError` without retrying any external effect.
- RT003 absent/cross-tenant/non-READY input rejects before durable Environment or allocation effect.
- An allocator exception after the durable claim is not automatically replayed. The durable non-terminal operation remains reconstructable for verification.
- An allocation result that already has a durable allocation row is CAS-recorded; a later fence failure is surfaced and the allocator is not called again by that path.
- Tombstoned Environment mutation paths reject. Normal `get/list` hide tombstones.
- A replay is observation-only: no fresh writer token is granted. This holds at any operation history age (P1, #196): a key aged out of the 100-entry history window still replays (same input) or conflicts (different input) — it is never re-admitted with a fresh token.
- History/list inputs are bounded to 1..100.

## 4. Test ownership

B1 Store/direct construction tests are authoritative for database transactions, raw uniqueness, migration and reopen behavior:

`packages/control-plane/test/environment-store.test.ts`

B1 exact evidence and test mapping:

`verify/v0.4-env002/run-20261003-codex-b1/coverage.txt`

B2 adds service-only oracles:

`packages/control-plane/test/environment-lifecycle.test.ts`

These tests use the real B1 `SqliteStore`, a minimal RT003 read port backed by the same Store, and an injected ALLOC001 fake whose `acquireEnvironment` writes real allocation rows. That makes effect ordering observable without creating a second scheduler/provider authority.

## 5. Kernel / oracle coverage

| ID | Code authority | Test/evidence |
|---|---|---|
| K1 / DC-K1-OPS | B1 `claimEnvironmentOperation` + partial unique index | B1 `ENV002-DC-K1-OPS`; service uses Store claim only |
| K1 / DC-K1-OWNER | B1 `commitEnvironmentReady` + partial unique index | B1 `ENV002-DC-K1-OWNER`; B2 P2 reaches same public boundary |
| K2 / DC-K2 | `EnvironmentService.claimOperation` exact `admitEnvironmentOperation`; B1 re-check | B1 `ENV002-DC-K2 + ENV002-N3`; B2 `ENV002-N3` |
| K3 / DC-K3 | B1 `guardEnvironmentFence`; B2 passes complete `EnvironmentFence` only | B1 DC-K3/N6; B2 `ENV002-DC-K3 ENV002-DC-M2` |
| K4 / DC-K4 | B1 tombstone guards/list filter; B2 hides/rejects | B1 N4/DC-K4/reopen; B2 P4/N4 |
| K5 / DC-K5 | B2 positive READY checks + B1 transactional re-read | B1 DC-K5; B2 `ENV002-P2 ENV002-DC-K5` |
| K6 / DC-K6 | B1 `finalizeEnvironmentDelete` exact ref deletion | B1 P4/DC-K6/F5; B2 P4/K6/F5 |
| P1 | B2 `create` + B1 claim/record methods | B1 P1; B2 `ENV002-P1 ENV002-P3 ENV002-DC-M1 ENV002-DC-M3` |
| P2 | B2 `commitReady` + B1 commit | B1 P2; B2 P2/DC-K5 |
| P3 | deterministic Create identity; pre-admission operation idempotency observation; B1 transaction authority | B1 P3/N2; B2 P1/P3 and P3/N2 |
| P4 | B2 claim DELETE + `finalizeDelete`; no release orchestration | B1 P4/DC-K6/F5; B2 P4/N4/K6/F5 |
| P5 | B2 auth/bounds + B1 deterministic Store order | B1 P5; B2 P5 |
| N1 | B1 current active-slot transaction/index authority | B1 N1/DC-K1-OWNER |
| N2 | B2 same-key changed-hash precheck + B1 same check | B1 P3/N2; B2 P3/N2 |
| N3 | B2 exact ENV001 predicate + B1 re-check | B1 DC-K2/N3; B2 N3 |
| N4 | B2 tombstone reject/hide + B1 guards | B1 N4/DC-K4; B2 P4/N4 |
| N5 | B1 active operation guard | B1 N5 |
| N6 | B1 full fence; B2 never weakens it | B1 DC-K3/N6; B2 DC-K3 stale-state case |
| N7 | B2 RT003 preflight before claim/effect; B1 transaction re-check | B1 N7; B2 N7 absent/cross/non-READY |
| F1 | B1 file-backed reopen projection | B1 F1 |
| F2 | B1 partial Create durable allocation + reconstruction; B2 reconstruction has zero allocator calls | B1 F2/DC-M2; B2 P1/DC-M3 reconstruction assertion |
| F3 | B1 future `user_version` refusal | B1 F3 |
| F4 | B1 additive v0.3 migration/reopen | B1 F4 |
| F5 | B1 exact consumer deletion; B2 retains another job ref and revision | B1 F5/DC-K6; B2 P4/K6/F5 |
| DC-M1 | No Job API/row in service; full service lifecycle checks jobs ledger unchanged | B1 DC-M1; B2 P1/DC-M1 and P4/DC-M1 assertion |
| DC-M2 | Reconstruction only reads `listNonTerminalEnvironmentOperations` | B1 F1/F2/DC-M2; B2 DC-K3/DC-M2 |
| DC-M3 | Store inputs remain data-only; allocator invoked only after claim returns | B1 DC-M3; B2 P1/DC-M3 fake observes claim+ref before effect |
| X1 | B1 independent fence falsification | B1 X1/DC-K3 |
| X2/X3 | Frozen-authority/currentness checks | B1 `authority-checks.txt` |
| X4 | exact allocation/effect identity | B1 P1/X4; B2 Create records exact ALLOC001 result |
| E1/E2 | real file-backed / WSL-root oracles | B1 gated evidence under `verify/v0.4-env002/run-20261003-codex-b1/` |
| E3 | optional registry smoke | NOT_APPLICABLE under current binding |

## 6. REVIEW_CHECKLIST coverage (01–66)

The B1 evidence remains the source for already-executed Store/host facts. Rows below describe combined B1+B2 implementation coverage; they are not fresh validator results.

| # | Combined coverage |
|---:|---|
| 01 | Dispatch/currentness rechecked before B2 claim: task head `411533df...`, integration `23b62f2d...`; final PR must bind B2 code C. |
| 02 | Bound manifest/execution pack already validated by B1; B2 consumes the same pack and introduces no placeholder. |
| 03 | B2 imports only merged ENV001/RT003/ALLOC001 public authorities and B1 Store. |
| 04 | ALLOC001 is consumed only through `AllocationManager.acquireEnvironment`; no duplicate allocator is introduced. |
| 05 | No CHK002 implementation is added; S1 order remains unchanged. |
| 06 | B2 changes no frozen PRD/L2/Task Pack/contract semantics. |
| 07 | PASS by write-set design: only new `environments.ts`, lifecycle test and focused L3. |
| 08 | B1 local Store write set unchanged. |
| 09 | B1 zero-deletion Store evidence unchanged. |
| 10 | No contracts/index/manifests/gateway/runner/API/UI change in B2. |
| 11 | B1 is sole ENV002 DDL owner; B2 adds no table. |
| 12 | B1 remains sole ENV002 persistence implementation. |
| 13 | K1–K6 direct cases remain in B1; B2 adds service K2/K3/K5/K6 paths. |
| 14 | Direct Store/schema constructor tests remain B1-owned and bypass service. |
| 15 | K1 second-op/owner database authority remains B1-owned. |
| 16 | B2 calls exact `admitEnvironmentOperation`; B1 rechecks durable state. |
| 17 | B2 always passes complete fence; B1 independently rejects stale token/generation/owner/version. |
| 18 | B2 mutation helpers reject tombstones and normal reads hide them; B1 callback/reopen guards remain. |
| 19 | B2 requires positive root/enforcer plus exact RT003 digest; B1 re-verifies transactionally. |
| 20 | B2 never deletes revision/ref directly; B1 exact delete preserves other consumers. |
| 21 | B2 service tests cover no Job, no effect replay, allocator-after-claim; B1 direct M1/M2/M3 remain. |
| 22 | B2 P1 Create reaches durable CREATING+allocation path. |
| 23 | B2 P2 commits READY with complete facts. |
| 24 | B2 P3 Create/operation replay observes same durable op without effect. |
| 25 | B2 P4 claims DELETE and finalizes only after explicit closure. |
| 26 | B2 P5 authorizes and bounds history; B1 supplies deterministic order. |
| 27 | N1 remains transaction/index-owned by B1. |
| 28 | B2 N2 changed immutable input conflicts before a second claim/effect. |
| 29 | B2 N3 proves Execute-during-Creating is rejected through ENV001. |
| 30 | B2 N4 rejects post-tombstone mutation; B1 proves callbacks/list/reopen. |
| 31 | N5 remains B1 active-slot authority. |
| 32 | B2 stale state_version reaches B1 K3 and is rejected. |
| 33 | B2 N7 absent/cross/non-READY revision rejects before durable/effect. |
| 34 | F1 real file-backed reopen evidence remains B1-owned. |
| 35 | F2 B1 preserves partial allocation; B2 reconstruction performs zero allocator calls. |
| 36 | F3 newer schema refusal remains B1-owned. |
| 37 | F4 v0.3 additive migration remains B1-owned. |
| 38 | B2 F5 service lifecycle retains another consumer/ref; B1 owns transactional deletion. |
| 39 | File-backed F1/F3/F4 are B1 real fixtures, not replaced with memory-only B2 assertions. |
| 40 | Version/DDL transaction behavior remains untouched from B1. |
| 41 | B2 Create calls B1 atomic `claimEnvironmentCreate` exactly once before effect. |
| 42 | B2 allocator fake observes durable Environment+consumer ref before `acquireEnvironment`; exact result is recorded by Store. |
| 43 | B2 `commitReady` delegates to B1 transaction that re-reads RT003+ALLOC001. |
| 44 | B2 execution outcome test observes allocation remains live; B1 owns transaction proof. |
| 45 | B2 `finalizeDelete` accepts closure only and never calls allocator release. |
| 46 | B1 exact reference deletion remains unchanged; B2 verifies another consumer and revision remain. |
| 47 | B2 reconstruction calls only Store and grants no token/effect. |
| 48 | No codec/node/gateway/Release/Resume/provider/registry-GC behavior is imported or implemented. |
| 49 | B1 DDL anchor order remains unchanged. |
| 50 | B1 partial unique indexes remain database authority. |
| 51 | B1 positive-only type remains; B2 also runtime-checks forced false values. |
| 52 | B1 single-active constructor ordering remains untouched. |
| 53 | B1 compatibility helper remains untouched. |
| 54 | B1 idempotent `SCHEMA_SQL` path remains untouched. |
| 55 | RT003/ALLOC001 methods/DDL are consumed, not renamed/duplicated. |
| 56 | Real file-backed suite/gating remains B1-owned. |
| 57 | WSL/host facts remain B1 builder evidence only; B2 makes no host claim. |
| 58 | Optional Docker/registry smoke remains NOT_APPLICABLE for this binding. |
| 59 | No B2 Docker/registry fixture exists. |
| 60 | No host networking/socket/credential path exists in B2. |
| 61 | This L3 maps exact RT003/ALLOC001/Store interfaces, CAS transport and all K/P/N/F/DC IDs. |
| 62 | This document plus B1 coverage maps every checklist/oracle to code/test ownership. |
| 63 | B2 must finish with exact code commit C; no evidence-only commit is created by ChatGPT Web. |
| 64 | B1 gates are recorded PASS for B1 C only; B2 Web does **not** claim fresh typecheck/vitest/root-gate PASS. Validator must run them on B2 C. |
| 65 | B2 service tests include exact ENV002 IDs; no secret/credential material is added. |
| 66 | No cloud/provider/registry durability, independent-review, Version Closure or Release PASS is inferred. |

## 7. Validator handoff

The successor validator must use exact B2 code commit C from the task branch and run the bound five commands/environment gates from the Execution Pack. B1 results are predecessor evidence only and cannot be promoted to B2 gate PASS.

Required current-target checks include:

- B2 exact HEAD/tree and PR base `version/v0.4.0`;
- write set contains only the three allowed new files;
- control-plane typecheck;
- control-plane vitest including `environment-lifecycle.test.ts`;
- root typecheck;
- root test;
- real file-backed/WSL gates per pack;
- exact `TEST_MATRIX.yaml` and `REVIEW_CHECKLIST.md` coverage/currentness.

No merge is authorized by this Builder artifact.
