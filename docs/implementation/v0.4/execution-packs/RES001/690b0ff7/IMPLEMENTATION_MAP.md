# RES001 implementation map — Release Orchestration — PREP draft

> **DRAFT / NOT BOUND.** All anchors are `file:line` as read at the stated SHA. Base anchors are valid at
> `version/v0.4.0@b95c830e29323ba694485b10533413d23b142483`. `CHK002@` anchors are from
> `origin/task/v0.4-CHK002-workspace-save` (final modulo review, pack bound at this same base) and are **drift
> risks** until CHK002 merges — the Controller re-verifies each against the merged tree at bind time; any mismatch
> is a stop (`TASK_PACK_DEFECT`), never a fuzzy re-anchor.

## 1. Live seams this pack composes (read-only unless stated)

### S0 contracts (frozen; no edits without Controller amendment — Q1/Q4)

- `packages/contracts/src/environment.ts`
  - `EnvironmentStateSchema` :95–105 — includes `RELEASING`, `RELEASED`, `SAVING` (no schema work needed).
  - `EnvironmentOperationKindSchema` :165–173 — includes `RELEASE`.
  - `EnvironmentOperationPhaseSchema` :175 — `ADMITTED|RUNNING|COMPLETED|FAILED` only (Q4).
  - `EnvironmentSchema` :107–136 — `current_owner_id` :124, `current_checkpoint_id` :126,
    `next_checkpoint_revision` :128, `active_operation_id` :129.
  - `RuntimeOwnerSchema` :138–158 — `ended_at` :157 ("Set only by exact ownership release (Release) or Delete
    closure" — Release is RES001's write).
  - `EnvironmentIdleFactsSchema` :278, `isEnvironmentIdle` :286.
  - Fence helpers: `EnvironmentFenceFields` :436, `commandFenceFields` :446, `resultFenceFields` :450,
    `checkEnvironmentFence` :502.
  - `admitEnvironmentOperation` :584 — SAVE case :618–626 (READY idle), **RELEASE case :630–636 (READY idle;
    owns an internal Save phase under the same token)**, RESUME :639, DELETE :647.
  - `releaseEffectsInvocable(saveFailed)` :675 — K2/K3 exported gate.
  - `releaseTerminalState({save_failed, checkpoint_committed, ownership_released})` :685–691 — the ENV002
    op-phase helper: the pack's terminal-state authority (READY | RELEASING | RELEASED).
  - `classifyEnvironmentLoss` :729 — F5 loss truth.
- `packages/contracts/src/checkpoint.ts`
  - `isCheckpointPublicationAuthorizationIntact` :388 — binding-integrity recheck reused inside any publication
    transaction.
  - `decideCheckpointPublication` :432 — **denies unless `environment.state === "READY"` (:450) and
    `operation.kind === "SAVE"` (:461)**; CHK002 merge amends READY→SAVING per its Q1 adjudication and defers the
    release-internal case to RES001 → **Q1 CONTROLLER_DECISION**.

### ENV002 environment domain (read-only)

- `packages/control-plane/src/environments.ts`
  - `EnvironmentService` :168; `claimOperation` :412 (idempotency history :427–449, admission re-run at Store
    :3028–3034); `advancePhase` :530 (RUNNING only); `completeOperation` :546; `commitReady` :567 (CREATE-only
    precedent for a kind-guarded terminal primitive);
    `reconstructNonTerminalOperations` :771 (projection only, no writer authority).
- `packages/control-plane/src/store/sqlite.ts`
  - Store interface ENV002 block :623–678 — `claimEnvironmentOperation` :628, `recordEnvironmentAllocation` :635
    (records **acquire** effect keys only; impl :3069–3109 validates `effectId === acquire_effect_key` :3091 —
    cannot record a release effect ⇒ Q2b), `advanceEnvironmentOperation` :641 (impl :3111–3160; terminal clears
    active op :3147–3157 but writes **no** environment state), `commitEnvironmentReady` :648 (impl :3162 — the
    kind-guarded, fact-re-verified terminal model), `finalizeEnvironmentDelete` :667 (impl :3390–3488 — the
    ownership-closure terminal model: validates allocation released in-transaction :3417–3441, one transaction
    sets state + ends owners :3466–3470 + terminalizes op :3479–3485),
    `listNonTerminalEnvironmentOperations` :677 (impl :3511).
  - Existing environment state writes: `'READY'` :3250, `'DELETED'` :3455 only — **no `RELEASING`/`RELEASED`
    write exists** (CHK002 adds `SAVING`); hence Q2.
  - `guardEnvironmentFence` :2815; `environmentImmediate` :2771 (the transaction helper all new primitives use).
  - Store interface tail anchor: `listNonTerminalEnvironmentOperations(tenant?: string): EnvironmentOperation[];\n}`
    :677–678 (CHK002 inserts its block at the same seam — merge order matters).
- `packages/control-plane/src/store/schema.ts`
  - `environments` table :217–239 (`current_checkpoint_id` :228, `next_checkpoint_revision` :229); allocation
    and runtime-owner tables already carry everything needed (no DDL change requested).
  - CHK002's S1 anchors for merge-order awareness: DDL anchor comment `-- Woodpecker agent-lease extras` :307,
    index anchor `idx_environment_exec_history` :426, `checkpoints` table + indexes inserted by CHK002.

### ALLOC001 allocation seam (read-only)

- `packages/control-plane/src/allocation.ts`
  - `EnvironmentReleaseInput` :93–100 (`consumer: EnvironmentAllocationIdentity`, `allocationId`, `epoch?`,
    `effectKey` — "Immutable release effect identity supplied by the Environment op").
  - `EnvironmentReleaseResult` :102–106 — `RELEASED | ALREADY_RELEASED | REJECTED_NOT_OWNER | AMBIGUOUS`.
  - `releaseEnvironment` :675–724 — exact ownership guards :677–688, ALREADY_RELEASED :689, foreign-effect
    AMBIGUOUS :690–692, **write-ahead `state='releasing'` + `release_effect_key` before any provider effect**
    :694–699, fixed-pool release :702–710, lease release :712–721, `markReleased` :726, `markReleaseAmbiguous`
    :736. RES001 calls this and never reaches past it into provider/lease/pool internals.

### S2 slot — typed Environment handler registry (RES001 adds its release registration here)

- `packages/control-plane/src/environment-agent-registry.ts` (base)
  - `EnvironmentAgentRegistry` :155; `queuePrepare` :177 / `queueExecute` :195 (immutable-input intent dedupe
    pattern :181–187, :199–206); `poll` :214; `handleResult` :251 (full-fence admission, stale/revoked/retired
    dispositions); `registerRoutes` :374; `environmentMatchesFence` :127–133 (includes
    `active_operation_id === fence.opId` — release fence reuses it).
  - `CHK002@` additions (drift risk until merge): `registerCheckpointSaveCaptureHandler` :404,
    `queueCheckpointSaveCapture` :417 (**hard-codes `state !== "SAVING"` :426–428 and `operation.kind !== "SAVE"`
    :437–439** → the release needs its own additive queue/dispatch — Q3), `dispatchCheckpointSaveCapture` :486.
  - Default expected RES001 edit (Q3-A): additive release-scoped `queueReleaseCheckpointCapture` +
    `dispatchReleaseCheckpointCapture` methods + one-time handler registration slot, admitting
    (`state === "RELEASING"`, `operation.kind === "RELEASE"`, current fence, live allocation match) with the same
    single-command immutable-input dedupe; reuses CHK002's `CheckpointSaveCaptureCommandSchema` and node handler
    unchanged. Zero deleted lines; no legacy Job wire changes.
- `packages/control-plane/src/server.ts` :214–222 — composition precedent (ENV003). RES001 wires only if the
  Controller requires server-level registration; CHK002 precedent keeps the module un-wired (tests construct it
  directly); API002/WIR001 own public composition.

### CHK002 Save service (read-only dependency; drift risk until merge)

- `CHK002@ packages/control-plane/src/checkpoint-save.ts` (308 lines)
  - `checkpointSaveStoragePrefix` :47 (op-scoped key derivation, reused verbatim for the release capture order).
  - `CheckpointSaveCaptureOrderSchema` :58 / `CheckpointSaveCaptureCommandSchema` :77
    (`command_kind: "checkpoint_save_capture"` — server-owned identities only).
  - `CheckpointSaveService` :156 — strict deps :114/:164–171 (rejects release/restore/GC keys); `claim` :186
    (Tx1 + single dispatch); `complete` :242 (Tx2 delegation); `fail` :268 (dedicated failure terminalizer);
    `observe` :280 (no re-dispatch). **The release composes the capture/publication *shape* of this service under
    its own op token and own Q1-adjudicated publication predicate — it must not call `CheckpointSaveService.claim`
    (that mints a second public SAVE op).**
- `CHK002@ packages/node-agent/src/environment-runner.ts`
  - `registerCheckpointSaveCaptureHandler` :651; `handleCheckpointSaveCapture` :670 — incarnation + true
    quiescence + current-root checks only (**op-kind agnostic** :676–698) ⇒ reusable by the release unchanged
    (Q3). Node-side S3 registration is CHK002's; RES001 makes **no** node-agent edits.

## 2. New module (within write set)

`packages/control-plane/src/release-orchestration.ts` (name provisional; new file):

- `ReleaseOrchestrationService(deps)` — strict dependency admission (store, environments service or store-level
  claim, registry, allocator port (exactly `AllocationManager.releaseEnvironment` shape), now, limits; any extra
  capability key rejected, mirroring checkpoint-save.ts:114/:164).
- `release(request)` — §2 protocol steps 1–5 of EXECUTION_CONTRACT; same request-key idempotency semantics as
  CHK002 (`observe` before claim; retry after C2 reuses the recorded effect).
- `reconstruct(op)` — restart projection per §2 Restart; verification only, no automatic replay.
- All state writes delegate to the Q2 primitives; the service itself performs no SQL.

## 3. Edit discipline

| Path | Rule |
|---|---|
| `packages/control-plane/src/release-orchestration.ts` | new file (web/local per R2) |
| `packages/control-plane/test/release-orchestration.test.ts` | new file; every oracle ID named |
| `packages/control-plane/src/environment-agent-registry.ts` | S2 slot: additive methods only at bound anchors; **zero deleted lines**; Q3-A default |
| `packages/control-plane/src/store/sqlite.ts` | **only if Q2-A granted**: additive method-only primitives (claim/advance-release-phase, record-release-effect, commit-RELEASED, restore-READY) inserted at the bound interface tail :677 and class tail (before `listNonTerminalEnvironmentOperations` impl :3511); zero DDL; zero deleted lines; serialized after the CHK002 merge |
| `packages/contracts/**`, `environments.ts`, `allocation.ts`, `store/schema.ts`, `checkpoint-save.ts`, `environment-runner.ts`, legacy gateway/runner, root manifests | read-only; any perceived need = stop and route |

## 4. Drift risks (CHK002 merge will change)

- `environment-agent-registry.ts` and `environment-runner.ts` will gain CHK002 blocks before RES001's — all
  CHK002@ line anchors above shift; re-anchor at bind.
- `checkpoint.ts` `decideCheckpointPublication` changes READY→SAVING per CHK002 Q1 — the Q1 adjudication must
  build on the **post-CHK002** predicate text.
- `store/sqlite.ts` gains CHK002's Tx1/Tx2/get/fail block at the same interface tail; RES001's Q2 additions must
  insert after it without deleting CHK002 lines (S1 serialization, not an S1 claim).
- `checkpoints` table existence is CHK002-dependent; the RELEASED commit's checkpoint-row verification fails to
  compile/run pre-merge (by design — CHK002@PENDING_MERGE gates execution).
