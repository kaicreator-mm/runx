# ALLOC001 — Shared Allocation Adaptation L3

Status: implementation design updated for repair dispatch `v0.4-ALLOC001-B3`  
Authority: bound Execution Pack `v0.4-ALLOC001-2e2720ca-E1`; frozen WAVE1-R1 Task Pack  
Original base: `2e2720caeb6832b0292382dbb2b94709490afd0c`; B3 repair base/head-of-evidence: `d757d2bd3dc6ff9c17322118c78e115ecdf907b9`

## 1. Boundary and invariants

ALLOC001 is one control-plane allocation concern over the existing Scheduler, `PoolManager`, `LeaseManager` and SQLite Store. It does not introduce a second scheduler, provider lifecycle, capacity ledger or database.

The shared concern has two projections:

| consumer | typed identity | durable allocation truth | terminal/release authority |
|---|---|---|---|
| Generic Job | merged `AllocationConsumer` Job variant / existing `job_id + attempt` | existing Job + assignment + lease/pool ledgers | existing Scheduler + unchanged `AgentGateway.handleTerminal()` |
| Environment | pre-allocation projection of merged `EnvironmentAllocationPort` / `EnvironmentAllocationConsumer`: `consumer_kind + env_id + owner_id + generation` | ALLOC001 `allocations` fragment plus existing lease/pool ledgers | explicit ALLOC001 release only |

ENV001's attached `allocation` field is intentionally absent from the pre-allocation identity because acquisition creates that attachment. The implementation derives its identity type from the merged ENV001 port parameter rather than redefining a parallel public consumer schema. `packages/contracts/**` remains read-only.

## 2. One placement authority

The B3 repair makes placement scanning/ranking a shared `AllocationManager` concern consumed by both the legacy Job Scheduler and Environment acquisition.

The shared flow is:

1. normalize empty regions to configured home region;
2. scan fixed-pool offers with the legacy capability/isolation/region/capacity predicates;
3. preserve the exact fixed-pool rejection strings/evidence counts and least-utilized ranking;
4. mutate fixed capacity only through `PoolManager.allocate()`;
5. if eligible, collect/rank Spot offers with the existing `OfferEngine` + `rankOffers()` cost policy;
6. call the same stock-check authority in ranked order;
7. if policy permits, repeat the same elastic scan for on-demand;
8. Job keeps its existing lifecycle transition/assignment/evidence assembly around those shared mechanics; Environment receives the shared placement proof but does not invent a second Job row or placement state machine.

Environment no longer receives a caller-ordered offer array. Therefore offer input permutation cannot select a different provider candidate: ordering comes from the same ranking authority used by Job. Job-specific `spotEligible(JobSpec)` admission remains in Scheduler because side-effect policy is Job lifecycle authority; Environment uses its compute interruptibility requirement while preserving the same fixed → Spot → on-demand stage order.

## 3. Environment durable allocation record

`AllocationRecord` remains additive in the existing Store:

- stable `allocation_id`;
- `consumer_kind=environment`, `consumer_id=env_id`, generation and owner fence;
- immutable acquire effect key + normalized input hash;
- fixed-pool node/cpu/memory or `lease_id + lease_epoch`;
- `intent | live | releasing | released | ambiguous` truth;
- release effect/outcome/error and timestamps.

DB uniqueness enforces one live Environment allocation per generation and one immutable acquire effect identity. Allocation intent is durable before fixed-pool mutation/provider acquire. `ambiguous` remains non-released truth.

## 4. Acquire / release matrices

### Acquire

| condition | result / effect |
|---|---|
| fitting fixed pool | shared scan chooses the same least-utilized candidate order as Job; reserve through `PoolManager`; zero provider acquire |
| fixed allocation race | append the same capacity-race rejection and continue through shared elastic stages |
| elastic | allocation intent exists first; existing/new write-ahead lease is bound; provider acquire uses the ranked in-stock offer from shared authority |
| same effect + same immutable input | converge on same allocation; no duplicate capacity/provider identity |
| same effect + changed input/owner | typed conflict; no new external effect |
| unsupported requirement | typed rejection before provider acquire |

### Release

| condition | result | external effect |
|---|---|---|
| exact live fixed owner/generation | `RELEASED` | one `PoolManager.release` |
| exact live elastic owner/generation/epoch | `RELEASED` when LeaseManager proves release | one provider release |
| replay same successful fixed/elastic release | `ALREADY_RELEASED` | zero additional release |
| wrong owner/generation/epoch | `REJECTED_NOT_OWNER` | zero release |
| uncertain provider release | `AMBIGUOUS` | may have attempted provider release; never marked released |
| same effect after ambiguous then provider proves success | `RELEASED`; a further replay is `ALREADY_RELEASED` | no third provider release |

## 5. Restart / accounting

Recovery does not replay fixed-pool `allocate()` for already-persisted live Environment rows. The `pool_nodes` counters remain the single durable aggregate across ordinary Job and Environment consumers.

B3's F2 oracle uses one file-backed DB containing all three facts simultaneously:

1. a completed/released ordinary Job whose historical pool usage is already returned;
2. a still-live ordinary Job fixed-pool reservation;
3. a live Environment fixed-pool reservation.

After close/reopen, aggregate CPU/memory must equal only (2)+(3), unchanged from pre-restart, and the released Job history must not be added back. Environment live allocation identity remains exactly one row.

Elastic F1 still reuses the exact allocation/lease/effect identity after reopen. Requested/Acquiring live leases resume under the same lease id/epoch rather than minting a new provider identity.

## 6. Job compatibility strategy

`Scheduler` retains:

- queued Job selection and lifecycle transitions;
- `spotEligible(JobSpec)` policy;
- assignment creation;
- Job-specific `PlacementDecision` cost/runtime/storage evidence assembly;
- elastic launch-spec construction;
- requeue/backoff behavior.

It delegates only the placement normalization, fixed candidate scan/rank, elastic catalog/rank and stock authority to `AllocationManager`, plus the already-shared pool/lease primitives. `AgentGateway.handleTerminal()` remains unchanged. Existing `scheduler.test.ts`, `leases.test.ts`, `pool.test.ts`, and `gateway.test.ts` remain read-only K5/F4 sentinels.

## 7. Oracle → test → code map

| ID | B3 evidence | production seam |
|---|---|---|
| K1 / P1 / N1 | fixed-first + same-effect convergence | Store uniqueness + shared fixed scan |
| K2 / P2 | intent observed before provider call; offer permutation/shared Job-vs-Environment placement proof | shared scans + allocation intent + LeaseManager |
| K3 / P4 / N2 | exact fixed and elastic release, replay with zero second effect, wrong epoch zero effect | fenced `releaseEnvironment` |
| K4 / F1 | elastic same lease/effect after file-backed reopen | lease lookup/resume |
| K4 / F2 | released Job history + live Job + live Environment across reopen | persisted pool ledger; no replay |
| K5 / N4 / F4 | shared placement authority plus untouched legacy sentinel files | Scheduler adapter + unchanged gateway |
| F3 | ambiguous release → same-effect success → replay | durable release outcome + LeaseManager release |

## 8. Failure handling / fail closed

- Offer collection/stock errors become placement rejections; no caller offer ordering is trusted.
- Effect-key replay with different immutable input is conflict before external effects.
- Wrong owner/generation/epoch release is rejected before pool/provider effects.
- Provider acquisition never occurs without allocation intent + existing write-ahead lease truth.
- Provider release failure is never converted to success.
- Recovery never increments pool counters for already-live rows.
- A required change to `packages/contracts/**`, `agent-gateway.ts`, `server.ts`, or sentinel tests remains an escalation to the Controller rather than scope widening.

## 9. Explicit non-claims

Fake engines prove deterministic orchestration semantics only. This task does not claim real cloud/provider behavior, Environment lifecycle/state machine/gateway command wiring, checkpoint behavior, API/UI, Spot autosave, HA/multi-active scheduling, Version Closure, or Release Qualification.
