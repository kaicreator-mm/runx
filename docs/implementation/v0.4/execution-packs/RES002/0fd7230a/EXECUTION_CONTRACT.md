# RES002 execution contract — Resume Orchestration

> **BOUND — authoritative state.** Bound by zcode-kimi-ctrl-runx-v04 (v0.4 Program Controller, Issue #195)
> as pack `v0.4-RES002-0fd7230a-E1` to `version/v0.4.0@0fd7230a9c3abccb044cd53cbe780adf4ad264a9` (tree
> `09ed0b0d578e79a66a96a43bd1ad5589281757bb`); `PACK_CURRENT` for dispatch `v0.4-RES002-B1`. Q1–Q6 resolved
> (CONTROLLER_ADJUDICATION #110 comment 5982909894). Any wording below describing this pack as a DRAFT, unbound,
> advisory, non-executable or `PACK_INVALID` describes the pre-binding preparation state and is superseded. The
> builder re-verifies every file:line anchor in IMPLEMENTATION_MAP against the bound base before editing; symbol
> mismatch => STOP with TASK_PACK_DEFECT. Provenance of the draft header:

## 1. Required end state (per kernel)

**RES002-K1 — READY after Resume ⇒ restored tree verified ≡ pinned current manifest ∧ actual digest = revision
digest ∧ enforcer ready ∧ pinned still current.**
End state: the `READY` terminal is written only by the dedicated fenced Store primitive (Q2b) that, inside one
SQLite immediate transaction, re-checks the full fence `(env, post-claim generation, owner, op token,
state_version)`, requires the op to be the active `RESUME` operation in `ADMITTED|RUNNING` phase, requires the
durable `checkpoints` row for the pinned descriptor and `environments.current_checkpoint_id` to STILL equal the
pinned `checkpoint_id` (the CAS "pinned still current"; the active-op slot structurally excludes a concurrent
publication, this row-level CAS is defense in depth per L2 "reject any superseded reference/token at completion"),
requires the RT003 `runtime_revisions` row to be READY with `manifest_digest == facts.actual_digest ==
owner.actual_digest` (model: `commitEnvironmentReady` sqlite.ts:3268-3280), requires the durable allocation row
for the NEW generation to be `state='live'` with the new `owner_id`, and only then inserts the new
`environment_runtime_owners` row, sets `state='READY'`, `current_owner_id = <new owner>`, keeps
`current_checkpoint_id` unchanged, clears `active_operation_id`, bumps `state_version` and terminalizes the op
(`phase='COMPLETED'`, `requires_verification=0`). Any partial precondition ⇒ zero mutation.
The pack-local pure authority is the frozen ENV002 helper `resumeTerminalState` (contracts `environment.ts:699`):
READY requires `restore_verified && currentness_verified && enforcer_ready`; anything less stays `RESUMING`
(non-terminal).

**RES002-K2 — absent reference (NO_VALID_CHECKPOINT) ≠ referenced-but-invalid (CHK003 typed failure); both
non-READY.**
End state: a `RELEASED` environment with `current_checkpoint_id == null` never reaches the restore path at all —
the orchestration detects absence before `claimOperation` (Q1-A) and returns the typed `NO_VALID_CHECKPOINT`
failure result; the environment stays `RELEASED`; no restore call is made (restore-call spy 0). A pinned
reference that is missing/corrupt/wrong-membership/incompatible surfaces as the exact CHK003 typed status
(`checkpoint-restore.ts:38-46`) persisted verbatim as the op's terminal failure result (Q5) — a different,
distinguishable class from `NO_VALID_CHECKPOINT`. Both leave the environment non-READY (RELEASED restored via
Q2c).

**RES002-K3 — failure ⇒ only new-generation resources released; current checkpoint unchanged.**
End state: any failure after the claim (prepare/materialize failure, restore failure, verification failure,
commit CAS loss) restores the environment to `RELEASED` (Q2c — the only non-READY state from which the frozen
admission matrix re-admits RESUME, `contracts:640`, or DELETE, `contracts:648`), records the typed failure on the
op, and releases ONLY the newly acquired generation-`N+1` allocation through its recorded lease/owner/effect
identity (`AllocationManager.releaseEnvironment`, allocation.ts, per RES001 map :675). The current
`checkpoints` row and `current_checkpoint_id` are never deleted or modified (L2 "Restore partially extracted":
"cleanup partial new owner without deleting current checkpoint"); the old generation's resources are not touched
by the resume path (they were already released by RES001).

**RES002-K4 — new generation > every previous generation; previous owners cannot mutate.**
End state: the RESUMING claim transaction (Q2a) advances `environments.generation` from `N` to `N+1` in the same
transaction that sets `state='RESUMING'` (recommended encoding, Controller-confirmed at bind). Every subsequent
command, result, allocation and CAS uses the new generation; every old-generation envelope fails
`environmentMatchesFence` (`environment-agent-registry.ts:129-135`) / `guardEnvironmentFence`
(`sqlite.ts:2901-2902`) — the frozen ENV003-K1 fencing, reused unchanged. The new owner identity is minted for
generation `N+1` (ENV002 create-owner pattern: `stableId("env-owner", {envId, generation})`,
`environments.ts:251-253`), acquired through `allocations.acquireEnvironment` with a fresh deterministic
`effectKey` (allocation.ts:348; `EnvironmentAcquireInput` :64-69), and recorded under the RESUME op fence via
`recordEnvironmentAllocation` (allocation-mode owner authority, sqlite.ts:3148-3188 — valid because
`current_owner_id` is NULL during RESUMING).

## 2. Protocol ordering (RESUME op phases)

Frozen names: `RELEASED → RESUMING [fresh-owner generation] → [prepare/materialize → restore → verify] → READY`,
failure restores `RELEASED` (W2-R1 §RES002 contract; L2 §8 Resume protocol + transition row "RELEASED / Resume —
RESUMING, new generation and pinned current"). Internal phase representation is Controller decision Q4
(recommended: op-internal durable facts; `EnvironmentOperationPhaseSchema` is not widened).

1. **Pre-claim absence check (NO_VALID_CHECKPOINT).** If `environments.current_checkpoint_id == null`, return the
   typed `NO_VALID_CHECKPOINT` failure without claiming (Q1-A). PRD §4.6: a normally Released Environment
   without a current checkpoint is an invalid/corrupt state, not an ordinary "never saved" state.
2. **Claim (RESUMING).** `EnvironmentService.claimOperation(principal, envId, "RESUME", requestKey, inputHash,
   expectedStateVersion)` (environments.ts:412) — tenant authorized, RELEASED with a pinned current checkpoint
   reference (RESUME case, contracts 639-647), no active op. The service pins
   `pinned_checkpoint_id = current_checkpoint_id` (environments.ts:495; store re-checks pins sqlite.ts:3114-3116).
   The Q2a primitive persists the `RESUMING` transition + generation advance in the same claim transaction
   (mirrors `claimCheckpointSave`'s SAVING pattern, sqlite.ts:3600-3690), and the pinned
   `CheckpointDescriptor` is resolved through `store.getCheckpoint` (sqlite.ts:3851) for everything downstream.
   Same request key + same input observes the same op (idempotency history :427-449); different input conflicts
   before any effect.
3. **Fresh owner + allocation (RELEASING's inverse).** Mint the generation-`N+1` owner identity and deterministic
   acquire effect key (ENV002 create-owner pattern), call `acquireEnvironment`
   (`consumer: {consumer_kind:"environment", env_id, owner_id, generation: N+1}`, requirement from the
   environment's compute, `effectKey` deterministic from `(env_id, op_id, generation)`) — ALLOC001 idempotency
   converges retries on the same allocation (K4/ALLOC001-K1/K2). Record the allocation under the RESUME op fence
   (`recordEnvironmentAllocation`, sqlite.ts:3148). Rejected acquire ⇒ failure path (K3), zero provider effects
   beyond ALLOC001's own write-ahead.
4. **Prepare/materialize (same op token).** Dispatch the ENV003 typed prepare for the NEW owner through the Q3
   seam (`queueResumePrepare`): exact revision materialization (`revisionProjection` registry :548-578 →
   `repository@manifest_digest` from the RT003 READY record), fresh empty/new owner Workspace Root, enforcer
   verification (`prepare` runner :560-643 returns `materialization_id`, `actual_digest`, `workspace_instance`,
   `capability_id`, `enforcer_id`). Capability negotiation is ENV003's unchanged (`requiredCapability` :532;
   RES002-N3 reuses it — an agent lacking the Environment tuple never receives the command).
5. **Restore (CHK003 under the same op token).** Dispatch the typed restore-install command (Q3) carrying the
   PINNED descriptor + expected tenant/env/workspace-contract-version/revision platform + the new owner root
   location. The node handler invokes ONLY the SEC1-narrowed `createCheckpointRestorer(deps).restore(input)`
   chain (node-agent/src/index.ts public surface; staged-proof helpers are package-internal and unauthorized for
   RES002). Typed CHK003 outcomes return as the command result; INSTALLED carries
   `{checkpoint_id, target_root}`; every failure class is preserved verbatim (Q5).
6. **Verify + READY commit.** With `INSTALLED` + prepare facts positive, `resumeTerminalState` yields READY; the
   Q2b primitive commits §1-K1's end state in one transaction. CAS loss (pinned moved / token stale / generation
   stale) mutates zero rows and routes to the failure path (K3).
7. **Failure at any step after claim.** The Q2c primitive terminalizes the op FAILED with the typed failure
   result, restores `RELEASED`, retains `current_checkpoint_id`, and the orchestration releases the new-generation
   allocation (K3). Old generations stay fenced (K4). No automatic retry, no replay.

**Tx boundaries.** Every external I/O (prepare dispatch, restore dispatch, storage reads, allocator acquire and
release) runs outside SQLite transactions; only the three fenced metadata transactions (claim/RESUMING,
READY commit, failure restore) run inside `environmentImmediate` (sqlite.ts:2850). The Store never calls
allocator, registry, storage or node code from inside a transaction (ENV002 precedent sqlite.ts:3173).

**Restart reconstruction.** `store.listNonTerminalEnvironmentOperations` (sqlite.ts:3857) /
`EnvironmentService.reconstructNonTerminalOperations` (environments.ts:771) returns the live RESUME op
(`requires_verification=1`, no writer authority; L2 "no new authority until old writer is fenced/quiescent").
The resume orchestration exposes a reconstruction path: read the persisted phase facts (Q4-A); if the new
generation's allocation is live but restore never verified, resolve per the failure rules (op FAILED, RELEASED
restored, new-generation allocation released through its recorded identity); never READY-claim from
reconstruction; never replay node commands; ENV002 P3-OBS-1 carried.

## 3. Failure semantics (per kernel)

| Window (L2 §8 row) | Required outcome |
|---|---|
| No current checkpoint reference ("NO_VALID_CHECKPOINT") | typed distinguishable failure before any op/restore; env stays RELEASED, non-READY (K2, Q1-A); RES002-N1 |
| Claim rejected (not RELEASED / active op / execution not idle) | frozen admission denial before any effect; RES002-N5 |
| Pinned checkpoint missing/corrupt/wrong-env/incompatible | exact CHK003 typed status as op failure; RELEASED restored; new allocation released; current pointer intact (K2/K3); RES002-N2, RES002-F1 |
| Prepare/materialize failure (digest, enforcer, capability) | op FAILED; RELEASED restored; new allocation released; no restore dispatched (RES002-F1 class) |
| Restore partially extracted / staging interrupted | CHK003 leaves target unchanged + staging cleaned (CHK003-K4); RES002 records failure; RELEASED restored; only the new partial owner's allocation released; current checkpoint untouched (K3); RES002-F1 |
| Enforcer/currentness verification not positive | `resumeTerminalState` stays RESUMING; commit refused; failure path (K1/K3) |
| Superseded descriptor/token at completion ("Old owner/token completion arrives") | CAS/membership rejection; retain evidence; no current mutation; RES002-N4 |
| Old generation (R1) result arrives after R2 READY (journey 14) | ENV003-K1 fence rejection (stale generation/owner); rejected result retained as evidence; RES002-F3 |
| CP restart during op ("CP restart during op") | reconstruct durable intent; converge without READY claim; no replay; RES002-F2 |
| Runtime loss (node/incarnation lost mid-Resume) | `classifyEnvironmentLoss` (contracts:729) unavailable/interrupted/ambiguous — never READY, never a normal failure-as-success; new-generation allocation reconciled on reconstruction; durable current checkpoint preserved |
| Delete attempted while RESUMING | denied (admission matrix DELETE requires READY/RELEASED, contracts:648-650); evidence retained |

## 4. Must-not boundaries

No restore validator/staging/install reimplementation — the SEC1-narrowed `createCheckpointRestorer` chain is the
only authorized entry and is consumed, never edited; no historical/rollback restore (the pinned CURRENT
descriptor only — a restore order whose checkpoint_id ≠ current `current_checkpoint_id` is rejected before
dispatch); no fork; no process/memory state restore (PRD §4.6); no Store DDL; no second public Save/Release
inside Resume; no delete/modify of the current checkpoint on any path; no release of the OLD generation's
allocation from the resume path; no false READY (restore unverified / digest mismatch / enforcer not ready /
pinned moved); no READY commit through `commitEnvironmentReady` (CREATE-only) or any non-dedicated path; no
widening of `EnvironmentOperationPhaseSchema`/S0 without a Controller amendment (Q4); no capability-bypassed
dispatch (ENV003-K2 unchanged); no API/UI/CLI composition; no S5 edits; no implicit second acquire under a stale
token (ALLOC001 effect-key idempotency only); no auto-replay after response loss.

## 5. Real environment notes

Provider effects are fake-backed with explicit counters by default; `VAL001` owns real provider effects.
`RUNX_RES002_REAL_LINUX=1` + `RUNX_RES002_REPLACEMENT_TUPLE=1` gate the RES002-P2 replacement journey per the
Q6-adjudicated worker boundary (two disjoint worker identities; checkpoint objects exchanged only through the
storage backend; recorded distro/kernel/filesystem/agent identities; same-kernel non-claim when a second WSL2
distro instance is not used). `RUNX_RES002_FIXED_POOL` / `RUNX_RES002_LEASE` gate real ownership outcomes;
absent gates ⇒ explicit NON_CLAIM, never failure. Restart/convergence oracles (RES002-F2) run against a real
on-disk SQLite store (process kill + reopen; no power-loss claim). Every describe owns its env/allocation/op/
storage-prefix/database identities; no shared services restarted; no host networking. Evidence per W1-R1 under
`verify/v0.4-res002/<run-id>/` (raw `.txt` + `SHA256SUMS`; exact SHA/tree, commands/exits/counts, worker
identities, effect counters, non-claims).

## 6. Stop conditions

Stop `EXECUTION_PACK_INVALID` / `TASK_PACK_DEFECT` (route to Controller on #110, copy on #126) for: any open
CONTROLLER_DECISION (Q1–Q6) at Builder claim; `RES001@PENDING_MERGE` still unreplaced; any anchor that no longer
matches the merged tree (including SEC1-renumbered `checkpoint-restore.ts`); need to edit CHK003-owned restore
internals or any S0 contract without an explicit adjudicated amendment; need for Store DDL; absence of an
additive S2/S3 seam without editing CHK002/CHK003/ENV003-owned lines; any pressure to READY-claim without
verified restore/currentness/enforcer facts, to delete/modify the current checkpoint on failure, to restore a
non-current (historical) checkpoint, or to release the old generation from the resume path; required real
replacement tuple unavailable at validation (BLOCKED with command/exit/log; unit/fake evidence is still required
and is not a PASS of the real tuple).
