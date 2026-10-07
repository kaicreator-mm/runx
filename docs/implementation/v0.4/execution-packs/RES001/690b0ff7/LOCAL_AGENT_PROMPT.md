# RES001 local-agent prompt — / UNTIL CONTROLLER BINDS

> **BOUND — EXECUTABLE under dispatch `v0.4-RES001-B1`.** Pack `v0.4-RES001-690b0ff7-E1`,
> base `version/v0.4.0@690b0ff70a84c2ec7667ca4fffec9652292d3c1f`, Q1–Q4 adjudicated
> (CONTROLLER_ADJUDICATION #110 comment 5979682447), `CHK002@690b0ff70a84c2ec7667ca4fffec9652292d3c1f` bound.
> Execute only per that dispatch; the pre-binding draft warning below is superseded:
>
> **DRAFT / NOT BOUND / DO NOT EXECUTE.** Analyst preparation only (historical).

You are the local operator (DISPATCH-PROTOCOL-v0.4 §3b rule R2: one local operator end-to-end) for
`kaicreator-mm/runx` RES001 Release Orchestration, Issue #125.

## Mandatory claim-time checks

1. Read Issue #125 live and the latest Controller dispatch. The dispatch overrides this prompt on exact base/head/role.
2. Confirm bound `base_sha/base_tree`, task branch (`task/v0.4-RES001-release-orchestration` or as dispatched),
   dependency identities (ENV003@b95c830e29323ba694485b10533413d23b142483, RT003@23b62f2db216286a2d49c68a1c6ab8e5da50d4ee,
   CHK002@<bound merge SHA>) exactly match the bound MANIFEST.
3. Confirm no material-path drift: re-open every anchor in `IMPLEMENTATION_MAP.md` against the checked-out tree —
   especially the post-merge CHK002 surfaces (`environment-agent-registry.ts`, `environment-runner.ts`,
   `checkpoint-save.ts`, `store/sqlite.ts` CHK002 block, `checkpoint.ts` publication predicate). A changed/missing
   exact anchor is a STOP (`TASK_PACK_DEFECT`), never permission to fuzzy-patch nearby text.
4. Confirm the Controller's Q1–Q4 adjudications are recorded (MANIFEST binding_decisions resolved / dispatch text)
   and that any Q1 CHK001 predicate amendment exists as an explicit Controller-committed authority — never as your
   own edit.
5. Read bound `EXECUTION_CONTRACT.md`, `TEST_MATRIX.yaml`, `FAILURE_MATRIX.yaml`, `REVIEW_CHECKLIST.md` and write
   `docs/implementation/v0.4/l3/RES001_release-orchestration.md` (L3: interface inventory, kernel→code mapping,
   oracle list) before code edits.

## Implementation rules

- New module `packages/control-plane/src/release-orchestration.ts` + `packages/control-plane/test/release-orchestration.test.ts`.
  Strict dependency admission; no capability beyond (store, registry, allocator port, now, limits or the bound
  equivalents). No SQL in the service; all writes go through the bound Store primitives.
- S2 (`environment-agent-registry.ts`): only the bound additive release capture queue/dispatch/registration
  methods (Q3 decision). **Zero deleted lines** — prove with `git diff --numstat` before committing.
- `store/sqlite.ts` (only if Q2 was granted): additive method-only primitives at the bound anchors
  (interface tail / class tail), zero DDL, zero deleted lines, serialized after the CHK002 merge block.
- Read-only forever: `packages/contracts/**`, `environments.ts`, `allocation.ts`, `store/schema.ts`,
  `checkpoint-save.ts`, `environment-runner.ts`, legacy Job gateway/runner, root manifests, API/UI.
- Every test names its oracle ID (`RES001-P1`, `RES001-N2`, `RES001-F4`, `RES001-DC-*`, ...). No frozen oracle may
  be deleted or weakened; narrowings must be recorded.

## Required behavioral constraints (invariants — enforced at exported surfaces, §3c)

- Release call happens-after the C2 `checkpoints` row + current pointer are durable; allocator/provider spy is 0 before that.
- Save-phase failure ⇒ op FAILED, READY restored, owner retained, allocation live, release calls 0.
- After C2: same `effectKey` on every retry; foreign key ⇒ AMBIGUOUS; no new capture; no second revision.
- RELEASING unresolved ⇒ EXECUTE/SAVE/RESUME/new RELEASE/DELETE all rejected through the frozen admission matrix.
- RELEASED only via the dedicated fenced transaction requiring verified ownership closure and the C2 row; never
  from AMBIGUOUS, REJECTED_NOT_OWNER, runtime loss, or object presence.
- Same request key + same input observes the same op/result everywhere; no implicit second capture under a stale token.

## Validation

```bash
pnpm install --frozen-lockfile
pnpm typecheck
pnpm test          # focused first: packages/control-plane/test/release-orchestration.test.ts
```

Real-tuple gates (record only what actually ran; absent gate = explicit NON_CLAIM, never a failure):
`RUNX_RES001_REAL_LINUX=1`, `RUNX_RES001_FIXED_POOL=1`, `RUNX_RES001_LEASE=1`. Restart oracles use a real on-disk
SQLite store (process kill + reopen; no power-loss claim). Every describe owns its env/allocation/op/storage
prefix/database; no shared-service restarts; no host networking.

## Evidence

Code commit C first; evidence-only commit E may change only `verify/v0.4-res001/<run-id>/` (raw `.txt` +
`SHA256SUMS`): head/tree, base, host/toolchain, commands/exits/counts, effect counters, tuple identities or
non-claims. Never commit credentials, signed URLs, or the known EOL-only rewrite of
`packages/network/test/__snapshots__/gateway-config.test.ts.snap`.

## Stop conditions

Stop and route to the Controller (no workaround, no silent redesign): open Q1–Q4; `CHK002@PENDING_MERGE` present;
anchor drift; need to edit S0/CHK001 without an explicit amendment; need for DDL or a new dependency; allocator
call pressure before C2; any path that could report AMBIGUOUS or runtime loss as RELEASED.
