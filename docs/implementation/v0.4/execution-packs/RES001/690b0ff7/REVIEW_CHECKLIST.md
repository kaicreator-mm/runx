# RES001 review checklist — PREP draft

> **DRAFT / NOT BOUND.** Mechanically check this list only after Controller binding (Q1–Q4 adjudicated,
> `CHK002@` replaced with the exact merge SHA, anchors re-verified at the live integration base). Any unchecked
> authority/currentness item means `REVIEW_PASS` is forbidden. Items citing CHK002 surfaces are checked against
> the **merged** CHK002 tree, never this draft's branch snapshot.

## A. Authority / binding

- [ ] Exact Task Pack ref is `b418ca97edda627557426fefdc7db75162f69424:.../WAVE2-R1.md#res001--release-orchestration`, blob `2a55c8fc7c62051f5d8cf5f3348d5475950f9e42`.
- [ ] `CHK002@PENDING_MERGE` is gone; the exact 40-hex CHK002 merge SHA is bound; ENV003@b95c830e29323ba694485b10533413d23b142483 and RT003@23b62f2db216286a2d49c68a1c6ab8e5da50d4ee still match the integration history.
- [ ] Exact `base_sha/base_tree` equal the live integration identity used to cut `task/v0.4-RES001-release-orchestration`.
- [ ] Controller explicitly adjudicated Q1 (release-internal publication predicate), Q2 (Store primitive grant), Q3 (S2 capture seam), Q4 (phase representation); EXECUTION_CONTRACT, IMPLEMENTATION_MAP SQL/predicate text and any CHK001 amendment are mutually consistent.
- [ ] RES001 holds S2 after the CHK002 merge; no concurrent S1/S2 writer was ignored; the Q2 sqlite.ts grant (if any) is recorded as serialized-after-CHK002.
- [ ] Drift scan covers every MANIFEST material path; all local anchors were re-checked against the bind-time tree.

## B. Write-set / edit discipline

- [ ] Diff contains only the bound allowed-write-set paths (plus the explicit Q2 grant if adjudicated).
- [ ] `packages/contracts/**` unchanged unless the Q1-adjudicating Controller amendment exists on the integration branch (in which case this pack is rebound first).
- [ ] Every existing shared file (`environment-agent-registry.ts`, `store/sqlite.ts` if granted) has **zero deleted lines** (`git diff --numstat` proof).
- [ ] No edits to `environments.ts`, `allocation.ts`, `store/schema.ts`, `checkpoint-save.ts`, `environment-runner.ts`, legacy Job gateway/runner, root manifests/lockfile, API/UI, RES002/API002/WIR001.
- [ ] No new package/dependency (S5 belongs to WIR001).

## C. Protocol / kernels K1–K2

- [ ] RELEASE claim goes through `EnvironmentService.claimOperation` + store admission re-run; `RELEASING` transition persists in the claim transaction.
- [ ] The internal save dispatches `checkpoint_save_capture` under the **RELEASE** op token — exactly one capture command per op (`RES001-DC-K4-second-capture`); no `CheckpointSaveService.claim` call (no second public SAVE op).
- [ ] `RES001-P1`: first Release produces internal C1; `RELEASED` never exists without a valid current checkpoint row.
- [ ] `RES001-P2`: C2 revision > C1; C2 current at RELEASED; workspace-B state is inside C2's manifest.
- [ ] Allocator/provider spy is `0` until the `checkpoints` C2 row + `current_checkpoint_id` move are durable (`RES001-DC-K2-ordering-spy`); `releaseEffectsInvocable` gate holds (`RES001-DC-K2-premature-release`).
- [ ] The RELEASED commit is one transaction requiring: fence + active RELEASE op + checkpoints row (reserved revision, > prior current) + allocation released/ALREADY_RELEASED — and sets state/current/owner-ended/op-terminal atomically (`RES001-DC-K1-*` all reject with zero mutation).

## D. Failure / restart K3–K5

- [ ] `RES001-F1`: save-phase failure ⇒ op FAILED, READY restored, owner retained (`ended_at` NULL), allocation live, release calls 0.
- [ ] `RES001-F2`: C2 + provider ambiguity ⇒ RELEASING with C2 current; EXECUTE/SAVE/RESUME/new RELEASE all rejected.
- [ ] `RES001-F3`: retry uses the same `effectKey`; foreign key ⇒ AMBIGUOUS (allocation.ts:690–692); no new capture, no second revision.
- [ ] `RES001-F4`: kill+reopen in each phase converges without double release or recapture; SAVING-phase restart resolves per CHK002 failure rules (no implicit second capture under a stale token).
- [ ] `RES001-F5`: runtime loss reports unavailable/interrupted/ambiguous — never normal RELEASED; durable checkpoint preserved.
- [ ] Same request key + same input re-observes the same op/result at every phase; same key + different input conflicts before any effect.

## E. §3c invariant enforcement + evidence

- [ ] Every kernel/must-not has an exported-surface enforcement (schema/constructor/primitive), not a helper-only assertion; every DC case enters through a public boundary.
- [ ] Coverage table in TEST_MATRIX.yaml maps every kernel to at least one positive, one negative and one direct-construction case; no frozen oracle deleted or weakened.
- [ ] Provider effects are fakes with counters unless a gated real tuple ran; `RUNX_RES001_FIXED_POOL`/`RUNX_RES001_LEASE` claims recorded only when actually run; otherwise explicit non-claims (VAL001 owns real effects).
- [ ] Restart oracles run on a real on-disk SQLite store; no power-loss claim from process-death evidence.
- [ ] Evidence under `verify/v0.4-res001/**` only, raw `.txt` + `SHA256SUMS`, exact candidate SHA/tree, commands/exits/counts, committed after code SHA C.
- [ ] §3d bar respected: only P0/P1 (or explicitly-marked blocking P2) block merge; round cap 2.

## F. Scope stop checks

- [ ] No Save codec/capture/restore reimplementation; no allocator internals; no provider calls outside `AllocationManager.releaseEnvironment`.
- [ ] No second public Save inside Release; no recapture-as-retry; no destructive Release-without-Save; no autosave.
- [ ] No false RELEASED from AMBIGUOUS / REJECTED_NOT_OWNER / runtime loss / object presence.
- [ ] No S0 phase-schema widening beyond the bound Q4 decision; no DDL beyond CHK002's merged schema.
- [ ] Any missing seam (Q1–Q4 unresolved, S2 anchor drift, SQLITE grant absent) routed to Controller — never worked around.
