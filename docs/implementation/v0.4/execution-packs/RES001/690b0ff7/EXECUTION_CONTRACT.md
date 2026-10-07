# RES001 execution contract — Release Orchestration

> **BOUND — authoritative state.** Bound by zcode-kimi-ctrl-runx-v04 (v0.4 Program Controller, Issue #195)
> as pack `v0.4-RES001-690b0ff7-E1` to `version/v0.4.0@690b0ff70a84c2ec7667ca4fffec9652292d3c1f` (tree
> `999add4974f6df60e0ad8bf7c13af4a36325acc7`); `PACK_CURRENT` for dispatch `v0.4-RES001-B1`. Q1–Q4 are resolved
> (CONTROLLER_ADJUDICATION #110 comment 5979682447). Any wording below describing this pack as a DRAFT, unbound,
> advisory, non-executable or `PACK_INVALID` describes the pre-binding preparation state and is superseded. The
> builder re-verifies every file:line anchor in IMPLEMENTATION_MAP against the bound base before editing; symbol
> mismatch => STOP with TASK_PACK_DEFECT. The prior draft header follows for provenance:
>
> **DRAFT / NOT BOUND / NOT EXECUTABLE.** Prepared by analysis dispatch `zcode-kimi-analyst-res001` from
> `version/v0.4.0@b95c830e29323ba694485b10533413d23b142483`; CHK002 has since merged (code+review successors through
> `690b0ff7`).

## 1. Required end state (per kernel)

**RES001-K1 — RELEASED(env) ⇒ current(env) is a committed checkpoint produced by this RELEASE op ∧ ownership
closure verified ∧ owner unset.**
End state: the `RELEASED` terminal is written only by the dedicated fenced Store primitive (Q2c) that, inside one
SQLite immediate transaction, re-checks the full fence `(env, generation, owner, op token, state_version)`, requires
the op to be the active `RELEASE` operation in `ADMITTED|RUNNING` phase, requires the durable `checkpoints` row for
the reserved checkpoint (CHK002 S1 table) with revision == the op's reservation and revision > prior current,
requires the durable allocation row to be `state='released'` (or `ALREADY_RELEASED`-equivalent proven from the same
row), and only then sets `environments.state='RELEASED'`, `current_checkpoint_id = <C2>`, `current_owner_id = NULL`,
ends the live `environment_runtime_owners` row (`ended_at`), clears `active_operation_id`, bumps `state_version` and
terminalizes the op (`phase='COMPLETED'`, `requires_verification=0`). Any partial precondition ⇒ zero mutation.
The pack-local pure authority is the frozen ENV002 helper `releaseTerminalState` (contracts `environment.ts:685`):
`RELEASED` requires `checkpoint_committed && ownership_released`; `save_failed ⇒ READY`; otherwise `RELEASING`.

**RES001-K2 — release call happens-after CHECKPOINT_COMMITTED durable.**
End state: `AllocationManager.releaseEnvironment` (allocation.ts:675) is invoked only from the release
orchestration's post-publication path — i.e., after the C2 `checkpoints` row + `current_checkpoint_id` move have
been committed by the release-internal publication transaction. The frozen predicate
`releaseEffectsInvocable(saveFailed)` (contracts `environment.ts:675`) is the exported gate: a save-failed path
returns `false` and the orchestration never reaches the allocator. Every test proves ordering with a
provider/allocator spy whose call count stays `0` until the checkpoint row exists (direct-construction cases
`RES001-DC-K2-*`).

**RES001-K3 — Save phase failure ⇒ release calls = 0 ∧ state READY ∧ owner retained.**
End state: any failure of the internal save (claim, capture dispatch, upload/readback, publication CAS) terminalizes
the RELEASE op as `FAILED`, restores `environments.state='READY'`, retains `current_owner_id`, the live owner row
(`ended_at` NULL) and the live allocation, and leaves `current_checkpoint_id` and release-effect counters untouched.
The dedicated restore primitive (Q2d) performs this in one transaction with the same CAS fence discipline as
`finalizeEnvironmentDelete` (sqlite.ts:3390). Same request key + same input re-observes the failed op/result; no
implicit second capture; no release call ever recorded (spy count 0).

**RES001-K4 — after CHECKPOINT_COMMITTED, retries reuse the same effect identity and never create a new checkpoint.**
End state: the release effect identity is persisted (op effect facts, Q2b) before `releaseEnvironment` is called and
is deterministic from `(env_id, op_id, allocation_id)`; `releaseEnvironment` is always called with that same
`effectKey`. A retry after ambiguity/timeout/restart calls the allocator with the same key — ALLOC001's own
write-ahead + effect-key guard (allocation.ts:694–699, 690–692) converges on the same effect and reports
`AMBIGUOUS` for a foreign key. A retry never re-dispatches capture (registry single-command dedupe) and never
reserves a second checkpoint revision; the C2 descriptor committed before `RELEASING_COMPUTE` is immutable.

**RES001-K5 — RELEASING unresolved ⇒ no new execution/Save/Resume admitted.**
End state: while `environments.state='RELEASING'` with an active op, the frozen ENV001 admission matrix
(`admitEnvironmentOperation`, contracts `environment.ts:584`; RELEASE case 630–636) plus the one-active-op and
one-live-execution store authority (sqlite.ts:3021–3034) reject EXECUTE/SAVE/RESUME/second RELEASE/DELETE-before-closure
before any effect. RES001 adds no admission bypass; its direct-construction oracles drive
`EnvironmentService.claimOperation` against a durable `RELEASING` row and assert typed denial
(`RELEASED`-only RESUME denial line contracts 640–641, READY-only SAVE denial 615–617, READY-only RELEASE 630–632).

## 2. Protocol ordering (RELEASE op phases)

Frozen names: `RELEASING → [internal SAVING] → CHECKPOINT_COMMITTED(C2) → RELEASING_COMPUTE → RELEASED`
(W2-R1 §RES001 contract; L2 §8 Release protocol). Durable representation of internal phases is Controller decision
Q4 (recommended: op-internal facts written only by the Q2 primitives; `environments.state` carries `RELEASING`;
`EnvironmentOperationPhaseSchema` is not widened).

1. **Claim (RELEASING).** `EnvironmentService.claimOperation(principal, envId, "RELEASE", requestKey, inputHash,
   expectedStateVersion)` (environments.ts:412) — tenant authorized, `READY` idle (RELEASE case, contracts
   630–636), no active op, no non-idle execution; store re-runs ENV001 admission and claims the active slot in one
   transaction (sqlite.ts:2970–3067). The Q2a primitive persists the `RELEASING` state transition + op token in the
   same claim transaction (mirrors CHK002's `claimCheckpointSave` SAVING pattern). First-Release case: env has no
   prior `current_checkpoint_id` — admitted; `current_checkpoint_id` being NULL or set does not gate RELEASE.
2. **Internal Save phase (same op token — not a public Save).** Resolve the reserved checkpoint revision and the
   live `AllocationRef` from durable authority (`store.findLiveAllocation`, as CHK002's
   `CheckpointSaveService.requireCurrentAllocation` does, checkpoint-save.ts:293) and dispatch the CHK002 typed
   capture command (`CheckpointSaveCaptureCommandSchema`, checkpoint-save.ts:77 — `command_kind:
   "checkpoint_save_capture"`, server-owned identities + op-scoped storage prefix from
   `checkpointSaveStoragePrefix` checkpoint-save.ts:47) under the **RELEASE** op's `op_id`/`operation_token`
   through the Q3 seam. The node handler (CHK002 branch `environment-runner.ts:670`) verifies incarnation,
   true quiescence and current owner root, captures, puts and readback-verifies — op-kind agnostic, unchanged.
   A concurrent public `SAVE` claim is structurally impossible: SAVE requires `READY` (contracts 615) and the
   active-op slot is held by RELEASE (RES001-N2).
3. **Publication (CHECKPOINT_COMMITTED(C2)).** On authenticated capture completion, run the CHK002 Tx2-shape
   publication under the RELEASE token: recompute the CHK001 publication decision **inside** the metadata
   transaction, insert the immutable `checkpoints` row, move `current_checkpoint_id`, persist the
   `CHECKPOINT_COMMITTED` phase fact. This transaction is release-scoped (new primitive, Q2) because the CHK002
   Tx2 primitive is bound to the SAVE authority (see Q1 — the exact CHK001 predicate reconciliation is the
   Controller's, not the Builder's). CAS loss ⇒ nothing published; uploaded bytes remain a non-authoritative
   orphan; op stays live for the idempotent retry path of CHK002 (same key observes, never recaptures).
4. **RELEASING_COMPUTE.** Persist the deterministic release effect identity (Q2b) and call
   `AllocationManager.releaseEnvironment({consumer:{consumer_kind:"environment", env_id, owner_id, generation},
   allocationId, epoch?, effectKey})` (allocation.ts:675; the exact recorded allocation/owner/epoch from the
   durable allocation row — never caller-supplied). Outcomes:
   - `RELEASED | ALREADY_RELEASED` → go to 5.
   - `AMBIGUOUS` (allocation.ts:736) → stay `RELEASING` with C2 current; retain the recorded effect; retry only
     the same effect identity (K4); no Execute/Save/Resume/new Release admitted (K5).
   - `REJECTED_NOT_OWNER` (allocation.ts:677–688) ⇒ implementation/fence defect surfaced as evidence; state stays
     `RELEASING`, never `RELEASED`; route to review/Controller (never silently retried with a mutated fence).
5. **RELEASED terminal.** The Q2c primitive (kernel K1 end state) commits `RELEASED` + owner-unset + current=C2 +
   op terminal in one transaction after `RELEASED|ALREADY_RELEASED` is observed from the durable allocation row.

**Tx boundaries.** Every external I/O (capture dispatch, storage put/readback, provider/allocator release) runs
outside SQLite transactions; only the four fenced metadata transactions (claim/RELEASING, C2 publication,
effect-record + phase advance, RELEASED commit / READY restore) run inside `environmentImmediate`. The Store never
calls allocator, registry, storage or node code from inside a transaction (ENV002 precedent, sqlite.ts:3093).

**Restart reconstruction.** `store.listNonTerminalEnvironmentOperations` (sqlite.ts:3511) /
`EnvironmentService.reconstructNonTerminalOperations` (environments.ts:771) returns the live RELEASE op
(`requires_verification=1`, no writer authority). The release orchestration exposes a reconstruction path:
- op in internal SAVING → resolve per CHK002 failure rules: if no verified durable backing/C2 exists, the op is
  FAILED via Q2d (READY, owner retained, release calls 0); no implicit second capture under a stale token.
- CHECKPOINT_COMMITTED/RELEASING_COMPUTE → verify durable facts (checkpoints row, allocation
  `release_effect_key`) and retry the same effect identity only (K4); never recapture, never a new revision.
- No automatic replay of node commands; ENV002 P3-OBS-1 carried (transitional-state results ⇒ conflict + evidence).

## 3. Failure semantics (per kernel)

| Window (L2 §8 row) | Required outcome |
|---|---|
| Save phase fails before C2 ("Upload fails") | op FAILED, `READY` + owner + allocation retained (K3, Q2d); `release_calls=0`; RES001-F1 |
| C2 committed, response to caller lost | same request key observes same op/phase; no automatic second Save, no release replay; RES001-F4 path |
| C2 committed, provider release uncertain ("C2 committed, provider release uncertain") | stay `RELEASING` with C2 current; verify/retry same exact ownership effect; retain C2; no new execution (K5); RES001-F2/F3 |
| Retry after ambiguity | same `effectKey`; ALLOC001 effect guard converges; `ALREADY_RELEASED` acceptable terminal input; never a new capture/revision (K4); RES001-F3 |
| CP restart during op ("CP restart during op") | reconstruct durable intent per §2 Restart; converge without double release or recapture; RES001-F4 |
| External runtime loss / node loss | reported failure/unavailable per ENV002 loss classes (`classifyEnvironmentLoss`, contracts 715+) — never a normal `RELEASED` (K1); RES001-F5 |
| First Release, never manually saved | internal save produces C1; `RELEASED` exists only with valid current checkpoint (K1); RES001-P1 |

## 4. Must-not boundaries

No Save codec/capture/restore/storage-transport reimplementation; no allocator/scheduler internals or placement
changes; no provider SDK calls outside `AllocationManager.releaseEnvironment`; no Store DDL/schema edits; no second
public Save inside Release; no recapture-as-retry; no destructive Release-without-Save; no autosave; no false
`RELEASED` (incl. from `AMBIGUOUS`, `REJECTED_NOT_OWNER`, runtime loss, or object presence); no widening of
`EnvironmentOperationPhaseSchema`/S0 without Controller amendment (Q1/Q4); no API/UI/CLI/RES002/API002/WIR001
composition; no S5 edits; no implicit second capture under a stale token; no release call before the C2 row is
durable; no new-package/new-dependency introduction (S5 belongs to WIR001).

## 5. Real environment notes

Provider/lease effects are fake-backed with explicit counters by default; `VAL001` owns real provider effects.
`RUNX_RES001_FIXED_POOL=1` records a real fixed-pool ownership outcome; `RUNX_RES001_LEASE=1` gates the real
lease-release tuple — absent gate ⇒ `LEASE_RELEASE_REAL_EFFECT=NOT_CLAIMED` (explicit non-claim, not failure).
Restart/convergence oracles (RES001-F4) run against a real on-disk SQLite store with process kill + reopen; this
claims no power-loss durability. Every describe owns its env/allocation/op/storage-prefix/database identities; no
shared services are restarted; no host networking. Evidence per W1-R1 under `verify/v0.4-res001/<run-id>/`
(raw `.txt` + `SHA256SUMS`; exact SHA/tree, commands/exits/counts, effect counters, non-claims).

## 6. Stop conditions

Stop `EXECUTION_PACK_INVALID` / `TASK_PACK_DEFECT` (route to Controller on #110, copy on #125) for: any open
CONTROLLER_DECISION (Q1–Q4) at Builder claim; `CHK002@PENDING_MERGE` still unreplaced; any CHK002-branch anchor
that no longer matches the merged tree; need to edit S0 contracts beyond an explicitly adjudicated Q1 amendment;
need for Store DDL changes; absence of an additive S2 seam without editing CHK002-owned lines; any pressure to
call the allocator before C2 is durable, to report AMBIGUOUS as released, or to recapture as a retry shortcut;
required real tuple unavailable at validation (BLOCKED with command/exit/log; unit/fake evidence still required
and is not a PASS of the real tuple).
