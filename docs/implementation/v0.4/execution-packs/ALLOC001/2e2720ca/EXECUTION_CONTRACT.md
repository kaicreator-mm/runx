# ALLOC001 — Execution Contract

> **BOUND — authoritative state (Controller reconciliation, 2026-10-02).** This pack is bound to `version/v0.4.0@2e2720caeb6832b0292382dbb2b94709490afd0c` (pack commit `d23ae3e9b15432daf589eb778290371ea2fc8668`; dependency completion RT001@72c404c2964a9c2ca486caaf80948fe81a51cfa4, ENV001@2e2720caeb6832b0292382dbb2b94709490afd0c) and is `PACK_CURRENT` for its builder dispatch. Any wording below that calls this pack a DRAFT, unbound, advisory, non-executable or `PACK_INVALID` describes the pre-binding preparation state and is superseded by this banner. Placeholder checks refer only to literal `<BIND_AT_…>` tokens; none remain.

> Prepared by analysis dispatch `v0.4-ALLOC001-P1`. This directory is advisory input only. It is **not executable** until the Controller binds the exact post-ENV001 `base_sha`/`base_tree`, the ENV001 completion identity, the then-current S1 slot state, validates `MANIFEST.yaml`, and emits a Builder dispatch.

## 1. Authority and precedence

1. Pinned ADS: `kaicreator-mm/ai-development-standard@88aa35a6ac6ceec859c7c1d9114828873842c0c5`, especially `standards/EXECUTION_PACK_STANDARD.md` and `schemas/execution-pack-manifest.schema.json`.
2. Frozen runx Product/L2/Task DAG authorities referenced by the Task Pack.
3. Normative Task Pack: `b418ca97edda627557426fefdc7db75162f69424:docs/implementation/v0.4/task-packs/WAVE1-R1.md#ALLOC001`, blob `75326dcf0122d5b562929100955a2c6c5771b6af`.
4. Bound successor of this Execution Pack.

If this draft conflicts with a higher authority, the higher authority wins. The Builder must report the contradiction; it must not redesign locally.

## 2. Binding gate — required before implementation

The Controller must bind this draft only after ENV001 is merged. Binding must re-read the live `version/v0.4.0` tree and verify all of the following:

- RT001 completion remains `RT001@72c404c2964a9c2ca486caaf80948fe81a51cfa4`.
- ENV001 has an exact merged completion SHA/tree and its final exported allocation types/port are present. Draft-time names observed on the in-progress ENV001 branch (`EnvironmentAllocationPort`, `EnvironmentAllocationConsumer`, `AllocationConsumer`) are **informational only** until merge.
- S1 serialization is current. S1 merge order is `RT003 -> ALLOC001 -> ENV002 -> CHK002`; ALLOC001 may edit the shared Store registration surface only while it is the active S1 holder.
- The current Store registration surface is still materially equivalent to the draft baseline: `packages/control-plane/src/store/schema.ts` owns `SCHEMA_SQL`/`TABLES`, and `packages/control-plane/src/store/sqlite.ts` owns the `Store` port plus `SqliteStore` DAO implementation and executes `SCHEMA_SQL` at construction. If an earlier S1 holder changed that seam, regenerate the relevant mappings.
- No material drift invalidates scheduler/lease/pool/provider-interface/test mappings.

The unbound placeholders in `MANIFEST.yaml` are intentional. No worker may replace them.

## 3. Objective

Factor the existing compute acquisition/reservation concern behind one control-plane allocation entry consumable by Generic Job and Environment while preserving the established v0.3 Job path and provider semantics.

The task must satisfy all frozen kernels unchanged:

- **ALLOC001-K1** — at most one live allocation per `(consumer kind, id, generation)`; acquire idempotent per effect key.
- **ALLOC001-K2** — provider effect intent is durable before provider call and has deterministic effect identity.
- **ALLOC001-K3** — release requires exact recorded owner/epoch; `AMBIGUOUS` is never reported as released.
- **ALLOC001-K4** — restart restores reservations from durable live allocation truth without changing aggregate capacity accounting.
- **ALLOC001-K5** — Generic Job placement order, evidence and terminal release behavior remain regression-identical.

## 4. Exact baseline seams

At draft source base `3a1250e65aa8ef8ee1150c105306ffece7517c0e`:

### Scheduler / placement

`packages/control-plane/src/scheduler.ts`

- `Scheduler.tick()` selects queued Jobs.
- `Scheduler.placeJob()` currently preserves the fixed order: capability/isolation/home-region filtering -> fixed pool -> elastic Spot -> on-demand fallback.
- `tryFixedPool()` calls `PoolManager.allocate()`, queues the existing assignment, and records placement evidence.
- `tryElasticStage()` ranks/checks offers.
- `tryAcquireElastic()` creates a write-ahead lease through `LeaseManager.createWriteAhead()` before `LeaseManager.acquire()` invokes the provider.

ALLOC001 may factor these allocation mechanics, but it must not reorder them or change legacy evidence semantics.

### Lease authority

`packages/control-plane/src/leases.ts`

- `LeaseManager.createWriteAhead()` persists a `Requested` lease.
- `LeaseManager.acquire()` persists `Acquiring` before `LeaseEngine.acquire()`.
- `LeaseManager.acquireToken()` uses the existing deterministic `leaseAcquireToken(lease_id, epoch)` contract.
- `LeaseManager.release()` is the existing provider/fixed-pool lease release authority.
- `Store.findLiveLeaseByIdempotencyKey()` already exists and is the preferred recovery seam for reusing an existing live provider intent rather than minting a second lease after restart.

Do not introduce a second provider lifecycle state machine.

### Fixed pool authority

`packages/control-plane/src/pool.ts`

- `PoolManager.allocate()` / `release()` are the existing atomic capacity ledger operations.
- `offers()` and `stateSnapshot()` are the established placement/evidence projections.

Do not bypass `PoolManager` with a parallel capacity counter.

### S1 durable Store fragment

`packages/control-plane/src/store/schema.ts`

- Shared registration point: `SCHEMA_SQL`.
- Shared table inventory: `TABLES`.

`packages/control-plane/src/store/sqlite.ts`

- Shared Store port: `Store` interface.
- SQLite implementation: `SqliteStore` and allocation-related DAO additions.
- Current construction path executes `SCHEMA_SQL`; no second database or ad-hoc state file is allowed.

The allocation fragment must be additive and idempotent for existing databases. Exact columns/indexes are an F1 implementation choice, but the durable model must make K1-K4 mechanically testable. At minimum it must retain consumer identity/generation, effect identity, allocation identity, fixed-pool or lease identity/epoch, ownership fence needed for release, lifecycle truth sufficient to distinguish live/released/ambiguous, and timestamps needed for deterministic recovery.

## 5. Allocation behavior

### 5.1 Acquire

The shared entry implements the Task Pack semantic shape:

`acquire(consumer {kind: job|environment, id, generation}, requirements, effect key) -> Allocation {allocation_id, fixed reservation | lease_id+epoch, node identity, placement evidence}`

Required behavior:

1. Validate consumer/current capability/platform/capacity prerequisites before an external provider effect. Unsupported input returns a typed rejection and makes **zero provider calls**.
2. Enforce one live allocation for the consumer generation. The same immutable effect key converges on the same durable allocation; conflicting duplicate input fails closed.
3. Preserve the existing placement order and ranking. The new seam is not a second scheduler.
4. For fixed pool, reserve through `PoolManager`; Environment idle/command-terminal facts do not release the reservation.
5. For elastic allocation, persist the allocation/effect intent first, then establish/reuse the existing write-ahead lease, then invoke the existing `LeaseManager` provider path. A restart that finds an existing live lease/effect must reconcile/reuse it rather than creating a second provider resource.
6. Keep Job-facing placement evidence byte/semantic compatible with the existing path. Environment-specific lifecycle/evidence expansion belongs to later owners unless already required by the frozen contract.

### 5.2 Release

The shared release entry implements:

`release(allocation, expected consumer/owner/epoch, effect key) -> RELEASED | ALREADY_RELEASED | REJECTED_NOT_OWNER | AMBIGUOUS`

Rules:

- Exact durable consumer/owner/epoch must match before capacity/provider release.
- Repeating the same successful release is idempotent (`ALREADY_RELEASED` is acceptable truth).
- Wrong consumer, owner, generation or epoch is `REJECTED_NOT_OWNER` with no capacity/provider effect.
- Provider timeout/failure whose remote outcome is not proven is `AMBIGUOUS`; durable state remains non-released and retry/reconciliation stays possible.
- Existing `LeaseManager.release()` remains provider lifecycle authority; ALLOC001 translates its truthful result into allocation-level semantics rather than redesigning the provider interface.
- Environment release is explicit and ownership-fenced. A Job terminal callback must never release an Environment allocation.

### 5.3 Restart / accounting

Reopening the same durable Store must reconstruct live allocation truth without multiplying fixed-pool usage. Recovery must distinguish pre-existing Job accounting from live Environment reservations and must not replay a provider acquire under a new effect identity when a live lease/effect already exists.

No test may call a real provider. The existing `FakeLeaseEngine`, `FakeOfferEngine`, `FakeProvider`, `TestClock` and `makeHarness()` are sufficient fake seams for provider-order/effect assertions.

## 6. Legacy Job compatibility boundary

`packages/control-plane/src/agent-gateway.ts` is read-only for ALLOC001. Existing `AgentGateway.handleTerminal()` remains the terminal cleanup path that gives Job pool capacity back or releases the Job lease. This task must **not** edit gateway terminal semantics merely to make the abstraction look uniform.

The following existing suites are regression sentinels and must remain unmodified by this task:

- `packages/control-plane/test/scheduler.test.ts`
- `packages/control-plane/test/leases.test.ts`
- `packages/control-plane/test/pool.test.ts`
- `packages/control-plane/test/gateway.test.ts`

They must still pass on the final exact code commit. In particular, preserve fixed-pool-first selection, Spot/on-demand fallback rules, placement evidence, lease write-ahead/token behavior, pool accounting, and Job completion/cancellation capacity release.

## 7. Required L3 and implementation order

`docs/implementation/v0.4/l3/ALLOC001_shared-allocation.md` is required. Before product-code implementation begins, commit an L3 record containing:

- consumer identity and live-allocation uniqueness matrix;
- acquire effect-key/provider write-ahead matrix;
- fixed-pool vs elastic ownership representation;
- release owner/epoch/effect matrix including ambiguous outcomes;
- restart/reconciliation/accounting matrix;
- explicit mapping of ALLOC001-K1..K5, P1..P4, N1..N4, F1..F4 to tests and code seams;
- explicit non-claims (no real provider, no gateway Environment lifecycle, no HA/advanced placement).

## 8. Allowed and forbidden scope

Use only the bound `MANIFEST.yaml` write set. Especially:

- **Do not edit `packages/contracts/**`**: S0 is closed; consume the merged RT001/ENV001 contracts.
- Do not edit `agent-gateway.ts` or `server.ts`.
- Do not implement Environment state machine/gateway terminal behavior, provider SDK changes, Spot autosave, HA or advanced placement.
- Do not create fake forever-Job rows for Environment reservations.
- Do not claim cloud/provider production behavior from fake tests.

## 9. Validation and evidence

Run on the final code commit C:

1. `pnpm install --frozen-lockfile`
2. `pnpm --filter @ecf/control-plane typecheck`
3. `pnpm --filter @ecf/control-plane test`
4. `pnpm typecheck`
5. `pnpm test`

Record the bound-base baseline counts before implementation and require final counts `>=` that baseline. Preserve the known gateway-config snapshot EOL file unchanged. Raw evidence belongs under `verify/v0.4-alloc001/<run-id>/` as `.txt` plus `SHA256SUMS`; evidence commit E may differ from C only under that directory.

Task PASS does not imply v0.4 Version Closure/Release PASS.
