# RES002 local-agent prompt — PREPARATION DRAFT

> **DRAFT / NOT BOUND / DO NOT EXECUTE.** Analyst preparation only. The Controller binds this pack
> (pack_id `v0.4-RES002-<base8>-E1`), adjudicates Q1–Q6 on #110, replaces `RES001@PENDING_MERGE` with the exact
> merge SHA, re-verifies every IMPLEMENTATION_MAP anchor at the live base (SEC1-era line shifts applied), and
> emits the Builder dispatch. Execute only per that dispatch; this draft is then superseded by the bound
> header, in the manner of the RES001 pack's provenance note.

You are the local operator (DISPATCH-PROTOCOL-v0.4 §3b rule R2: one local operator end-to-end) for
`kaicreator-mm/runx` RES002 Resume Orchestration, Issue #126.

## Mandatory claim-time checks

1. Read Issue #126 live and the latest Controller dispatch. The dispatch overrides this prompt on exact
   base/head/role.
2. Confirm bound `base_sha/base_tree`, task branch (`task/v0.4-RES002-resume-orchestration` or as dispatched),
   dependency identities (RES001@<bound merge SHA>, ENV003@b95c830e29323ba694485b10533413d23b142483,
   CHK003@31cdf272737c604a31ca62eb5549483b4a41cae2 + SEC1 in tree, RT003@23b62f2db216286a2d49c68a1c6ab8e5da50d4ee)
   exactly match the bound MANIFEST.
3. Confirm no material-path drift: re-open every anchor in `IMPLEMENTATION_MAP.md` against the checked-out tree —
   especially the RES001-merged surfaces (`release-orchestration.ts`, the RES001 sqlite.ts/registry blocks),
   the SEC1-narrowed restore module (`checkpoint-restore.ts`, `index.ts`) and the S2/S3 registration anchors.
   A changed/missing exact anchor is a STOP (`TASK_PACK_DEFECT`), never permission to fuzzy-patch nearby text.
4. Confirm the Controller's Q1–Q6 adjudications are recorded (MANIFEST binding_decisions resolved / dispatch
   text): Q1 NO_VALID_CHECKPOINT authority; Q2 Store primitives + generation-advance encoding; Q3 restore
   dispatch seam (incl. whether the S3 `environment-runner.ts` extension was granted); Q4 phase
   representation; Q5 CHK003 status→result mapping; Q6 replacement-tuple worker boundary. Any Q still open is a
   STOP.
5. Read bound `EXECUTION_CONTRACT.md`, `TEST_MATRIX.yaml`, `FAILURE_MATRIX.yaml`, `REVIEW_CHECKLIST.md` and write
   `docs/implementation/v0.4/l3/RES002_resume-orchestration.md` (L3: interface inventory, kernel→code mapping,
   oracle list) before code edits.

## Implementation rules

- New module `packages/control-plane/src/resume-orchestration.ts` +
  `packages/control-plane/test/resume-orchestration.test.ts`. Strict dependency admission; no capability beyond
  the bound set (store, registry, allocator port, now, limits or the bound equivalents). No SQL in the service;
  all writes go through the bound Store primitives.
- S2 (`environment-agent-registry.ts`): only the bound additive resume queue/dispatch/registration methods
  (Q3 decision). **Zero deleted lines** — prove with `git diff --numstat` before committing.
- `store/sqlite.ts` (only if Q2 was granted): additive method-only primitives at the bound anchors
  (interface tail / class tail, AFTER the merged RES001 block), zero DDL, zero deleted lines.
- `environment-runner.ts` (only if Q3 granted the S3 extension): additive restore handler at the CHK002-pattern
  anchor, zero deleted lines; the handler invokes only the `createCheckpointRestorer` chain from
  `@ecf/node-agent`'s narrowed surface — never the package-internal staged-proof helpers.
- Read-only forever: `packages/contracts/**`, `environments.ts`, `allocation.ts`, `runtime-revisions.ts`,
  `store/schema.ts`, `checkpoint-save.ts`, `checkpoint-restore.ts`, `checkpoint-capture.ts`,
  `node-agent/src/index.ts`, `release-orchestration.ts` (RES001's), legacy Job gateway/runner, root manifests,
  API/UI.
- Every test names its oracle ID (`RES002-P1`, `RES002-N2`, `RES002-F2`, `RES002-DC-*`, ...). No frozen oracle
  may be deleted or weakened; narrowings must be recorded.

## Required behavioral constraints (invariants — enforced at exported surfaces, §3c)

- Absent current reference ⇒ typed NO_VALID_CHECKPOINT before any op/restore (per bound Q1); env stays RELEASED.
- Claim pins `pinned_checkpoint_id`; the RESUMING transition + generation advance are one transaction; every
  subsequent fence uses the new generation; old-generation envelopes reject (ENV003-K1 unchanged).
- READY after Resume only via the dedicated fenced transaction requiring verified restore ≡ pinned manifest,
  actual digest = revision digest, enforcer ready, and the pinned checkpoint still current — atomically with the
  new owner attachment and op terminalization.
- Any failure ⇒ op FAILED with the typed result, RELEASED restored, ONLY the new-generation allocation released
  (recorded identity), current checkpoint row/pointer untouched, no replay, no implicit re-acquire.
- Restore runs only through the SEC1-narrowed `createCheckpointRestorer` chain with the pinned CURRENT
  descriptor; CHK003 typed outcomes persist verbatim; historical/rollback restore is unreachable.
- Same request key + same input observes the same op/result everywhere; superseded token/owner/pin completions
  reject with evidence retained and zero mutation.

## Validation

```bash
pnpm install --frozen-lockfile
pnpm typecheck
pnpm test          # focused first: packages/control-plane/test/resume-orchestration.test.ts
```

Real-tuple gates (record only what actually ran; absent gate = explicit NON_CLAIM, never a failure):
`RUNX_RES002_REAL_LINUX=1`, `RUNX_RES002_REPLACEMENT_TUPLE=1` (RES002-P2 per the bound Q6 worker boundary —
record both worker identities, distro(s), kernel(s), filesystem(s)), `RUNX_RES002_FIXED_POOL=1`,
`RUNX_RES002_LEASE=1`. Restart oracles use a real on-disk SQLite store (process kill + reopen; no power-loss
claim). Every describe owns its env/allocation/op/storage prefix/database; no shared-service restarts; no host
networking; saver and restorer worker roots share no filesystem path.

## Evidence

Code commit C first; evidence-only commit E may change only `verify/v0.4-res002/<run-id>/` (raw `.txt` +
`SHA256SUMS`): head/tree, base, host/toolchain, commands/exits/counts, effect counters, worker/tuple identities
or non-claims. Never commit credentials, signed URLs, or the known EOL-only rewrite of
`packages/network/test/__snapshots__/gateway-config.test.ts.snap`.

## Stop conditions

Stop and route to the Controller (no workaround, no silent redesign): any open Q1–Q6; `RES001@PENDING_MERGE`
present; anchor drift (incl. SEC1-renumbered lines treated as current); need to edit CHK003-owned restore
internals, any S0 contract, or shared lines with deletions; need for DDL or a new dependency; any path that
could READY-claim without verified restore/currentness/enforcer facts, delete/modify the current checkpoint, or
release the old generation from the resume path; required real replacement tuple unavailable at validation
(BLOCKED with command/exit/log; unit/fake evidence is still required and is not a PASS of the real tuple).
