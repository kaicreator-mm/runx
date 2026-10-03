# ENV003 Review Checklist — P2

> **BOUND — authoritative state.** Bound by claude-code:runx-v04-controller to `version/v0.4.0@4a8ae6f0c9bbc4617b9d9baee72a8e4b09945ab2`; `PACK_CURRENT` for its builder dispatch. Any wording below describing this pack as a DRAFT, unbound, advisory, non-executable or `PACK_INVALID` describes the pre-binding preparation state and is superseded. Placeholder checks refer only to literal `<BIND_AT_…>` tokens; none remain.

## Authority/currentness

- [ ] Task Pack authority is exactly `b418ca97edda627557426fefdc7db75162f69424:docs/implementation/v0.4/task-packs/WAVE1-R1.md`.
- [ ] Analysis is bound to `version/v0.4.0@4a8ae6f0c9bbc4617b9d9baee72a8e4b09945ab2`, tree `faaa95f1d68b69b3b9c6d0a27d6b61a3b997b6c6`.
- [ ] NET001 dependency remains completed at `2ac9aa9ad593df35fea8a735ccd5fc8acf1547c9`.
- [ ] ENV002 merged service/store symbols still match the P2 binding before promotion.
- [ ] Controller has explicitly bound/promoted the executable base before Builder work starts.

## Q1–Q7

- [ ] Q1 uses existing `EnvironmentService` / Store transaction authority; no duplicate Environment state machine.
- [ ] Q1 explicitly handles the ENV002 P3-OBS-1 transitional outcome race as reject + bounded evidence + no replay.
- [ ] Q2 keeps ENV003 caller internal and does not wire API002/WIR001.
- [ ] Q3 uses a dedicated Environment poll/result channel and leaves legacy Job heartbeat assignment unchanged.
- [ ] Q4 uses exact `AllocationRef`; fixed_pool has no invented epoch.
- [ ] Q5 resolves/verifies immutable RT003 source identity and validates CHK001 workspace materialization; no raw guessed path.
- [ ] Q6 composes Environment OCI additively without refactoring JobRunner behavior.
- [ ] Q7 changes only the contracts index; CP/node package indexes remain untouched unless Controller explicitly re-plans.

## Fence/invariants

- [ ] Command/result carries env, generation, owner, agent incarnation, operation/execution identity and exact allocation fence.
- [ ] Durable Store transaction is the final mutation authority after any read-side preflight.
- [ ] Stale generation/owner/incarnation/op/allocation results never mutate current state.
- [ ] Duplicate result cannot terminal-mutate twice.
- [ ] A transition winning after preflight is handled as a conflict, not as authority to retry/replay.
- [ ] Command completion never frees the persistent Environment reservation.
- [ ] Job terminal allocation cleanup is never invoked by Environment command cleanup.

## Capability/transport

- [ ] Dispatch requires current authenticated agent incarnation plus Environment operations/checkpoint/OCI tuple.
- [ ] Environment poll returns no command or one bounded command.
- [ ] Environment result endpoint requires complete typed fence.
- [ ] `agent-gateway.ts`, `api.ts`, node `client.ts`, node `agent.ts`, and Job heartbeat schemas/semantics remain unchanged.
- [ ] No generic transport rewrite is introduced.

## Workspace/OCI

- [ ] Dockerfile-backed seed verifies immutable source hash before materialization.
- [ ] CHK001 rejects absolute paths, traversal, symlink escape, special-file escape and executable hooks.
- [ ] Prebuilt-only prepare produces an empty validated workspace.
- [ ] Environment runner permits at most one bounded execution.
- [ ] Terminal result waits for owned children, containers and execution gate to reach true idle.
- [ ] Failure to prove clean idle produces bounded failure/ambiguous evidence rather than false terminal success.

## Test evidence

- [ ] Required `ENV003-DC-*` direct-construction oracles are present and exercise exported schemas/constructors/transactions.
- [ ] Transition-race tests cover already-transitional and preflight-race cases.
- [ ] Legacy Job behavior regression test proves unchanged assignment semantics.
- [ ] Every `describe` owns/tears down its fixtures.
- [ ] Nested daemons do not use host networking.
- [ ] Tests never restart shared services.
- [ ] Real path is opt-in with `RUNX_ENV003_WSL_ROOT`, `RUNX_ENV003_DOCKER`, `RUNX_ENV003_NFT`, and `ECF_GATED_OCI_HOLDER_IMAGE`.
- [ ] ext4 evidence uses a private ext4 `TMPDIR` plus `findmnt`; `/tmp` is never assumed to be ext4 on WSL.
- [ ] Missing real-host prerequisites are reported as skipped/not-run, never fabricated PASS.

## Scope/diff

- [ ] Builder diff is limited to the execution pack write map or a Controller-approved re-plan.
- [ ] No RES001/RES002/API002/WIR001/CHK002 implementation appears.
- [ ] No allocator/NET001 policy changes appear.
- [ ] No implementation exists on this analysis-only prep branch.
