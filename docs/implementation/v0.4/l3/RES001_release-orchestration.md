# RES001 — Release Orchestration L3

Status: implementation design for builder dispatch `v0.4-RES001-B1`  
Authority: bound Execution Pack `v0.4-RES001-690b0ff7-E1` (`docs/implementation/v0.4/execution-packs/RES001/690b0ff7/`); frozen WAVE1-R1/WAVE2-R1 Task Pack §RES001; CONTROLLER_ADJUDICATION 5979682447 (Q1–Q4)  
Base: `690b0ff70a84c2ec7667ca4fffec9652292d3c1f` (CHK002 merge); branch start `6fe3cb5a9a75bca0d0c3a248f6e8a40f649adf85`

## 1. Boundary

RES001 adds exactly one durable capability: releasing an Environment end-to-end — an internal Save under the
RELEASE op token, then the exact ALLOC001 ownership release, then the RELEASED terminal. It reuses CHK001
publication authority (one adjudicated predicate extension), the CHK002 `checkpoints` table, capture command
schema and op-kind-agnostic node handler, ENV002 admission/fence discipline and ALLOC001
`releaseEnvironment` unchanged. No restore/GC (CHK003), no allocator internals (ALLOC001), no API/UI/RES002
composition, no second public Save, no recapture-as-retry, no destructive Release-without-Save.

## 2. Adjudications as implemented

- **Q1-A** — `decideCheckpointPublication` (packages/contracts/src/checkpoint.ts) gains one optional,
  strictly-typed input `release_internal_save?: { release_op_id: Id }`. When absent, every existing check is
  byte-identical (SAVING+SAVE authority). When present, the publication admits the release-internal scope:
  `state === "RELEASING"` (denial `environment_not_releasing` otherwise), `operation.kind === "RELEASE"`
  (denial `operation_not_release`), and `release_internal_save.release_op_id === attempt.expected_op_id`
  (denial `operation_not_current` — the internal Save runs under the SAME RELEASE token). Every other check
  (tenant/env membership, generation, state_version, owner current/live, active op, phase ADMITTED|RUNNING,
  operation fence, true idle, revision monotonicity, descriptor/backing binding) is shared and unchanged.
  Denial union extended by exactly `environment_not_releasing`, `operation_not_release`. Direct negatives:
  READY+RELEASE-fact denied; RELEASING+SAVE (no fact) denied with `environment_not_saving`; SAVING+RELEASE-fact
  denied with `environment_not_releasing`; RELEASING+RELEASE without the fact denied with
  `environment_not_saving`.
- **Q2-A** — additive method-only Store primitives in `packages/control-plane/src/store/sqlite.ts` (zero DDL,
  zero deleted lines; constants in `store/schema.ts` were NOT needed):
  `claimEnvironmentRelease` (Q2a), `publishEnvironmentReleaseCheckpoint` (C2 publication),
  `recordEnvironmentReleaseEffect` (Q2b effect identity + RELEASING_COMPUTE phase advance),
  `commitEnvironmentRelease` (Q2c one-transaction RELEASED commit),
  `restoreEnvironmentReleaseReady` (Q2d Save-phase failure restore).
- **Q3-A** — additive release-scoped registry methods in `environment-agent-registry.ts`:
  `registerReleaseCheckpointCaptureHandler`, `queueReleaseCheckpointCapture` (admits
  `state === "RELEASING"` + active `RELEASE` op + current fence + live durable allocation match; same
  immutable-input single-command dedupe), `dispatchReleaseCheckpointCapture`. CHK002 lines untouched; the
  CHK002 command schema and node handler are reused unchanged.
- **Q4-A** — no S0 phase-schema widening. Internal phases ride durable op-internal facts in the RELEASE op's
  `effect_ids_json` (array of strings, written only by the Q2 fenced primitives); `environments.state` carries
  `RELEASING` until the terminal. Fact encoding (module-private, `release-orchestration.ts`):
  - `res001-release-effect:v1:<allocation_id>:<effect_key>` — persisted BEFORE the allocator call (K4/K2);
  - `res001-c2:v1:<checkpoint_id>:<checkpoint_revision>` — persisted in the same transaction that inserts the
    immutable `checkpoints` row and moves `current_checkpoint_id` (C2 durable fact).
  Reconstruction parses these facts defensively; unknown entries are ignored.

## 3. Protocol (K1–K5 → code)

| Phase | Code location | Kernel |
|---|---|---|
| Claim RELEASING | `SqliteStore.claimEnvironmentRelease` — mirrors `claimCheckpointSave`: ENV001 re-run, live owner row required, revision reservation, op `kind='RELEASE'` with completion fence = post-claim `state_version`, CAS `READY → RELEASING` + active op + `next_checkpoint_revision+1` in one transaction; idempotent observe by request key | K5, K1 |
| Internal Save (same token) | `ReleaseOrchestrationService.release` resolves the live `AllocationRef` from `store.findLiveAllocation`, builds `CheckpointSaveCaptureOrder` (op-scoped `checkpointSaveStoragePrefix`), mints ONE `checkpoint_save_capture` command via `queueReleaseCheckpointCapture` under the RELEASE `op_id`/`operation_token`, dispatches via `dispatchReleaseCheckpointCapture` to the unchanged CHK002 node handler | K2, K5 |
| Publication C2 | `SqliteStore.publishEnvironmentReleaseCheckpoint` — one transaction: op/allocation/owner/revision fences, `decideCheckpointPublication` recomputed with the Q1 release fact, `isCheckpointPublicationAuthorizationIntact`, INSERT `checkpoints`, move `current_checkpoint_id` (env stays `RELEASING`, `state_version+1`), append the C2 fact. CAS loss ⇒ zero mutation, op stays live, bytes stay non-authoritative orphans | K1, K4 |
| RELEASING_COMPUTE | `recordEnvironmentReleaseEffect` (append `res001-release-effect` fact, CAS `ADMITTED|RUNNING → RUNNING`) then the single `allocator.releaseEnvironment({consumer:{environment, env_id, owner_id, generation}, allocationId, epoch?, effectKey})` call with the exact durable allocation row identities and the deterministic effect key `rel-`+sha256({env_id, op_id, allocation_id}). `releaseEffectsInvocable` gates the compute phase | K2, K4 |
| RELEASED terminal | `SqliteStore.commitEnvironmentRelease` — one transaction: full fence, active RELEASE op, `checkpoints` row for the reserved revision (revision == reservation, > prior current from the op's pinned checkpoint), allocation row `state='released'` with `release_effect_key` == the recorded key, then env `RELEASED` + `current_owner_id=NULL` + live owner `ended_at` + `active_operation_id=NULL` + op `COMPLETED`/`requires_verification=0` (K1). `ALREADY_RELEASED` is proven from the same released row | K1 |
| Save-phase failure | `restoreEnvironmentReleaseReady` — one transaction: requires `RELEASING` + active RELEASE op + NO C2 fact + no `checkpoints` row for the op; sets op `FAILED` + env `READY` (owner, allocation, current pointer untouched, `state_version+1`) (K3) | K3 |
| Post-C2 ambiguity | no state write: env stays `RELEASING` with C2 current, op stays live (`requires_verification=1`); retry re-drives compute with the recorded effect key only (K4) | K4, K5 |
| Restart | `reconstruct` + same-key `release` re-drive: live op without C2 fact resolves per CHK002 failure rules (Q2d FAILED+READY, no second capture); live op with C2 fact re-drives compute with the recorded effect; terminal ops only observe | F4 |
| Runtime loss | non-CAPTURED capture dispositions (`STALE_FENCE`/`NOT_QUIESCENT`/`IO_FAILURE`/`UNSUPPORTED_ENTRY`/`QUOTA_EXCEEDED`) and dispatch unavailability resolve through the Save-phase failure path (K3) — never a normal RELEASED; F5 asserts the registry/loss truth surface | F5 |

## 4. Interface inventory (new, exported)

- `packages/control-plane/src/release-orchestration.ts`
  - `RELEASE_EFFECT_FACT_PREFIX`, `RELEASE_C2_FACT_PREFIX`, `parseReleaseEffectFact`, `parseReleaseC2Fact`,
    `releaseEffectKey(env_id, op_id, allocation_id)` — fact encodings (Q4-A).
  - `EnvironmentReleaseComputePort` — exactly `AllocationManager.releaseEnvironment` shape.
  - `ReleaseOrchestrationDeps { store, registry, environments, allocator, now?, limits? }` — strict key
    admission (extra capability keys rejected), mirroring `CheckpointSaveService`.
  - `ReleaseRequest`, `ReleaseOutcome` (`released | save_failed | ambiguous | not_owner | observe_existing`).
  - `ReleaseOrchestrationService.release(request)` — protocol steps 1–5; `reconstruct(op)` — verification-only
    restart projection; `observe(request)` — idempotency observation.
- `packages/control-plane/src/store/sqlite.ts` — the five Q2 primitives + Store interface entries + local types
  (`EnvironmentReleaseClaimInput`, `EnvironmentReleaseClaimResult`, `EnvironmentReleasePublishInput`,
  `EnvironmentReleasePublishResult`, `EnvironmentReleaseCommitInput`, `EnvironmentReleaseRestoreInput`).
- `packages/control-plane/src/environment-agent-registry.ts` — the three Q3-A additive methods + private
  release command map/handler slot.
- `packages/contracts/src/checkpoint.ts` — Q1-A predicate extension + two denial codes.

## 5. Oracle → test map (packages/control-plane/test/release-orchestration.test.ts)

Every oracle ID is named in the test title. P1/P2 lifecycle (first release C1; manual Save C1 → mutation →
release C2, revision monotonic, C1 row immutable); N1 admission conflicts (execution RUNNING / SAVE op active /
RESUMING / second RELEASE); N2 public SAVE during release-internal Save denied, no second capture command;
F1 save-phase failures (capture UNSUPPORTED_ENTRY, upload/put failure, publication CAS loss) ⇒ FAILED + READY +
owner retained + release_calls 0; F2 provider AMBIGUOUS ⇒ RELEASING + C2 current + EXECUTE/SAVE/RESUME/RELEASE
all rejected through `EnvironmentService.claimOperation`; F3 same-key retry converges on the recorded effectKey
(allocator spy observes identical key, no new capture, no second revision); F4 restart oracles on a REAL
on-disk SQLite store (child process kill + reopen at post-claim/SAVING, post-C2-pre-compute,
post-release-call-pre-terminal; converge without double release or recapture); F5 runtime loss truth
(unavailable/ambiguous, never RELEASED). DC/MN direct-construction cases per TEST_MATRIX: DC-K1-no-checkpoint-row,
DC-K1-foreign-checkpoint, DC-K1-unclosed-allocation, DC-K2-premature-release, DC-K2-ordering-spy,
DC-K3-restore-ready (foreign fence), DC-K4-foreign-effect-key, DC-K4-second-capture, DC-K5-releasing-admission,
MN-recapture-as-retry, MN-separate-public-save, MN-false-released, MN-phase-schema-widening.

Real-tuple discipline: provider effects are fakes with explicit counters; `RUNX_RES001_FIXED_POOL` /
`RUNX_RES001_LEASE` / `RUNX_RES001_REAL_LINUX` not run on this Windows host ⇒ recorded as explicit NON_CLAIMs
(`LEASE_RELEASE_REAL_EFFECT=NOT_CLAIMED`, `FIXED_POOL_RELEASE_REAL_EFFECT=NOT_CLAIMED`). Restart oracles claim
real file-backed SQLite kill+reopen only; no power-loss claim.
