# ALLOC001 — Shared Allocation Adaptation L3

Status: implementation design for dispatch `v0.4-ALLOC001-B1`  
Authority: bound Execution Pack `v0.4-ALLOC001-2e2720ca-E1`; frozen WAVE1-R1 Task Pack  
Base: `2e2720caeb6832b0292382dbb2b94709490afd0c`; branch start `d23ae3e9b15432daf589eb778290371ea2fc8668`

## 1. Boundary and invariants

ALLOC001 introduces one control-plane allocation concern over the existing `PoolManager`, `LeaseManager`, Scheduler and SQLite Store. It does not introduce a second scheduler, provider lifecycle, capacity ledger or database.

The shared concern has two consumer projections:

| consumer | normalized identity | durable allocation truth | terminal/release authority |
|---|---|---|---|
| Generic Job | `job / job_id / attempt` | existing Job + assignment + lease/pool ledgers | existing Scheduler + unchanged `AgentGateway.handleTerminal()` |
| Environment | `environment / env_id / generation`, fenced by `owner_id` | ALLOC001 `allocations` Store fragment plus existing lease/pool ledgers | explicit ALLOC001 release only |

The deliberate split in durable projection is the compatibility mechanism for **ALLOC001-K5**: Job terminal cleanup remains byte/semantic compatible and therefore ALLOC001 does not create a second durable Job row that the unchanged gateway would have to clear. The shared allocation module adapts both consumers to the same pool/lease primitives; Environment is the new owner that needs an explicit durable allocation record.

## 2. Environment durable allocation record

The S1 Store fragment is additive and lives in the existing `SCHEMA_SQL` / `Store` / `SqliteStore` authority.

`AllocationRecord` fields:

- `allocation_id`: stable primary identity.
- `consumer_kind`: `environment` (schema keeps the discriminator explicit so the uniqueness rule is not implicit in ids).
- `consumer_id`: `env_id`.
- `generation`: Environment owner generation.
- `owner_id`: exact owner fence.
- `acquire_effect_key`: immutable caller effect identity.
- `input_hash`: deterministic hash of normalized consumer + requirements + effect key; same key with a different hash is a conflict.
- `resource_kind`: `fixed_pool | lease`.
- `node_id`, `cpu`, `memory_gib`: fixed-pool reservation facts when applicable.
- `lease_id`, `lease_epoch`: elastic ownership fence when applicable.
- `state`: `intent | live | releasing | released | ambiguous`.
- `release_effect_key`, `release_outcome`: durable release retry truth.
- `created_at`, `updated_at`.

Database invariants:

1. partial unique index over `(consumer_kind, consumer_id, generation)` while state is `intent/live/releasing/ambiguous` implements **K1** under concurrent writers;
2. unique index over `(consumer_kind, consumer_id, generation, acquire_effect_key)` makes replay mechanically convergent;
3. allocation intent is inserted before any fixed-pool mutation or provider acquire;
4. rows in `ambiguous` remain live for uniqueness/reconciliation and are never counted as released.

## 3. Acquire matrices

### 3.1 Consumer/live-allocation uniqueness

| existing truth | incoming request | result |
|---|---|---|
| none | new effect/input | create one intent, continue acquisition |
| same live row | same effect + same input hash | observe/return same allocation; no second capacity/provider effect |
| same live row | same generation but different effect/input | typed conflict; no external effect |
| released row only | new effect | a new allocation may be admitted for the still-current generation only when caller deliberately supplies a new effect; later Environment lifecycle normally advances generation on replacement |
| any live Job reservation | Environment request | independent consumer identity; capacity remains unavailable through `PoolManager`, never shared |

### 3.2 Fixed pool

1. Normalize requirement and rank current `PoolManager.offers()` with the same fixed-first capability/isolation/region/capacity predicates used by Scheduler.
2. Persist Environment allocation `intent`.
3. Call the sole capacity authority `PoolManager.allocate(node_id, cpu, memory_gib)`.
4. On success, persist `resource_kind=fixed_pool`, node/capacity facts, `state=live`.
5. On an allocation race, keep no promoted live allocation; try the next fitting node or fail closed.
6. Command completion does nothing to this row or pool counter (**P3**).

Job fixed-pool placement calls the shared adapter's reservation helper but does not create an ALLOC001 Environment row; assignment/evidence and terminal cleanup remain the frozen Job path.

### 3.3 Elastic / provider write-ahead

1. Reject unsupported requirement/offer facts before creating any provider effect (**N3**).
2. Persist Environment allocation `intent` first.
3. Reuse `Store.findLiveLeaseByIdempotencyKey(effectKey, "environment")` when restart/retry finds an existing live lease; otherwise create one existing `LeaseManager.createWriteAhead()` row with deterministic allocation-derived idempotency identity.
4. Persist `lease_id + epoch` onto the allocation intent before provider acquire.
5. Call existing `LeaseManager.acquire()`; it persists `Acquiring` before `LeaseEngine.acquire()` and uses the existing deterministic `leaseAcquireToken(lease_id, epoch)`.
6. `acquired/already_exists` promotes allocation to `live`; retryable/uncertain in-flight truth keeps the same allocation/lease identity for reconciliation. A failed terminal lease does not create a second provider instance under the same immutable effect.

This establishes **K2/P2/F1** without a second provider state machine.

## 4. Release matrix

Release input is the durable allocation identity plus expected `environment/env_id/generation/owner_id`, expected lease epoch when lease-backed, and immutable release effect key.

| condition | result | capacity/provider effect | durable state |
|---|---|---|---|
| exact live fixed-pool owner/generation, first effect | `RELEASED` | one `PoolManager.release` | `released` |
| exact live lease owner/generation/epoch, provider proves released/not-found | `RELEASED` | one existing `LeaseManager.release` | `released` |
| same successful release replay | `ALREADY_RELEASED` | none | stays `released` |
| wrong env/owner/generation or stale epoch | `REJECTED_NOT_OWNER` | none | unchanged live truth |
| same release effect after ambiguous provider outcome | retry/reconcile same effect | existing lease identity only | `ambiguous/releasing` until proved |
| provider timeout/failure without proven remote final state | `AMBIGUOUS` | provider attempt may have occurred | **not** `released` |
| different release effect while one is `releasing/ambiguous` | conflict/reject | none | unchanged |

For fixed-pool release the persisted CPU/memory facts are the exact decrement; no caller-supplied mutable capacity is trusted.

## 5. Restart / accounting matrix

| restart truth | recovery action | accounting invariant |
|---|---|---|
| live Environment fixed-pool row | observe persisted row only; do **not** replay `PoolManager.allocate` | persisted `pool_nodes` allocated CPU/memory is unchanged across reopen (**F2**) |
| released Environment row | ignore for live recovery | historical usage is never re-added |
| ordinary Job pool history | existing pool/job ledgers remain authority | ALLOC001 recovery never interprets Job history as Environment reservation |
| Environment intent with live Requested/Acquiring/Bound/Active lease | reuse exact `lease_id/epoch` and provider token | no second provider identity (**F1**) |
| Environment intent with no external effect proven and no live lease | resume the same allocation/effect identity; any lease creation stays under that identity | one effect key -> one allocation |
| ambiguous release | retain as live for uniqueness; reconcile/retry exact release effect | capacity is not reported free until proven |

## 6. Job compatibility strategy

`Scheduler` keeps its frozen stage ordering and evidence assembly. The only factoring allowed is replacing the direct reservation/provider primitive call with the equivalent shared allocation helper while leaving the surrounding Job transition, assignment and evidence code unchanged.

`AgentGateway.handleTerminal()` is not edited. Because ALLOC001 does not create a parallel Environment-style durable row for Jobs, existing terminal cleanup cannot leave a false new Job allocation record. Fixed-pool Job release still reaches `PoolManager.release`; elastic Job release still reaches `LeaseManager.release` exactly as before.

The existing `scheduler.test.ts`, `leases.test.ts`, `pool.test.ts`, and `gateway.test.ts` are read-only regression sentinels for **K5/F4**.

## 7. Oracle → test → code map

| ID | test evidence | production seam |
|---|---|---|
| ALLOC001-K1 | P1, N1, N4 | allocation Store unique indexes + replay lookup |
| ALLOC001-K2 | P2, F1 | allocation intent DAO + `LeaseManager.createWriteAhead/acquire` |
| ALLOC001-K3 | P4, N2, F3 | fenced `AllocationManager.release` + durable release outcome |
| ALLOC001-K4 | F1, F2 | `listLiveAllocations` recovery + persisted pool/lease ledgers |
| ALLOC001-K5 | F4, N4 | Scheduler adapter + unchanged gateway/sentinel tests |
| ALLOC001-P1 | `allocation.test.ts`: fixed pool first | `AllocationManager.acquireEnvironment` + `PoolManager` |
| ALLOC001-P2 | `allocation.test.ts`: observer sees allocation intent and Acquiring lease | Store + `LeaseManager` |
| ALLOC001-P3 | `allocation.test.ts`: command-terminal fact has no release call | no terminal hook in allocation layer |
| ALLOC001-P4 | `allocation.test.ts`: exact fixed/elastic release + replay | release fencing/state |
| ALLOC001-N1 | `allocation.test.ts`: duplicate same effect | unique effect + input hash |
| ALLOC001-N2 | `allocation.test.ts`: wrong owner/generation/epoch | release fence check before effect |
| ALLOC001-N3 | `allocation.test.ts`: unsupported requirement | pre-effect candidate validation |
| ALLOC001-N4 | `allocation.test.ts` + scheduler sentinel | PoolManager's shared capacity ledger |
| ALLOC001-F1 | `allocation-restart.test.ts`: reopen same DB/effect | durable intent + live lease lookup |
| ALLOC001-F2 | `allocation-restart.test.ts`: pool counters unchanged | no recovery replay of pool allocate |
| ALLOC001-F3 | `allocation.test.ts`: release failure/timeout | `AMBIGUOUS`, row stays nonreleased |
| ALLOC001-F4 | unchanged existing sentinel suites | existing Scheduler/Lease/Pool/Gateway |

## 8. Failure handling / fail-closed rules

- Any effect-key replay whose immutable input hash differs is a conflict before external effects.
- Any wrong owner/generation/epoch release is rejected before pool/provider effects.
- Provider acquisition never occurs without allocation intent + existing write-ahead lease truth.
- Provider release failure is not converted to success; only existing `releaseSucceeded()` truth (`released`/`not_found`) permits allocation terminalization.
- Recovery never increments pool counters for already-live rows.
- A contradiction requiring `packages/contracts/**`, `agent-gateway.ts`, or `server.ts` changes is routed to #110 rather than widening ALLOC001.

## 9. Explicit non-claims

- Fake engines prove deterministic orchestration only; no real cloud/provider behavior is claimed.
- No Environment lifecycle/state machine, gateway Environment command path, checkpoint, API/UI, Spot autosave, HA/multi-active scheduling, or advanced placement is implemented here.
- Environment command-terminal facts are not allocation-terminal facts.
- Version Closure/Release qualification is outside this task.