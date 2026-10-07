# ALLOC001 — Implementation Map

> **BOUND — authoritative state (Controller reconciliation, 2026-10-02).** This pack is bound to `version/v0.4.0@2e2720caeb6832b0292382dbb2b94709490afd0c` (pack commit `d23ae3e9b15432daf589eb778290371ea2fc8668`; dependency completion RT001@72c404c2964a9c2ca486caaf80948fe81a51cfa4, ENV001@2e2720caeb6832b0292382dbb2b94709490afd0c) and is `PACK_CURRENT` for its builder dispatch. Any wording below that calls this pack a DRAFT, unbound, advisory, non-executable or `PACK_INVALID` describes the pre-binding preparation state and is superseded by this banner. Placeholder checks refer only to literal `<BIND_AT_…>` tokens; none remain.

This map was built against `version/v0.4.0@3a1250e65aa8ef8ee1150c105306ffece7517c0e` (tree `373329be74439ea23277bdf613cc51c27a4d5d3b`). It must be rechecked when ENV001 merges and the Controller binds the final Execution Pack.

## 1. Proposed concern-owned module

### `packages/control-plane/src/allocation.ts` — NEW, ALLOC001-owned

Purpose: one internal control-plane allocation entry that adapts the existing Scheduler/LeaseManager/PoolManager authority for `job` and `environment` consumers.

Recommended internal surface (names may be refined within F1; semantics may not):

- `AllocationManager`
- `acquire(...)`
- `release(...)`
- `reconcile(...)` / restart recovery helper if needed
- internal allocation result/release-result types only when they do not duplicate the merged ENV001 public contract

Do **not** create public schemas that compete with `@ecf/contracts`. Consume merged ENV001 types once bound.

## 2. Existing production seams allowed to change

### `packages/control-plane/src/scheduler.ts`

Current exact names:

- `Scheduler`
- `SchedulerDeps`
- `tick()`
- `placeJob()`
- `tryFixedPool()`
- `tryElasticStage()`
- `tryAcquireElastic()`

Adaptation intent:

- Keep `tick()` and Job lifecycle authority.
- Keep the exact placement stage ordering and current evidence construction.
- Route the allocation portion through the shared concern without introducing another queue/scheduler.
- Keep Job-specific transition/assignment/evidence adaptation at the Job boundary where required for K5.

The implementation must not move Environment lifecycle semantics into Scheduler.

### `packages/control-plane/src/leases.ts`

Current exact names:

- `LeaseManager`
- `CreateLeaseInput`
- `createWriteAhead()`
- `acquire()`
- `acquireToken()`
- `release()`
- `bindFixedPool()`
- `bumpEpoch()`

Relevant durable Store seam already available:

- `Store.findLiveLeaseByIdempotencyKey(idempotencyKey, purpose)`

Adaptation intent:

- Reuse existing write-ahead/provider lifecycle behavior.
- Add only the minimum recovery/idempotency helper needed so an ALLOC001 restart can find/reuse a live lease/effect rather than minting a second provider effect.
- Preserve `leaseAcquireToken(lease_id, epoch)` behavior from contracts.
- Do not change provider-facing state-machine semantics unless required to expose truthful existing state to the allocation layer.

### `packages/control-plane/src/pool.ts`

Current exact names:

- `PoolManager`
- `allocate()`
- `release()`
- `offers()`
- `stateSnapshot()`
- `checkStaleness()`
- `PoolManager.byLeastUtilized()`

Adaptation intent:

- Keep PoolManager as the sole fixed-pool capacity mutation authority.
- Add only narrowly necessary allocation/reconciliation support; no parallel counter or second pool registry.
- K4 recovery must not blindly replay `allocate()` against already-persisted counters.

## 3. S1 durable allocation fragment

### `packages/control-plane/src/store/schema.ts`

Current shared registration point:

- `SCHEMA_SQL` — all SQLite DDL is registered here using `CREATE TABLE IF NOT EXISTS`.
- `TABLES` — current table inventory.

ALLOC001 may add its allocation table/index fragment here **only while Controller confirms ALLOC001 holds S1**. The table name is an implementation choice, but `allocations` is the preferred focused name if no bound-base predecessor already occupies it.

Required durable semantics, independent of exact column names:

- stable allocation identity;
- consumer kind/id/generation;
- immutable acquire effect key/input identity sufficient for N1;
- fixed-pool reservation identity/capacity or lease_id+epoch;
- owner fence required by N2/P4;
- lifecycle truth that distinguishes intent/live/releasing/released/ambiguous;
- release effect identity/current release outcome;
- node/placement linkage sufficient for restart/accounting;
- DB-enforced uniqueness for one live allocation per consumer generation where practical;
- indexes sufficient for effect-key replay and restart live-allocation scans.

### `packages/control-plane/src/store/sqlite.ts`

Current exact shared surface:

- record interfaces colocated above `Store`;
- `Store` interface;
- `SqliteStore` implementation;
- constructor executes `SCHEMA_SQL` after single-active admission;
- `insertLease`, `getLease`, `listLeases`, `updateLease`, `findLiveLeaseByIdempotencyKey`;
- `upsertPoolNode`, `getPoolNode`, `listPoolNodes`, `allocatePoolCapacity`, `releasePoolCapacity`.

ALLOC001 additions should be a cohesive allocation DAO fragment (record shape + Store methods + SqliteStore implementation), not an alternate repository/state service. Binding must re-map if an earlier S1 holder changes this file.

## 4. Contract inputs — read only

### RT001 merged authority: `packages/contracts/src/runtime-revision.ts`

Verified on draft base:

- `RUNTIME_REVISION_CONTRACT_VERSION`
- `RuntimeRevisionRequirementsSchema` / `RuntimeRevisionRequirements`
- `RuntimeRevisionRecordSchema` / `RuntimeRevisionRecord`
- `RuntimeConsumerReferenceSchema`
- `projectRuntimeRevision()`
- `projectRuntimeRevisionDescription()`

ALLOC001 may consume explicit platform/requirements facts; it must not infer kernel/libc/platform from a digest and must not create an Environment-private runtime identity.

### ENV001 pending merge: `packages/contracts/src/environment.ts`

Observed on ENV001 Phase-A head `2ce6dbc8c03484c5a522447c0010de9ce4de524e` only; **not binding authority yet**:

- `AllocationRefSchema` / `AllocationRef`
- `AllocationConsumerSchema` / `AllocationConsumer`
- `EnvironmentAllocationConsumer`
- `EnvironmentAllocationPort`
- `EnvironmentSchema`, `RuntimeOwnerSchema` and fencing predicates used by later lifecycle owners

Current Phase-A `EnvironmentAllocationPort` documents allocation delegation to existing scheduler/LeaseManager authority. The Controller must verify the final merged names/signatures before changing this draft to a bound pack. ALLOC001 does not edit the contract.

### Existing lease/provider contracts: `packages/contracts/src/lease.ts`

Verified exact names:

- `ComputeLeaseSchema` / `ComputeLease`
- `leaseAcquireToken()` — deterministic over `lease_id + epoch`
- `AcquireResult`
- `ReleaseResult`
- `releaseSucceeded()`

Implication for F1: once a live write-ahead lease exists, restart recovery must preserve/reuse that lease identity/epoch if it resumes the same provider effect.

## 5. Read-only legacy behavior seams

### `packages/control-plane/src/agent-gateway.ts`

Current exact terminal seam:

- `AgentGateway.handleTerminal()` deletes assignments, finalizes evidence/gate state, then:
  - fixed pool: `PoolManager.release(selected.node_id, selected.vcpu, selected.memory_gib)`;
  - elastic: `LeaseManager.release(lease_id)`.

**No edits permitted in ALLOC001.** This is the compatibility boundary proving Generic Job terminal semantics remain unchanged. Environment terminal semantics belong to later ENV ownership.

### `packages/control-plane/src/server.ts`

Read-only composition root for this task. Do not widen the task merely to expose a new module. Scheduler may adapt its existing dependencies internally; later wiring owners consume the shared entry where required.

## 6. Existing fake/test seams

### `packages/control-plane/test/fakes.ts` — consume unchanged unless binding explicitly broadens the write set

Verified names:

- `TestClock`
- `FakeLeaseEngine`
  - `calls`
  - `acquireResults`
  - `releaseResults`
  - `onAcquire`
  - `callsOf()`
- `FakeOfferEngine`
- `FakeProvider`
- `makeSpec()`
- `makeOffer()`
- `makeNode()`
- `makeHarness()`

Use `FakeLeaseEngine.onAcquire` to prove P2 write-ahead ordering. Use fake release failure/timeout-shaped results for F3. No real provider call is authorized.

### New ALLOC001-owned tests

- `packages/control-plane/test/allocation.test.ts`
  - P1/P2/P3/P4
  - N1/N2/N3/N4
  - F3
- `packages/control-plane/test/allocation-restart.test.ts`
  - F1/F2 using a temporary file-backed SQLite Store/reopen sequence

### Existing read-only regression sentinels

- `packages/control-plane/test/scheduler.test.ts`
  - fixed-pool-first, overflow to Spot, on-demand policy, placement evidence.
- `packages/control-plane/test/leases.test.ts`
  - write-ahead before engine call, deterministic acquire token, release idempotency/failure behavior.
- `packages/control-plane/test/pool.test.ts`
  - atomic allocation/release, oversubscription guard, durable pool state projections.
- `packages/control-plane/test/gateway.test.ts`
  - full Job pool/elastic terminal path returns capacity/releases leases.

These files must have no ALLOC001 diff while still passing on final C.

## 7. L3 implementation questions that must be resolved before product code

The L3 must choose and prove, without changing frozen semantics:

1. exact durable allocation row/state model and DB uniqueness predicates;
2. exact normalized consumer identity derived from the final merged ENV001 types and existing Job identity;
3. how Job acquire uses the shared seam while Job terminal stays on the unchanged Gateway path without leaving false live allocation truth;
4. how fixed-pool Environment reservations reconcile with persisted `pool_nodes` counters on restart without double counting historical Job usage;
5. how elastic restart finds/reuses an existing live lease/effect and preserves the lease acquire token;
6. release owner/epoch/effect fencing and the durable representation of `AMBIGUOUS`;
7. how current Job placement evidence is preserved exactly.

If any of these requires editing a forbidden file or changing a frozen contract, stop and escalate; do not silently expand scope.

## 8. Files explicitly not owned by ALLOC001

- `packages/contracts/**`
- `packages/control-plane/src/agent-gateway.ts`
- `packages/control-plane/src/server.ts`
- API/UI/gateway Environment lifecycle modules
- provider SDK implementation
- checkpoint/storage lifecycle modules

The bound pack may narrow the allowed write set further; it may not broaden beyond the Task Pack without Controller authority.
