# RES002 review checklist — PREP draft

> **DRAFT / NOT BOUND.** Mechanically check this list only after Controller binding (Q1–Q6 adjudicated,
> `RES001@PENDING_MERGE` replaced with the exact merge SHA, anchors re-verified at the live integration base —
> including the SEC1-renumbered `checkpoint-restore.ts`). Any unchecked authority/currentness item means
> `REVIEW_PASS` is forbidden. Items citing RES001 surfaces are checked against the **merged** RES001 tree,
> never this draft's branch snapshot.

## A. Authority / binding

- [ ] Exact Task Pack ref is `b418ca97edda627557426fefdc7db75162f69424:.../WAVE2-R1.md#res002--resume-orchestration`, blob `2a55c8fc7c62051f5d8cf5f3348d5475950f9e42`.
- [ ] `RES001@PENDING_MERGE` is gone; the exact 40-hex RES001 merge SHA is bound; ENV003@b95c830e29323ba694485b10533413d23b142483, CHK003@31cdf272737c604a31ca62eb5549483b4a41cae2 (and the bound tree includes SEC1/PR #202) and RT003@23b62f2db216286a2d49c68a1c6ab8e5da50d4ee still match the integration history.
- [ ] Exact `base_sha/base_tree` equal the live integration identity used to cut `task/v0.4-RES002-resume-orchestration` (or the Controller-dispatched name).
- [ ] Controller explicitly adjudicated Q1 (NO_VALID_CHECKPOINT admission/result authority), Q2 (Store primitive grant + generation-advance encoding), Q3 (restore dispatch seam incl. the S3 write-set extension), Q4 (phase representation), Q5 (CHK003 status→op-result mapping), Q6 (replacement-tuple worker boundary); EXECUTION_CONTRACT, IMPLEMENTATION_MAP primitive/seam text and any S0 amendment are mutually consistent.
- [ ] RES002 holds S2 after the RES001 merge; no concurrent S1/S2/S3 writer was ignored; the Q2 sqlite.ts grant (if any) is recorded as serialized-after-RES001 and the Q3 S3 grant (if any) as additive-only.
- [ ] Drift scan covers every MANIFEST material path; all local anchors were re-checked against the bind-time tree (SEC1-era line shifts applied).

## B. Write-set / edit discipline

- [ ] Diff contains only the bound allowed-write-set paths (plus the explicit Q2/Q3 grants if adjudicated).
- [ ] `packages/contracts/**` unchanged unless a Q-adjudicating Controller amendment exists on the integration branch (in which case this pack is rebound first).
- [ ] `packages/node-agent/src/checkpoint-restore.ts` and `src/index.ts` unchanged — the SEC1-narrowed surface is consumed, never edited (verify with `git diff --name-only`).
- [ ] Every existing shared file touched (`environment-agent-registry.ts`, `store/sqlite.ts` if granted, `environment-runner.ts` if granted) has **zero deleted lines** (`git diff --numstat` proof).
- [ ] No edits to `environments.ts`, `allocation.ts`, `runtime-revisions.ts`, `store/schema.ts`, `checkpoint-save.ts`, `checkpoint-capture.ts`, legacy Job gateway/runner, root manifests/lockfile, API/UI, RES001/API002/WIR001/UX001.
- [ ] No new package/dependency (S5 belongs to WIR001).

## C. Protocol / kernels K1–K2

- [ ] RESUME claim goes through `EnvironmentService.claimOperation` + store admission re-run; the `RESUMING` transition + generation advance persist in the claim transaction (Q2a encoding as bound); `pinned_checkpoint_id` equals the pre-claim `current_checkpoint_id`.
- [ ] `NO_VALID_CHECKPOINT`: a RELEASED env with no current reference gets the typed distinguishable failure per the bound Q1 option; restore-call spy is 0 in that path (`RES002-N1`, `RES002-DC-K2-absent-vs-invalid`).
- [ ] The pinned descriptor is resolved through `store.getCheckpoint` and carried op-internally; the restore command carries exactly the pinned descriptor (historical/rollback restore is structurally unreachable — `RES002-DC-MN-historical-restore`).
- [ ] Fresh owner: generation N+1 identity minted via the ENV002 create-owner pattern; `acquireEnvironment` with a deterministic effect key; `recordEnvironmentAllocation` under the RESUME op fence; acquire rejection leaves zero provider effects.
- [ ] Prepare/materialize reuses ENV003 dispatch semantics unchanged (capability negotiation `RES002-N3`; exact-revision projection; enforcer true-idle proof).
- [ ] Restore dispatch goes through the bound Q3 seam and the SEC1-narrowed `createCheckpointRestorer` chain only (`RES002-DC-MN-restore-through-non-chain`); typed CHK003 outcomes are persisted verbatim as the op failure result (Q5).
- [ ] The READY commit is one transaction requiring: fence + active RESUME op + positive restore/currentness/enforcer facts + RT003 digest match + live new-generation allocation + `current_checkpoint_id` still pinned — and sets state/current-owner/op-terminal atomically, keeping the current checkpoint unchanged (`RES002-DC-K1-*` all reject with zero mutation).
- [ ] `RES002-P1`: replacement owner on generation N+1; C2 restored and current; execution after Resume observes A+B.
- [ ] `RES002-P2`: real replacement tuple per bound Q6 (both worker identities recorded; objects exchanged only via storage; explicit same-kernel non-claim if applicable).

## D. Failure / restart K3–K4

- [ ] Every post-claim failure ⇒ op FAILED with the typed result, RELEASED restored (never stuck RESUMING), new-generation allocation released exactly once through its recorded identity, current checkpoint row/pointer intact (`RES002-F1`, `RES002-DC-K3-cleanup-scope`).
- [ ] The resume path never releases the old generation's allocation and never deletes/modifies the current checkpoint (`RES002-DC-K4-old-alloc-release`, `RES002-DC-K3-current-immutable`).
- [ ] `RES002-F2`: kill+reopen in each phase converges without a READY claim, without double acquire, without replayed restore dispatch.
- [ ] `RES002-F3` / `RES002-N4`: stale-generation and superseded-token completions are rejected by the unchanged fences (ENV003-K1 / `guardEnvironmentFence`); evidence retained; no mutation.
- [ ] Runtime loss reports unavailable/interrupted/ambiguous — never READY; no auto-replay.
- [ ] Same request key + same input re-observes the same op/result at every phase; same key + different input conflicts before any effect.

## E. §3c invariant enforcement + evidence

- [ ] Every kernel/must-not has an exported-surface enforcement (schema/constructor/primitive), not a helper-only assertion; every DC case enters through a public boundary.
- [ ] Coverage table in TEST_MATRIX.yaml maps every kernel to at least one positive, one negative and one direct-construction case; every frozen W2-R1 oracle (P1, P2, N1–N5, F1–F3) present; no frozen oracle deleted or weakened.
- [ ] Allocator effects are fakes with counters unless a gated real tuple ran; `RUNX_RES002_FIXED_POOL`/`RUNX_RES002_LEASE`/`RUNX_RES002_REAL_LINUX`+`RUNX_RES002_REPLACEMENT_TUPLE` claims recorded only when actually run; otherwise explicit non-claims (VAL001 owns real effects; INT001 owns assembled journey evidence).
- [ ] Restart oracles run on a real on-disk SQLite store; no power-loss claim from process-death evidence.
- [ ] Evidence under `verify/v0.4-res002/**` only, raw `.txt` + `SHA256SUMS`, exact candidate SHA/tree, commands/exits/counts, worker identities for P2, committed after code SHA C.
- [ ] §3d bar respected: only P0/P1 (or explicitly-marked blocking P2) block merge; round cap 2.

## F. Scope stop checks

- [ ] No restore validator/staging/install reimplementation; no CHK003-owned file edited; restore invoked only through the `createCheckpointRestorer` chain.
- [ ] No historical/rollback restore; no fork; no process/memory state restore (PRD §4.6); no autosave.
- [ ] No false READY from unverified restore / digest mismatch / enforcer-not-ready / moved pin / runtime loss.
- [ ] No S0 phase-schema widening beyond the bound Q4 decision; no DDL beyond the merged RES001/CHK002 schema.
- [ ] Any missing seam (Q1–Q6 unresolved, S2/S3 anchor drift, sqlite/env-runner grant absent, RES001 placeholder still set) routed to the Controller — never worked around.
