# runx / ECF v0.3 — Live Execution Controller

**State: FROZEN DAG + CONTRACTS; E002/D001 MERGED; D003 UNLOCKED; PARALLEL REPAIR AND REVIEW.**  
Target: `version/v0.3.0`  
Last observed integration production checkpoint before routing-only update: `81769820809df99f6915a22d53a20a6f217e1340`.  
Frozen DAG checkpoint: `e9af5cef2677c3e9fff93610e790c2c91e9911c1`.  
Registry: `docs/implementation/v0.3/TASK_PACKS.json`.

This file is **current dispatch/currentness routing only**. Frozen Product/L2/DAG/Task Packs/L3/contracts, exact PR SHA, independent reviews, real verification and future Version Closure retain separate subject authority. A later live exact HEAD or review result supersedes historical routing text. Never infer PASS from an Issue being closed or a PR being mergeable.

## 1. Frozen contracts and completed merges

Freeze record: `docs/implementation/v0.3/CONTRACT-FREEZE-2026-09-30.md` @ `e66f30ce7c3bf3e07381ba97cdc517f2d7707507`.
- E001/#40 CLOSED FROZEN; exact normative blob `566f2f9bb26ce6de7e1a7ac7c8abd6f0385dddd8`; independent #54 PASS. Same Agent-incarnation post-terminal duplicate is pure admission no-op, **not** cross-restart/exactly-once.
- N001/#41 CLOSED FROZEN; exact blob `54491ead5bfddf09505b2ac48d41e4fba42c6ef4`; independent #55 PASS P2=1. Requested `max_external_cost` without currently provable hard-cost enforcement **must be refused before Runtime READY**; old L3/Task Pack posthoc fallback is superseded. Contract freeze alone does not certify deployment.

**Merged Tasks (separate Task PASS, not Release PASS):**
- D002/#35 PR #50, candidate `9a00f3f45796a5d8c9fa98c72e9c909ad73dbdb1`, #61 PASS, merge `2fad5a229b4a00a2b15721845659ad8ca9fc21b1`.
- V001/#39 PR #47, candidate `4a0933247112771ee3ce156981633ef1f1c29793`, recommended review #58 explicitly waived, merge `79273c473426e56251fb6b8b18caa930fef443f6`. Local fixture cannot prove real E3.
- W001/#37 PR #48, candidate `48e13cace742029d3a3fccf52d3ee19cef823d36`, real Woodpecker 3.18.1 AC9 7/7, recommended review #59 explicitly waived, merge `40258c1eef88e0426df7d34458bf10605c33bee7`.
- **E002/#42 PR #64**, candidate `8ee4c91bc7d99993ac629efc7da785f41a2a25a9`, new #68 Fresh Independent PASS P0=0/P1=0/P2=1 `MERGE_AUTHORIZATION=YES`, expected-head merge **`0f084b51c113fece8c3419a578d93793ad9ae958`**. Same-incarnation synchronous admission fixes R002; durable restart/at-most-once external effects remain NOT_PROVEN. #68 P2 field-specific tamper negatives are follow-up, not merge blocker.
- **D001/#34 PR #62**, repaired candidate `0969e772903eb3a42a076d8102d00415be00dfcd`, new #70 Fresh Independent PASS P0=0/P1=0/P2=0/P3=2 `MERGE_AUTHORIZATION=YES`, expected-head merge **`81769820809df99f6915a22d53a20a6f217e1340`**. Durable BreakGlass CP SQLite, Aliyun/Tencent composite SDK and positive ownership proofs accepted. Real-provider lifecycle remains for later VAL001. #70 P3 residual triple-race orphan window and resume source_cidr drift must be separately tracked; do NOT silently absorb them into D003.

## 2. D003/#36 — NOW READY FOR BUILDER; NEW post-D001 authority

```
status=READY_FOR_BOUNDED_LOCAL_BUILDER
branch=task/v0.3-D003-post-D001-81769820
exact_base=81769820809df99f6915a22d53a20a6f217e1340
base_tree=23d28d0dcd730d8dc9630e472a34d50bc3fe6a7e
jit_head=837fa39059f6f8874a2498fc3e1b731b25d5bb71
pack=docs/implementation/v0.3/execution-packs/D003/81769820/
local_prompt=docs/implementation/v0.3/execution-packs/D003/81769820/LOCAL_AGENT_PROMPT.md
```

The old `task/v0.3-D003-sqlite-single-active` / `execution-packs/D003/2fad5a22/` is historical only. New seven-file pack binds actual post-D001 SqliteStore constructor and #67 disposable Windows Node 26 SQLite probe; true Linux/build-host measurements still required. Implement file-backed `PRAGMA main.locking_mode=EXCLUSIVE` plus REAL forced EXCLUSIVE transaction and reversible write-capability guard **before readiness** on the same lifetime handle. Ordinary PRAGMA or first read is not proof; empty forcing transaction can falsely accept a read-only file. Classified bounded contention, clean/crash recovery, separate-process tests, offline restore, D001 BreakGlass/D002 NodeImage regression required. `:memory:` unaffected. Critically D001's old two-file-handle same-file CLI test becomes incompatible by design: update only that test to reject the second active Store while retaining same-owned-Store CAS and ownership regression. Avoid `docs/OPERATIONS.md` due S001; use new D003-specific ops guide. No PID lockfiles, NFS/HA claims or #70 P3 changes. Builder must open a focused PR, bind raw exact-head tests and hand off to NEW required reviewer. Do not merge/self-review.

## 3. Independent parallel lanes

**S001/#33 SAME PR #51**: #69 Fresh Independent R1 against `4dcb21d91c046bd9f25155400bbe862dc38feaf5` = CHANGES_REQUESTED P0=0/P1=0/P2=3. Earlier #57 P1 live-doc contradiction is CLOSED. Handoff #33 comment `5909487937`, PR #51 comment `5909490636`: (a) child `close`/drain complete CLI stdio before leak negative, (b) genuine concurrent competing `ensureBootstrapAdmin()` across separate processes/connections rather than sequential JS Promise callbacks, (c) sanitized raw exact-head focused/full/typecheck/stability logs. Same PR bounded tests/evidence repair; preserve approved production auth/docs. After new repair+revalidation create NEW independent R2; #69 is completed FAIL review, not authority to merge. Coordinate S001 `docs/OPERATIONS.md` ownership with D003.

**I001/#38 SAME PR #49**: previous #60 CHANGES_REQUESTED P1=4/P2=2 on `8fadef...`; repaired current PR candidate `6ed3e69f9583b0caa18b352af725e43a36234f62` (refresh live HEAD before reviewing), Builder claims clean image-production build at `3419fce6e0b03d07c0f652107474c289a79b0b41`, then validation driver/evidence-only HEAD delta. Reported qcow2 SHA256 `1c4dc32a50d9677d8eccc469c115863fff71eb8090499865ff5420a5f7708326`, full typecheck/test PASS, formally bound NodeImage/real Aliyun guest. **NEW REQUIRED Fresh Independent review #74** must independently audit exact image/evidence delta, official trust, five tool checksums, user-data failure, NodeImage→provider→guest provenance and scope; do not merge until PASS/currentness. I001 image proof at this candidate does NOT automatically attest final E002/N002 integrated runtime image.

**CHORE53/#53 PR #71** `d4d67cbcf73c55bce411ec72c6f7dfa6965e7dd3`: focused CP `WOODPECKER_AGENT_TOKEN` duplication cleanup, Builder-reported CP 130 PASS/typecheck/full suite on old pre-E002 base. NEW independent review **#73** pending. Two stale docs paths `docs/VERIFICATION.md` + `docs/OPERATIONS.md` require explicit review disposition, with S001 docs ownership preserved. No self-merge.

**CHORE52/#52 PR #72** `ef6ae31be5442c8958a46be11a4182d2a47979e2`: per-package Vitest cwd repair, 11/11 reported package-cwd PASS, no package dependency edits; NEW independent review **#75** pending. Check effective test discovery and later accepted upstream; no self-merge.

**N002/#43**: `READY_FOR_F3_REAL_MECHANISM_PROBE_ONLY`, preliminary branch `task/v0.3-N002-network-hardgate@5675fb986f0ddb80d93298acf682dba710ae82cc`, post-freeze pack `docs/implementation/v0.3/execution-packs/N002/e66f30ce/`. No real F3 results had been posted at last review. Existing config/Squid/nftables generator is NOT packet enforcement proof. Probe only `packages/network/**` + `verify/v0.3-n002/**` on a production-faithful worker; demonstrate packet path, metadata/DNS/direct-IP/currentness/byte/cost hard gate, absent/stale fail closed. E002 is now merged, but future node-agent/image/CP shared edits require a NEW Controller-authorized post-proof F1 JIT (I001/D003 overlaps recheck). No N002 production implementation authorization yet.

## 4. Support reports / deferred chains

#65 read-only integration inventory completed on old integration SHA and is stale when upstream moves; re-inventory after all upstream acceptance. #66 local validation preflight reports some toolchain ready but Woodpecker 3.18.1 local stack, trustworthy Alpine source on that host, Tencent credential capability and real provider scopes blocked/unknown; this is **NOT** a VAL001 run and some reported blockers predate D001/I001 repair. #67 separate-process Windows SQLite probe completed and incorporated into D003 JIT, NON-BINDING until true source/build-host tests.

INT001/#44 **BLOCKED** until S001,D001,D002,D003,W001,I001,V001,E002,N002 accepted and merged. Strong planner must regenerate exact live integration L3/JIT only after all prerequisites. VAL001/#45 remains BLOCKED on INT001 dependency-complete exact candidate; only then real Aliyun/Tencent provider, repeated R001-class E3, integrated runtime image, Woodpecker, migrations, recovery and security evidence. C001/#46 only after VAL001 and all required reviews; Task PASS is not Release PASS.

## 5. Safe dispatch and merge rules

Immediately parallelize D003 bounded local Builder, S001 same-PR P2 proof repair, I001 #74 required fresh review, #73/#75 separate tool chores reviews, N002 real F3-only probe and independent support as host availability permits. Reviewers must be genuinely new, read-only and bound to exact SHA; Controller never self-reviews. For each approved PR re-fetch live target and PR HEAD, check actual effective changed paths and use `expected_head_sha` merge. If a concurrently merged PR changes a task's production/test authority, require explicit revalidation/re-JIT; routing-only docs movement alone is not a forced rebase. Prevent D003/other writers touching the same Store file concurrently. No false BLOCKED→PASS or premature INT/VAL/Closure.