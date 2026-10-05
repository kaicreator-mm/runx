# RES002 implementation map — Resume Orchestration — PREP draft

> **DRAFT / NOT BOUND.** All anchors are `file:line` as read at the stated SHA. Base anchors are valid at
> `version/v0.4.0@690b0ff70a84c2ec7667ca4fffec9652292d3c1f` (tree `999add4974f6df60e0ad8bf7c13af4a36325acc7`).
> `CHK003-SEC1@` anchors are from `9ec3a2c` (PR #202, merged after the base — line numbers in
> `packages/node-agent/src/checkpoint-restore.ts` shift +59 after ~L782; symbol identity is the anchor of
> record). `RES001@` anchors are PENDING — the RES001 orchestration code is not yet pushed; the Controller
> re-anchors against the merged RES001 tree at bind. Any mismatch at bind is a stop (`TASK_PACK_DEFECT`),
> never a fuzzy re-anchor.

## 1. Live seams this pack composes (read-only unless stated)

### S0 contracts (frozen; no edits without Controller amendment — Q4/Q5)

- `packages/contracts/src/environment.ts`
  - `EnvironmentStateSchema` :95–105 — includes `RESUMING` :100 and `RELEASED` :102 (no schema work needed).
  - `EnvironmentSchema` :107–136 — `generation` :120-121 ("bumped on every replacement (Resume starts fresh)"),
    `current_owner_id` :124, `current_checkpoint_id` :126, `active_operation_id` :129.
  - `RuntimeOwnerSchema` :138–158 — `ended_at` :157 ("Set only by exact ownership release (Release) or Delete
    closure"); the resume's NEW owner row is inserted with `ended_at` NULL by the Q2b primitive.
  - `EnvironmentOperationKindSchema` :165–173 — includes `RESUME` :170. `EnvironmentOperationPhaseSchema` :175 —
    `ADMITTED|RUNNING|COMPLETED|FAILED` only (Q4).
  - `EnvironmentOperationSchema` :185–204 — `pinned_checkpoint_id` :197-198 ("Resume/Save pin the checkpoint
    reference at operation start") — the claim-time pin and the commit-time CAS anchor.
  - Fence helpers: `EnvironmentFenceFields` :436, `commandFenceFields` :446, `resultFenceFields` :450,
    `checkEnvironmentFence` :502.
  - `admitOwnerAttachment` :546–566 — one live owner; "owner generation is stale" deny :559-561.
  - `admitEnvironmentOperation` :584–658 — **RESUME case :639–647 (RELEASED + pinned current checkpoint
    reference; denial :644)**; DELETE requires READY|RELEASED :648-655 — Q1 evidence.
  - `resumeTerminalState({restore_verified, currentness_verified, enforcer_ready})` :699–705 — the frozen
    ENV002 op-phase helper: the pack's terminal-state authority (`READY | RESUMING`).
  - `classifyEnvironmentLoss` :729–733, `canAutoReplayEnvironmentCommand` :738, `timeoutAdmitsConcurrentWriter`
    :743 — loss/replay truth for F2/runtime-loss rows.
- `packages/contracts/src/checkpoint.ts`
  - `CheckpointRestoreRequestSchema` :532–543 — `current_ref` nullable :536; `checkCheckpointRestoreCompatibility`
    :581–591 maps a null ref to `absent_current` :586 — RES002 never relies on this path (Q1-A detects absence
    pre-claim; RES002-DC-K2-null-ref-never-restored).
  - `canInstallStagedRestore` :620 — install-authorization recheck consumed inside the CHK003 chain.

### ENV002 environment domain (read-only)

- `packages/control-plane/src/environments.ts`
  - `EnvironmentService` :168; owner-mint/effect-mint create pattern :251–259; `allocations.acquireEnvironment`
    call shape :329–339 (the "ENV002 create-owner helper" seam RES002 mirrors for generation N+1);
    `recordEnvironmentAllocation` call :344–358; `claimOperation` :412 (idempotency history :427–449, stale
    state_version :451–456, admission :459–466, **pin capture :494–495**, store claim :503–509);
    `advancePhase` :530 (RUNNING only); `completeOperation` :546; `commitReady` :567–630 (CREATE-only READY
    model: digest/revision re-verification :592–616 — the fact discipline RES002's Q2b primitive mirrors for
    RESUME); `reconstructNonTerminalOperations` :771 (projection only, no writer authority).
- `packages/control-plane/src/store/sqlite.ts`
  - `environmentImmediate` :2850; `guardEnvironmentFence` :2894–2919 (`ownerAuthority` "env" vs "allocation"
    modes :2905–2909 — the allocation mode is what lets the resume record the new-generation allocation while
    `current_owner_id` is NULL).
  - `claimEnvironmentOperation` :3049–3146 (admission re-run against current durable row :3090–3113; pin
    re-check :3114–3116; race authority :3132–3143) — **does NOT write a transitional state** (no RESUMING
    write exists anywhere in the base).
  - `recordEnvironmentAllocation` :3148–3188 — validates `effectId === acquire_effect_key` :3170-3171 and
    consumer/owner/generation vs fence :3162–3169 (works for the resume's NEW generation allocation).
  - `advanceEnvironmentOperation` :3190–3239 — terminal writes **no** environment state :3225–3233.
  - `commitEnvironmentReady` :3241–3350 — **CREATE-kind-guarded :3251-3252, CREATING-guarded :3255-3256**; the
    fact-re-verification model (digest :3268–3280, live allocation :3283–3305, one live owner :3306–3312,
    READY CAS :3328–3338, op terminal :3339–3347) that Q2b mirrors for RESUME (K1).
  - `finalizeEnvironmentDelete` :3469–3567 — the ownership-closure terminal model (Q2 primitive shape precedent).
  - CHK002 block: `claimCheckpointSave` :3600–3690 (SAVING claim + post-claim fence encoding :3659–3661 — the
    Q2a pattern for the RESUMING claim incl. generation advance);
    `publishCheckpoint` :3701–3809 (SAVE-guarded :3714–3724; prior-revision CAS :3737–3746 — the currentness-CAS
    discipline Q2b mirrors as `current_checkpoint_id == pinned`);
    `failCheckpointSave` :3817–3849 (kind-guarded failure terminalizer — the Q2c pattern restoring RELEASED).
  - `getCheckpoint` :3851–3855 — pinned `CheckpointDescriptor` resolution.
  - `listNonTerminalEnvironmentOperations` :3857–3870.
  - Environment state writes inventory (Q2 evidence): `'READY'` :3329, :3783, :3837; `'DELETED'` :3534;
    `'SAVING'` :3671 — **no `'RESUMING'`/resume terminal write exists**.
- `packages/control-plane/src/store/schema.ts`
  - `environments` :217–239 (`generation` :225, `current_checkpoint_id` :228); `allocations` :133–160
    (`release_effect_key` :150, `release_outcome` :151); `environment_runtime_owners` :242–258;
    `environment_operations` :260–280; `checkpoints` :309–322 (`UNIQUE (env_id, checkpoint_revision)` :322);
    `idx_allocations_live_consumer` :419, `idx_environment_live_owner` :435, `idx_environment_active_op` :437,
    `idx_environment_live_execution` :439. **No DDL change requested (Q2).**

### ALLOC001 allocation seam (read-only)

- `packages/control-plane/src/allocation.ts`
  - `EnvironmentAllocationIdentity` :48–52; `EnvironmentAcquireInput` :64–69 (`effectKey` — "Immutable
    orchestration effect identity supplied by the Environment op"); `EnvironmentAcquireResult` :89–91;
    `EnvironmentReleaseInput` :93–100; `EnvironmentReleaseResult` :103–106; `acquireEnvironment` :348
    (idempotent per effect key; K3-AMBIGUOUS never reported as allocated);
    `releaseEnvironment` (per RES001 map :675–724; foreign-effect AMBIGUOUS :690–692) — the resume failure path
    releases ONLY the new-generation allocation through it.

### RT003 revision authority (read-only)

- `packages/control-plane/src/runtime-revisions.ts` — `RuntimeRevisionService.getRevision` (used by
  `commitReady` environments.ts:592); store-level `Store.getRevision` (used by registry :533, :549). The resume
  verify step re-reads the RT003 READY record and requires
  `actual_digest == revision.manifest_digest == owner.actual_digest` (K1).

### S2 slot — typed Environment handler registry (RES002 adds its resume registrations here)

- `packages/control-plane/src/environment-agent-registry.ts` (base)
  - `environmentMatchesFence` :129–135 (generation-included fence — the K4/ENV003-K1 rejection authority);
    `queuePrepare` :185–201 (immutable-input dedupe pattern :188–199); `queueExecute` :203–220; `poll` :222–257
    (capability negotiation :232, :246–247); `handleResult` :259+ (full-fence admission, stale/revoked/retired
    dispositions).
  - CHK002 additions (merged): `registerCheckpointSaveCaptureHandler` :404–411;
    `queueCheckpointSaveCapture` :417–480 (**hard-codes `state !== "SAVING"` :428–430 and `operation.kind !==
    "SAVE"` :437–441**); `dispatchCheckpointSaveCapture` :486–496 (minted-command integrity check :488–491).
  - `assertQueueAuthority` :498–530 — **prepare is CREATE+CREATING-guarded :512–515**; execute is READY-guarded
    :516–518 — neither admits (RESUMING, RESUME) ⇒ Q3.
  - `requiredCapability` :532–546 (ENV003 capability tuple incl. checkpoint contract version — RES002-N3
    reuses unchanged); `revisionProjection` :548–578 (RT003 `repository@manifest_digest` for the exact-revision
    materialize).
  - Default expected RES002 edit (Q3-A): additive resume-scoped `queueResumePrepare` (admitting
    `state === "RESUMING"` ∧ `operation.kind === "RESUME"` with create-owner input shape + the same immutable
    input dedupe) and `queueCheckpointRestoreInstall`/`dispatchCheckpointRestoreInstall` (single minted restore
    command per op, integrity-checked dispatch) + one-time handler registration slots. Zero deleted lines.

### CHK003 restore module (read-only dependency; SEC1 posture binding)

- `packages/node-agent/src/checkpoint-restore.ts` (base line numbers; SEC1 shifts +59 after ~L782)
  - `CheckpointRestoreStatus` :38–46 — the closed typed outcome set (INSTALLED | CHECKPOINT_MISSING |
    CHECKPOINT_CORRUPT | CHECKPOINT_WRONG_MEMBERSHIP | CHECKPOINT_INCOMPATIBLE | UNSAFE_MEMBER |
    QUOTA_EXCEEDED | STAGING_INTERRUPTED); `CheckpointRestoreOutcome` :59–65.
  - `CheckpointRestoreDeps` :77–84 (strict: storage read port, resolveRuntimeRevision, limits {policy, worker},
    stagingParent); `CheckpointRestoreInput` :86–90 (request + descriptor + targetRoot + runtimeLimits).
  - `createCheckpointRestoreOutcome` :301–323 — the sanitized closed-result boundary (failure evidence redaction
    :286–299; failure outcomes may not carry installed facts :313–315).
  - `createCheckpointRestorer` :886–967 — **the only SEC1-authorized restore entry**. Constraints RES002's
    caller must satisfy: `targetRoot` must be a direct child of `stagingParent` :893–895; the target must NOT
    already exist :940 (`installValidatedCheckpointRestore` refuses an existing target :839, cross-filesystem
    install forbidden :848); staging is cleaned on every failure :953–960.
  - CHK003-SEC1@ (`9ec3a2c`): `assertStagedInstallLayout` (new, ~L785) enforces install symlink-target +
    descendant-under-symlink-ancestor rules before any proof is minted; `packages/node-agent/src/index.ts`
    exports narrowed to `createCheckpointRestoreOutcome`, `createCheckpointRestorer` and their types — the
    staged-proof helpers are package-internal and **unauthorized** for RES002 (SEC1 commit e02e6a8, PR #200).
  - RESTORE LIMITS: runtime limits come from the typed restore request (RES002, from the RT003 revision
    record); policy/worker limits are constructor deps (WIR001 composition; tests inject); missing source fails
    closed (CHK003 pack `restore_limit_authority`).

### Node-agent runner (S3; Q3-A extension is the only edit)

- `packages/node-agent/src/environment-runner.ts`
  - `runOnce` :503–536 — poll dispatch admits only `prepare` | `execute` :529 (no restore command kind exists).
  - `prepare` :560–643 — owner root creation :570–572 (mode 0700), exact-revision materialize (dockerfile source
    :573–581; prebuilt ⇒ empty root), enforcer verification to true idle :583–594, prepare facts :608–615
    (`materialization_id`, `actual_digest`, `workspace_instance`, `capability_id`, `enforcer_id`).
  - CHK002 additive-handler pattern :654–726 — `registerCheckpointSaveCaptureHandler` :654–670 (strict
    capability-key rejection :658–662, one-time registration :663–665); `handleCheckpointSaveCapture` :672–726
    (incarnation check :677–679, quiescence gate :680–682, owner-root currency :683–695, server-owned key
    prefix check :705–708). **The Q3-A restore handler mirrors this shape**: strict deps (the
    `createCheckpointRestorer` port + read-only storage read port), refuses foreign capability keys, refuses
    while an owner command is in flight, restores the pinned descriptor into the fresh owner root, returns the
    typed `CheckpointRestoreOutcome` verbatim.
  - `ownerWorkspacePath(workspaceBase, {env_id, generation, owner_id})` (used :561, :683) — the fresh owner
    root path for generation N+1; the restore `targetRoot` is this new root and `stagingParent` is its parent.
- `packages/node-agent/src/checkpoint-capture.ts` — CHK002's node-local command-schema module (:89
  `CheckpointSaveCaptureCommandSchema`); the Q3-A `checkpoint-restore-command.ts` mirrors this split (CP module
  + node-local mirror), avoiding any S0 edit.

## 2. New modules (within write set)

- `packages/control-plane/src/resume-orchestration.ts` (name provisional; new file):
  - `ResumeOrchestrationService(deps)` — strict dependency admission (store, environments service or store-level
    claim, registry, allocator port (exactly `acquireEnvironment`/`releaseEnvironment` shapes), now, limits; any
    extra capability key rejected, mirroring checkpoint-save.ts:114/:164).
  - `resume(request)` — §2 protocol steps of EXECUTION_CONTRACT; same request-key idempotency semantics
    (observe before claim); pre-claim NO_VALID_CHECKPOINT check (Q1-A).
  - `reconstruct(op)` — restart projection per §2 Restart; verification only, no automatic replay.
  - All state writes delegate to the Q2 primitives; the service itself performs no SQL.
- Q2 primitives (only if Q2-A granted), inserted at the bound interface tail (`sqlite.ts` Store interface, after
  `listNonTerminalEnvironmentOperations` :697) and class tail (after :3870, after the RES001 merge block):
  1. `claimEnvironmentResume` — one transaction: tenant + RESUME admission re-run (contracts :639–647) +
     pinned current checkpoint row check + INSERT op (kind RESUME, `pinned_checkpoint_id`, post-claim fence
     values) + conditional UPDATE `state='RESUMING'`, `generation = generation + 1`,
     `state_version = state_version + 1`, `active_operation_id` WHERE `state='RELEASED'` ∧
     `current_checkpoint_id = pinned` ∧ no active op (Q2a; recommended generation encoding, Controller-fixed).
  2. `commitEnvironmentResumeReady` — one transaction: full fence + active RESUME op + positive
     restore/currentness/enforcer facts + RT003 digest match + live new-generation allocation + one-live-owner
     guard + `current_checkpoint_id` still pinned; inserts the new owner row, sets `state='READY'`,
     `current_owner_id = new owner`, keeps `current_checkpoint_id`, terminalizes op (Q2b; model
     `commitEnvironmentReady` :3241–3350).
  3. `failEnvironmentResume` — one transaction: marks the RESUME op FAILED with the typed result and restores
     `state='RELEASED'` under CAS (Q2c; model `failCheckpointSave` :3817–3849).
- Q3-A node module `packages/node-agent/src/checkpoint-restore-command.ts` (+ its test): node-local typed
  restore command/outcome schema (checkpoint-capture.ts precedent), server-owned identities only, storage read
  port by reference.

## 3. Edit discipline

| Path | Rule |
|---|---|
| `packages/control-plane/src/resume-orchestration.ts` | new file (local operator per R2) |
| `packages/control-plane/test/resume-orchestration.test.ts` | new file; every oracle ID named |
| `packages/control-plane/src/environment-agent-registry.ts` | S2 slot: additive resume queue/dispatch/registration methods only at bound anchors; **zero deleted lines**; Q3-A default |
| `packages/control-plane/src/store/sqlite.ts` | **only if Q2-A granted**: additive method-only primitives at the bound interface/class tails, AFTER the merged RES001 block; zero DDL; zero deleted lines; S1-adjacent serialization recorded (RES002 is not an S1 holder) |
| `packages/node-agent/src/environment-runner.ts` | **only if Q3-A granted**: additive `registerCheckpointRestoreInstallHandler` + `handleCheckpointRestoreInstall` at the CHK002-pattern anchor; zero deleted lines (S3) |
| `packages/node-agent/src/checkpoint-restore-command.ts` (+ test) | **only if Q3-A granted**: new node-local schema module |
| `packages/contracts/**`, `environments.ts`, `allocation.ts`, `runtime-revisions.ts`, `store/schema.ts`, `checkpoint-save.ts`, `checkpoint-restore.ts`, `checkpoint-capture.ts`, `node-agent/src/index.ts`, legacy gateway/runner, root manifests | read-only; any perceived need = stop and route |

## 4. Drift risks

- **SEC1 (9ec3a2c)**: `checkpoint-restore.ts` +59 lines after ~L782; `index.ts` exports narrowed. All SEC1-era
  anchors above are dual-noted (base : symbol). Bind re-verifies against ≥ 9ec3a2c.
- **RES001 merge (PENDING)**: adds `release-orchestration.ts`, Q2 store primitives, Q3 registry methods —
  shifting `sqlite.ts` / `environment-agent-registry.ts` line numbers and inserting at the same interface/class
  tails and S2 slot. RES002's additions serialize AFTER the RES001 blocks (merge order ENV003 → CHK002 →
  RES001 → RES002). All `RES001@` expectations (RELEASED terminal facts, RELEASED-commit primitive shape) are
  read from the bound RES001 pack, not from code.
- CHK002/ENV003 surfaces are merged and stable at this base, but RES001's registrations will still shift the
  registry/runner anchors — symbol-level identity is the anchor of record.
- `handleResult` section start is cited :251 in the RES001 map and :259 in this draft (same symbol) — bind-time
  verification resolves by symbol, not line.
