# runx / ECF v0.3 — Live Execution Controller

Status: **FROZEN DAG / SECOND IMPLEMENTATION WAVE ACTIVE / REQUIRED REVIEWS PENDING**  
Integration branch: `version/v0.3.0`  
Live integration checkpoint before this routing update: `8ca4d5fa02cadfcfceea407a7cac8e8370f2d461`  
Frozen Task DAG checkpoint: `e9af5cef2677c3e9fff93610e790c2c91e9911c1`  
Task registry: `docs/implementation/v0.3/TASK_PACKS.json`

This file is live routing/currentness authority only. It does not replace Product, L2, frozen Task DAG, Task Packs, L3, exact contract blobs, PR exact HEADs, or review Issues.

## 1. Completed / merged concerns

### D002 / #35 — DONE
- PR #50 exact repaired+validated HEAD `9a00f3f45796a5d8c9fa98c72e9c909ad73dbdb1`.
- Fresh Independent R1 #61 PASS, zero findings.
- merge SHA `2fad5a229b4a00a2b15721845659ad8ca9fc21b1`.

### V001 / #39 — DONE
- PR #47 exact validated HEAD `4a0933247112771ee3ce156981633ef1f1c29793`.
- validation/test/docs only; repo-native validation PASS.
- RECOMMENDED review #58 explicitly waived by Controller after clean currentness.
- merge SHA `79273c473426e56251fb6b8b18caa930fef443f6`.
- not E2/E3/Release PASS; R002 `it.fails` quarantine remains until E002.

### W001 / #37 — DONE
- PR #48 exact validated HEAD `48e13cace742029d3a3fccf52d3ee19cef823d36`.
- real Woodpecker 3.18.1 AC9 7/7 PASS.
- RECOMMENDED review #59 explicitly waived by Controller with durable rationale.
- merge SHA `40258c1eef88e0426df7d34458bf10605c33bee7`.
- known legacy `WOODPECKER_AGENT_TOKEN` emission remains disclosed P3/out-of-scope.

## 2. Second implementation wave — serialized shared Store write set

Post-JIT inspection corrected an earlier overly-permissive parallel-routing assumption: **D001 and D003 both modify `packages/control-plane/src/store/sqlite.ts`**. Therefore the central Store/sqlite authority must be controller-serialized.

### D001 / #34 — ACTIVE FIRST

Status: **READY_FOR_BUILDER / FIRST_SHARED_STORE_WRITER**.

```text
base=2fad5a229b4a00a2b15721845659ad8ca9fc21b1
branch=task/v0.3-D001-eip-reconciliation
jit_head=17562c30f8b0ed596a043ca5adf462f4d27ada1b
pack=docs/implementation/v0.3/execution-packs/D001/2fad5a22/
```

Bound authority:

```text
Control Plane SQLite Store = durable local BreakGlass ownership authority
CLI ssh-access = orchestration boundary
persist intent before provider allocation
Aliyun/Tencent deterministic ClientToken/name/tag identity
provider rediscovery after ambiguous response/restart
positive ownership proof before destructive cleanup
```

Builder freedom is F1. No general Lease/provider redesign, D003, N001/N002 or generic tag migration. One focused PR; Fresh Independent Review REQUIRED.

Later integration movement through V001/W001/controller docs is outside D001's bounded write set and does not alone invalidate its JIT identity, but the Builder must fetch live currentness before editing and stop if a new overlapping Store/provider/CLI change exists.

### D003 / #36 — WAITING FOR D001

Status: **READY_WAITING_WRITESET_D001**.

The existing pre-dispatch reference pack is:

```text
historical_base=2fad5a229b4a00a2b15721845659ad8ca9fc21b1
branch=task/v0.3-D003-sqlite-single-active
historical_jit_head=b20bb2b709f97dc8664e5309496358accf31d9e1
pack=docs/implementation/v0.3/execution-packs/D003/2fad5a22/
```

Do **not** start D003 production implementation from that pack. D001 adds Store/schema/sqlite authority, so after D001 is independently accepted and merged the Controller must reread the live Store/schema/sqlite seam and regenerate a fresh D003 JIT identity.

Frozen D003 semantics remain:

```text
file-backed SQLite
-> locking_mode=EXCLUSIVE
-> force real lock acquisition before readiness
-> same long-lived DatabaseSync owns admission
-> second active process fails closed
```

No PID lockfile/Postgres/distributed-lock/NFS/HA claim.

Effective ordering:

```text
D001 build -> validation -> REQUIRED Fresh Independent Review -> merge
-> fresh D003 JIT from live integration
-> D003 build -> validation -> REQUIRED Fresh Independent Review -> merge
```

## 3. Critical contract gates

### E001 / #40
- repaired contract blob `566f2f9bb26ce6de7e1a7ac7c8abd6f0385dddd8`.
- #54 REQUIRED Fresh Independent review PENDING.
- #42 E002 BLOCKED_ON_E001_FREEZE.

D002/V001/W001 integration does not change the repaired E001 blob. Do not start #42 until #54 PASS, #40 explicitly FROZEN, and post-contract JIT generated from then-live integration.

### N001 / #41
- repaired contract blob `54491ead5bfddf09505b2ac48d41e4fba42c6ef4`.
- #55 REQUIRED Fresh Independent review PENDING.
- #43 N002 BLOCKED_ON_N001_FREEZE.

D002/V001/W001 integration does not change the repaired N001 blob. Do not start #43 until #55 PASS, #41 explicitly FROZEN, and post-contract JIT generated from then-live integration.

## 4. First-wave REQUIRED candidates still awaiting review

| Task | Issue | PR / exact validated HEAD | Evidence | Review |
|---|---:|---|---|---|
| S001 | #33 | #51 `6bc4bbe881652e144f32841794bb59dc200162f3` | admin+CLI+full regression/typecheck PASS | #57 REQUIRED PENDING |
| I001 | #38 | #49 `8fadef188606a2ce9d2bc1a0112be87f126af2bf` | real qcow2 build/checksum/manifest + real Aliyun guest boot PASS | #60 REQUIRED PENDING |

S001 currentness: D002 already integrated the identical one-line TS2532 baseline repair, so it is no longer a material S001 diff. V001/W001 merges do not alter S001 admin/CLI bootstrap security semantics. #57 stays bound to exact candidate `6bc4bbe...`.

I001 currentness: D002/V001/W001 do not modify image-build/provenance paths. #60 remains bound to exact candidate `8fadef18...` and must decide the smoke-only NodeImage binding and mirror-trust questions.

## 5. Merge/currentness rule

1. REQUIRED review must PASS with no P0/P1 before merge.
2. Recommended review may be explicitly waived only by Controller with durable rationale; #58/#59 are already consumed this way.
3. Immediately before merge, reread live integration HEAD, exact candidate HEAD and mergeability.
4. Expected-head merge one concern at a time.
5. Shared `Store/schema/sqlite` writers are serialized; no stale implementation map may cross a prior shared-write-set merge.
6. No Builder/Controller session may impersonate a Fresh Independent Reviewer for work it helped author or repair.

Task PASS is not Release PASS.

## 6. Active DAG

```text
D002 DONE/MERGED
V001 DONE/MERGED
W001 DONE/MERGED

#34 D001 READY_FOR_BUILDER / FIRST_SHARED_STORE_WRITER
  -> REQUIRED review -> merge
  -> regenerate #36 D003 fresh JIT
#36 D003 WAITING_WRITESET_D001

#54 PASS -> #40 E001 FROZEN -> fresh JIT -> #42 E002
#55 PASS -> #41 N001 FROZEN -> fresh JIT -> #43 N002

#57 PASS -> currentness -> merge #51 S001
#60 PASS -> currentness -> merge #49 I001

accepted #33 + #34 + #35 + #36 + #37 + #38 + #39 + #42 + #43
-> #44 INT001
-> #45 VAL001 exact-SHA validation
-> #46 C001 Version Closure / Release Qualification
```

## 7. Stop conditions

Stop/escalate if a Fresh Independent review cannot satisfy independence; a review returns P0/P1; an exact candidate HEAD moves after evidence; Builder needs files outside its bounded write set; a Task changes frozen product/architecture; required real-provider/local validation is unavailable; implementation evidence contradicts the frozen contract; or a shared-write-set merge makes a queued JIT stale.
