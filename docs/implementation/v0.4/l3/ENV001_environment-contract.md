# ENV001 — Environment Contract (L3)

- Version: `ENV001_CONTRACT_VERSION = 0.4.0-env001-r1` (declared in-module; no shared registry).
- Authority: Frozen PRD v0.4 (P3/P7, §§3.3/4.2/4.3/4.5/4.6/4.9/11); Frozen L2 §4 (records), §6 (allocation/execution), §8 (Save/Release/Resume/Delete); Task Pack W0-R1 §ENV001; Execution Pack v0.4-ENV001-615dadd0-E1.
- Module: `packages/contracts/src/environment.ts` (pure zod schemas + predicates; no I/O, timers, Store, provider, gate, runner). Tests: `packages/contracts/test/environment.test.ts`, one block per TEST_MATRIX id.
- Phase B final: serialized slot 2 landed — exactly one additive `export * from "./environment.ts";` after RT001's `./runtime-revision.ts` line in `packages/contracts/src/index.ts` (Controller rebind record `92fafaac`, RT001 merge `72c404c2`); `revision_id` stays an opaque `Id` — no RT001 import.

## 1. Records (L2 §4)

| Record | Schema | Key fields | Authority / notes |
|---|---|---|---|
| Environment | `EnvironmentSchema` | env_id, tenant, revision_id (opaque), workspace_contract {root, contract_version}, compute/network defaults, state, generation, state_version, current_owner_id, current_checkpoint_id (opaque ref), next_checkpoint_revision (monotonic, gaps allowed), active_operation_id, deleted_at | Identity survives owner replacement; tombstone denies all later use |
| RuntimeOwner | `RuntimeOwnerSchema` | owner_id, env_id, generation, allocation (fixed_pool reservation **or** lease_id+epoch), node_id (FixedPoolNode identity), agent_incarnation_id, materialization_id, actual_digest, workspace_instance, capability_id, enforcer_id, ended_at | `ended_at` set only by exact ownership release (Release/Delete closure) |
| EnvironmentOperation | `EnvironmentOperationSchema` | op_id, env_id, expected_generation + expected_state_version, kind, idempotency_key, input_hash (sha256 over `stableStringify`), phase (ADMITTED/RUNNING/COMPLETED/FAILED), pinned_owner_id, pinned_checkpoint_id, effect_ids, result/error | One idempotency key ↔ one immutable input; pinned identities fence completion |
| Execution | `EnvironmentExecutionSchema` | execution_id, env_id, owner/generation/incarnation, op_id, immutable spec (argv/env/workdir/side_effects, reused `ExecutionSpecSchema`), status, gate_id, private stdout/stderr refs, result | Bounded command lifetime; P0 one execution at a time |

Outcome classes are ENV001-local (`ENV001OutcomeSchema`): denied / conflict / unsupported / unavailable / ambiguous / terminal_error. `ErrorCodeSchema` is not extended.

## 2. Origin/action/precondition/success/failure matrix (L2 §8)

| Origin / action | Transient phase | Admission preconditions (pure predicates) | Successful terminal | Failure authority |
|---|---|---|---|---|
| — / Create | CREATING (fresh generation + allocation) | no existing env; capability negotiated before allocation/READY | READY only after owner/image/root/enforcer verification (`createTerminalState`) | failed partial owner cleaned or explicitly tracked |
| READY / Execute | execution ACCEPTED→STARTED | READY idle, live owner, no active op, no not-yet-terminal execution | READY/idle after owned reap + gate teardown | ambiguous interruption is not replay authority; timeout admits nothing |
| READY idle / Save | SAVING | READY, current owner, execution idle, exclusion | READY with new committed current | failure preserves old pointer and allocated owner; no release |
| READY idle / Release | RELEASING (capture→checkpoint commit→exact release) | READY idle; internal Save under the same token | RELEASED only after committed checkpoint **and** verified ownership release (`releaseTerminalState`) | Save failed → READY, zero release effects; committed checkpoint + uncertain effect stays RELEASING |
| RELEASED / Resume | RESUMING (fresh generation, pinned current) | RELEASED + pinned current checkpoint reference | READY after verified restore + currentness + enforcer (`resumeTerminalState`) | failure stays non-READY; cleanup only the new partial owner |
| idle READY or RELEASED / Delete | DELETING | idle READY/RELEASED; conflicting live ops rejected | DELETED tombstone after ownership closure | tombstone denies all later callbacks/commands |
| any / tombstoned callback | — | denied permanently | — | — |
| owner/agent/response loss | — | — | truthful unavailable / interrupted / ambiguous (`classifyEnvironmentLoss`) | never RELEASED; never auto-replay |

Admission entry point: `admitEnvironmentOperation(env | undefined, kind, execution?)`; ownership: `admitOwnerAttachment(env, candidate)` (at most one live owner; replacement only after previous owner ended; stale generation denied).

## 3. Ownership and operation-key matrix

| Key | Rule | Predicate |
|---|---|---|
| Owner attachment | ≤1 live owner per Environment; candidate.env_id must match; ended owners cannot re-attach; candidate.generation ≥ env.generation | `admitOwnerAttachment` |
| Operation admission | active_operation_id ≠ null ⇒ every new op conflicts (P0 one active operation); transient states deny Execute | `admitEnvironmentOperation`, `isEnvironmentOperationActive` |
| Idempotency | same key + same `input_hash` ⇒ observe existing op; same key + different hash ⇒ conflict, never a second op | `resolveEnvironmentIdempotency`, `environmentOperationInputHash` |
| Command fencing | ALL of env/generation/owner/incarnation/op/execution/lease(identity+epoch, as applicable) must match current authority; epoch-only fencing insufficient | `checkEnvironmentFence` over `environmentAuthority(env, owner, execution)`; tombstone denies first |
| Timeout / elapsed | never authorizes a concurrent writer or command replay | `timeoutAdmitsConcurrentWriter()` = false |
| Replay | external-side-effect commands never auto-replayed on response loss | `canAutoReplayEnvironmentCommand()` = false |

## 4. Typed allocation consumer and capability signatures

```ts
// L2 §6: Job-or-Environment discriminated union; delegates existing scheduler
// authority — never a fake forever-Job row.
AllocationConsumerSchema = discriminatedUnion("consumer_kind", [
  { consumer_kind: "job", job_id, lease_id, epoch },
  { consumer_kind: "environment", env_id, owner_id, generation, allocation: AllocationRefSchema },
])

// Allocation identity references existing authority only:
AllocationRefSchema = discriminatedUnion("kind", [
  { kind: "fixed_pool", allocation_id },            // durable pool reservation
  { kind: "lease", lease_id, epoch },               // ComputeLease fencing identity
])

// Outbound agent capability (new ENV001 wire schema; agent.ts is read-only):
EnvironmentCapabilityDescriptorSchema = {
  protocol: "runx-environment", protocol_version: "1",
  workspace_contract_version, tuples: [{ platform, network_enforcer }] (min 1),
}
negotiateEnvironmentCapability(descriptor | undefined, request)
negotiateAgentWorkload(descriptor | undefined, request)
//   → { job: { accepted: true }, environment: supported | unsupported }
// Absence of capability = "Environment unsupported", never "Job unsupported".

// Ports (interfaces only):
interface EnvironmentDomainServicePort { admit(ctx: EnvironmentAdmissionContext): EnvironmentAdmission }
interface EnvironmentAllocationPort {
  allocate(consumer: EnvironmentAllocationConsumer, requirement: ComputeRequirement): unknown;
  release(consumer: EnvironmentAllocationConsumer, effectId: string): unknown;  // exact recorded effect identity
}
```

## 5. Execution-terminal vs allocation-terminal (ENV001-F01)

- `isExecutionTerminal(status)` — TERMINAL **or** AMBIGUOUS: the execution row is finalized; no deterministic outcome is expected for it.
- `isAllocationTerminal(owner)` — only `ended_at != null`: exact ownership release.
- A command reaching terminal **never** frees the Environment reservation; only exact Release/Delete closure frees allocation. This is the contractual separation from the legacy Job terminal path (`agent-gateway.ts:handleTerminal` releases lease/pool capacity).
- Quiescence (`isEnvironmentIdle`) requires owned descendants reaped + owned container reaped + gate teardown facts; shell parent exit alone is not idle (F02). Admission quiescence: `isExecutionIdle` = no execution or status TERMINAL; AMBIGUOUS blocks Save/Release/Delete/Execute.

## 6. P/N/F oracles (TEST_MATRIX) and owner attribution

| id | Oracle (predicate under test) |
|---|---|
| P01 | env_id constant across owner end + replacement; both records validate |
| P02 | `admitEnvironmentOperation` happy paths; `createTerminalState` gating |
| P03 | revision_id accepted as opaque id; module imports no RT001/runtime-revision types (source guard) |
| P04 | envelope schemas validate + `checkEnvironmentFence` ok; descriptor round-trip |
| P05 | `resolveEnvironmentIdempotency` observe-existing; deterministic `environmentOperationInputHash` |
| P06 | `AllocationConsumerSchema` discriminated union; environment variant has no job identity |
| P07 | `negotiateAgentWorkload`: legacy agent → environment unsupported, job accepted |
| N01 | `admitOwnerAttachment` second live owner → conflict |
| N02 | active operation → every kind conflicts |
| N03 | not-yet-terminal execution → Execute conflict (P0 one command) |
| N04 | Execute denied in CREATING/SAVING/RELEASING/RESUMING/DELETING |
| N05 | Save denied while execution not idle (incl. AMBIGUOUS) |
| N06 | same key + different input_hash → conflict |
| N07 | each fence field (generation, owner, incarnation, lease epoch, lease identity, op, execution) independently rejected |
| N08 | tombstone denies command/result admission + fence (all later use) |
| N09 | incompatible/missing capability → unsupported before READY |
| F01 | terminal execution leaves allocation attached; allocation-terminal separate |
| F02 | parent-exit-only facts are not idle |
| F03 | stale generation/owner/incarnation result rejected by fence |
| F04 | loss verdicts unavailable/interrupted/ambiguous; never RELEASED; no auto-replay |
| F05 | failed Save → `releaseEffectsInvocable(false)`; release state READY (owner retained) |
| F06 | committed checkpoint + uncertain effect stays RELEASING; Execute denied there |
| F07 | Resume stays RESUMING until restore+currentness+enforcer verified |
| F08 | timeout admits no writer; ambiguous previous command blocks new Execute |

Owner attribution (who implements what later):

| Concern | Owner | ENV001 provides |
|---|---|---|
| Environment contract (this) | ENV001 | records, validators, predicates, ports |
| Allocation adaptation to existing scheduler/LeaseManager | ALLOC001 | `AllocationConsumer` / `EnvironmentAllocationPort` surface |
| Store + lifecycle orchestration (durable ops, CAS) | ENV002 | operation/authority shapes to persist |
| Execution runner / command transport | ENV003 | `EnvironmentCommandEnvelope` / `EnvironmentResultEnvelope` / fencing |
| Network gate runtime (namespace target, readback) | NET001 | gate identity references (`gate_id`, enforcer tuple) |
| Checkpoint descriptor/manifest/publication/restore | CHK001/CHK002/CHK003 | opaque `current_checkpoint_id` + `next_checkpoint_revision` counter only |
| Release/Resume orchestration | RES001/RES002 | `releaseTerminalState` / `resumeTerminalState` completion predicates |
| Integration CJ / version Validation | INT001/VAL001 | contract + evidence; no behavior claim here |

## 7. Non-goals (hard exclusions)

No CP Store/migrations, gateway/runner, provider/lease implementation, network gate, release/resume orchestration, checkpoint schemas (CHK001 boundary), ProcessRuntime/ungated fallback, transparent recovery/reattachment, multi-active owner, fake forever-Job rows, second scheduler/lease authority, edits to `agent.ts`/`lease.ts`/`pool.ts`/`common.ts`, root manifests/lockfile/dotfiles.
