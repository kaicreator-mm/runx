# RES002 — Resume Orchestration L3

Status: implementation design for builder dispatch `v0.4-RES002-B1`  
Authority: bound Execution Pack `v0.4-RES002-0fd7230a-E1` (`docs/implementation/v0.4/execution-packs/RES002/0fd7230a/`); frozen WAVE1-R1/WAVE2-R1 Task Pack §RES002; CONTROLLER_ADJUDICATION #110 comment 5982909894 (Q1–Q6)  
Base: `0fd7230a9c3abccb044cd53cbe780adf4ad264a9` (RES001 merge); branch start `d28cd20d3a6b9796a9ab81393c32100de113df8e` (bound pack commit)

## 1. Boundary

RES002 adds exactly one durable capability: resuming a RELEASED Environment end-to-end — a fenced
`RESUMING` claim with generation advance (N→N+1), a fresh generation-(N+1) owner acquired through
ALLOC001, ENV003 exact-revision prepare for the new owner, the CHK003 restore of the PINNED current
checkpoint into the fresh owner root through the SEC1-narrowed `createCheckpointRestorer` chain only,
and the one-transaction fenced READY commit. It reuses ENV001 admission/fence discipline, the CHK002
additive-handler registry pattern, the ENV002 create-owner/allocation-record pattern and ALLOC001
acquire/release unchanged. No restore validator/staging/install internals (CHK003 owner), no allocator
internals (ALLOC001), no Store DDL, no S0 contract widening, no historical/rollback restore, no
process/memory restore, no delete/modify of the current checkpoint on any path, no release of the OLD
generation's allocation from the resume path, no API/UI composition.

## 2. Adjudications as implemented

- **Q1-A** — the absence of a current checkpoint reference is detected by the orchestration BEFORE any
  claim: a visible RELEASED environment with `current_checkpoint_id == null` returns the typed
  `NO_VALID_CHECKPOINT` failure outcome; no op is created, the environment stays RELEASED, the restore
  path is never reached (restore-call spy 0). Zero S0 delta; the frozen RESUME admission predicate
  (contracts `environment.ts` RESUME case) is reused unchanged as the store-level admission re-run.
- **Q2-A** — additive method-only Store primitives in `packages/control-plane/src/store/sqlite.ts`
  (zero DDL, zero deleted lines, serialized AFTER the merged RES001 block):
  `claimEnvironmentResume` (Q2a), `commitEnvironmentResumeReady` (Q2b), `failEnvironmentResume` (Q2c).
  Generation advance N→N+1 happens INSIDE the claim transaction; the op's completion fence is the
  post-claim authority (`expected_generation = N+1`, `expected_state_version = S+1`), mirroring
  `claimCheckpointSave`'s post-claim SAVING encoding. Only these three fenced metadata transactions (plus
  the frozen generic `recordEnvironmentAllocation`) write during a resume; every external I/O runs
  outside SQLite transactions.
- **Q3-A** — additive S2/S3 restore dispatch through the SEC1-narrowed `createCheckpointRestorer` chain:
  - S2 (`environment-agent-registry.ts`): `registerResumePrepareHandler` /
    `queueResumePrepare` / `dispatchResumePrepare` (admitting `state === "RESUMING"` ∧ active
    `operation.kind === "RESUME"` with create-owner input shape + the immutable-input single-command
    dedupe) and `registerCheckpointRestoreInstallHandler` / `queueCheckpointRestoreInstall` /
    `dispatchCheckpointRestoreInstall` (single minted restore-install command per op, integrity-checked
    dispatch, pinned-currency check before mint). Handlers are registered per agent incarnation
    (multi-worker); dispatch routes by `command.agent_incarnation_id` and refuses unmatched identities.
  - S3 (`packages/node-agent/src/checkpoint-restore-command.ts` new module + additive
    `registerCheckpointRestoreInstallHandler` / `handleCheckpointRestoreInstall` in
    `environment-runner.ts`): strict deps (the `createCheckpointRestorer` port only — any extra
    capability key rejected), incarnation fence, quiescence gate (`busy` ⇒ refusal), fresh-owner-root
    currency check, then `restorer.restore(input)` verbatim. The handler never touches staged-proof
    helpers (package-internal per SEC1).
- **Q4-A** — no S0 phase-schema widening. `EnvironmentOperationPhaseSchema` stays
  `ADMITTED|RUNNING|COMPLETED|FAILED`; `environments.state` carries `RESUMING` until the terminal.
  Phase facts ride durable rows only: the op row (`pinned_checkpoint_id`, `effect_ids_json` gaining the
  ALLOC001 acquire effect key through the frozen generic `recordEnvironmentAllocation`), the durable
  allocation row (generation N+1, `acquire_effect_key`), and `result_json` written only by the Q2
  primitives at the terminal. Prepare/restore outcomes are carried by the in-flight drive into the
  commit/failure transaction; there is no fourth mid-flight transaction (EXECUTION_CONTRACT "only the
  three fenced metadata transactions"). Consequence (recorded): an interrupted drive always resolves to
  the failure rules on reconstruction — never a READY claim from reconstruction (RES002-F2 asserts
  `converges_to_READY_or_RELEASED_restored`; a committed READY is observed as terminal).
- **Q5** — CHK003 typed statuses persist verbatim: every non-INSTALLED `CheckpointRestoreStatus` becomes
  the terminal op result `{ outcome: "RESTORE_FAILED", checkpoint_status: <status verbatim>, reason }`
  (sanitized reason carried through). Absent reference (Q1-A `NO_VALID_CHECKPOINT`) is a different
  outcome member — absent ≠ invalid. Handler-level refusals (stale incarnation, not quiescent, target
  not fresh) carry the RES002-local `DISPATCH_REFUSED` outcome class, clearly distinct from CHK003
  statuses. No auto-retry, no replay.
- **Q6** — structural replacement tuple: RES002-P2 runs two disjoint node-agent worker identities
  (own `agent_id`, own incarnation, own workspace base, no shared filesystem path between worker roots);
  ALL checkpoint objects exchange ONLY through the storage backend; ALL authority ONLY through the CP
  store. Gates `RUNX_RES002_REAL_LINUX=1` + `RUNX_RES002_REPLACEMENT_TUPLE=1`; run in the WSL2 Ubuntu
  distro (single distro available on this host) ⇒ `RES002_REPLACEMENT_CROSS_MACHINE=NOT_CLAIMED`
  recorded explicitly (same-kernel non-claim; INT001/VAL001 own the cross-machine proof).

## 3. Protocol (K1–K4 → code)

| Phase | Code location | Kernel |
|---|---|---|
| Pre-claim absence check | `ResumeOrchestrationService.resume` step 1 (Q1-A): `current_checkpoint_id == null` ⇒ typed `NO_VALID_CHECKPOINT`, env stays RELEASED, restore spy 0 | K2 |
| Claim RESUMING + generation advance | `SqliteStore.claimEnvironmentResume` — one transaction: tombstone/tenant checks, idempotency by request key (observe same op / conflict different input), stale-fence check, live-execution check, ENV001 RESUME admission re-run against the CURRENT durable row, durable checkpoints row required for the pinned ref, INSERT op (`kind='RESUME'`, `pinned_checkpoint_id = current_checkpoint_id`, completion fence = post-claim `generation/state_version`), CAS `state='RELEASED' ∧ active_operation_id IS NULL ∧ current_checkpoint_id = pinned` → `state='RESUMING'`, `generation = generation + 1`, `state_version + 1`, active op set. Race loss ⇒ zero mutation | K4, K2 |
| Fresh owner + allocation | `resume` mints `stableId("env-owner", {envId, generation: N+1})` + deterministic acquire effect key `stableId("env-effect", {envId, generation: N+1, opId, kind: "RESUME"})`, calls `allocations.acquireEnvironment` (ENV002 create-owner call shape), then the frozen generic `recordEnvironmentAllocation` under the RESUME op fence (allocation-mode authority — `current_owner_id` is NULL during RESUMING) | K4 |
| Prepare (same op token) | `registry.queueResumePrepare` mints ONE `prepare` command (ENV003 semantics unchanged: `requiredCapability`, `revisionProjection` → `repository@manifest_digest`, gate intent, node coordinate from the durable allocation); `dispatchResumePrepare` routes to the new worker's registered handler; the node handler reuses the runner's unchanged `prepare()` (owner root mode 0700, exact-revision materialize, enforcer true-idle proof). The orchestration verifies the result fence + `actual_digest == revision.manifest_digest` and builds the generation-(N+1) `RuntimeOwner` | K1, K4 |
| Restore (same op token) | `registry.queueCheckpointRestoreInstall` validates the pinned currency (`descriptor.checkpoint_id == current_checkpoint_id == op.pinned_checkpoint_id`, non-null `current_ref`) and mints ONE `checkpoint_restore_install` command carrying the PINNED descriptor + typed restore request + the new owner identity; `dispatchCheckpointRestoreInstall` routes to the worker handler which invokes ONLY `createCheckpointRestorer(deps).restore(input)` (target = fresh owner root; staging parent = workspace base; the prepared empty root is removed first so the atomic install target does not exist — CHK003 caller constraint); typed `CheckpointRestoreOutcome` returns verbatim | K2, K1 |
| READY commit | `SqliteStore.commitEnvironmentResumeReady` — one transaction: full fence (generation N+1, token, active op; allocation-mode owner authority), op active RESUME, `state='RESUMING'`, positive-only facts re-check + frozen `resumeTerminalState` must yield READY, pinned-still-current CAS (`current_checkpoint_id = op.pinned_checkpoint_id` in the UPDATE WHERE + the durable checkpoints row), RT003 READY revision with `manifest_digest == facts.actualDigest == owner.actual_digest`, live generation-(N+1) allocation matching the owner ref, one-live-owner guard, INSERT new owner row (ended_at NULL), env → `READY` + `current_owner_id = new owner` (current_checkpoint_id unchanged), op → `COMPLETED`/`requires_verification=0`. Any partial precondition ⇒ zero mutation | K1 |
| Failure at any step | `SqliteStore.failEnvironmentResume` — one transaction: requires `state='RESUMING'` + active non-terminal RESUME op + fence; op → `FAILED` with the typed result; env → `RELEASED` (CAS includes the same WHERE); `current_checkpoint_id` never in any SET clause. The orchestration then releases ONLY the new-generation allocation through `allocations.releaseEnvironment` with the deterministic release effect key `res002-rel-`+sha256({env_id, op_id, allocation_id}) (fact appended in the same failure transaction BEFORE the call); AMBIGUOUS surfaces, RELEASED/ALREADY_RELEASED converge. Old generation untouched | K3, K4 |
| Acquire pending | op stays live RESUMING (unresolved, reconstructable, never READY); no prepare dispatch | FAILURE_MATRIX |
| Restart | `reconstruct(op)` reads the durable facts (op row, `effect_ids`, allocation row via `findLiveAllocation(env, N+1)`, checkpoints row); same-key re-drive of a live op resolves per the failure rules through `failEnvironmentResume` (+ new-generation release through the recorded/durable identity); terminal ops only observe; no node command replay, no READY claim from reconstruction | F2, K3 |

## 4. Interface inventory (new, additive)

- `packages/control-plane/src/resume-orchestration.ts` (new):
  `ResumePrepareOrderSchema/Type`, `CheckpointRestoreInstallOrderSchema/Type`,
  `CheckpointRestoreInstallCommandSchema/Type` (CP side of the node-local mirror),
  `RESUME_RELEASE_FACT_PREFIX`, `environmentResumeReleaseEffectKey`, `parseResumeReleaseEffectFact`,
  `EnvironmentResumeComputePort` (exactly `acquireEnvironment`/`releaseEnvironment`),
  `ResumeOrchestrationDeps` (strict keys `store|registry|environments|allocator|now|limits`),
  `ResumeRequest`, `ResumeOutcome`, `ResumeReconstruction`, `ResumeOrchestrationService{resume, reconstruct}`.
- `packages/control-plane/src/store/sqlite.ts` (additive types + interface members + class tail):
  `EnvironmentResumeClaimInput/Result`, `EnvironmentResumeReadyCommitInput`,
  `EnvironmentResumeFailInput`, `claimEnvironmentResume`, `commitEnvironmentResumeReady`,
  `failEnvironmentResume`.
- `packages/control-plane/src/environment-agent-registry.ts` (additive; zero deleted lines):
  `registerResumePrepareHandler`, `queueResumePrepare`, `dispatchResumePrepare`,
  `registerCheckpointRestoreInstallHandler`, `queueCheckpointRestoreInstall`,
  `dispatchCheckpointRestoreInstall` (handlers keyed by agent incarnation).
- `packages/node-agent/src/checkpoint-restore-command.ts` (new):
  `CheckpointRestoreInstallCommandSchema` (node-local mirror), `CheckpointRestoreInstallRefusal`,
  `isCheckpointRestoreOutcome`-shaped outcome passthrough types.
- `packages/node-agent/src/environment-runner.ts` (additive; zero deleted lines):
  `registerCheckpointRestoreInstallHandler({restorer})` (strict single key; `CheckpointRestorer` port
  only), `handleCheckpointRestoreInstall(raw)` → verbatim `CheckpointRestoreOutcome` or
  `{status: "RESTORE_INSTALL_REFUSED", reason}`.

## 5. Oracle list (named in tests)

`RES002-P1`, `RES002-P2` (gated structural replacement tuple), `RES002-N1`..`RES002-N5`, `RES002-F1`,
`RES002-F2` (real on-disk SQLite, child-process kill + reopen at post-claim / post-acquire-pre-prepare /
post-restore-pre-commit), `RES002-F3`, `RES002-DC-K1-pinned-moved`, `RES002-DC-K1-foreign-checkpoint`,
`RES002-DC-K1-digest-mismatch`, `RES002-DC-K1-unverified-facts`, `RES002-DC-K2-absent-vs-invalid`,
`RES002-DC-K2-null-ref-never-restored`, `RES002-DC-K3-cleanup-scope`, `RES002-DC-K3-current-immutable`,
`RES002-DC-K4-stale-generation-envelope`, `RES002-DC-K4-old-alloc-release`,
`RES002-DC-MN-historical-restore`, `RES002-DC-MN-no-ready-without-restore`,
`RES002-DC-MN-restore-through-non-chain`, `RES002-DC-MN-phase-schema-widening`,
`RES002-DC-MN-delete-while-resuming`.
