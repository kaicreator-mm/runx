# runx / ECF v0.3 — Live Execution Controller

Status: **FROZEN DAG / SECOND IMPLEMENTATION WAVE ACTIVE / REQUIRED REVIEWS PENDING**  
Integration branch: `version/v0.3.0`  
Live integration checkpoint before this routing update: `40258c1eef88e0426df7d34458bf10605c33bee7`  
Frozen Task DAG checkpoint: `e9af5cef2677c3e9fff93610e790c2c91e9911c1`  
Task registry: `docs/implementation/v0.3/TASK_PACKS.json`

This file is live routing/currentness authority only. It does not replace Product, L2, frozen Task DAG, Task Packs, L3, exact contract blobs, PR exact HEADs, or review Issues.

## 1. Completed / merged concerns

### D002 / #35 — DONE

- PR #50 repaired+validated exact HEAD: `9a00f3f45796a5d8c9fa98c72e9c909ad73dbdb1`
- Fresh Independent R1 #61: PASS, zero findings, merge authorized.
- merge SHA: `2fad5a229b4a00a2b15721845659ad8ca9fc21b1`.
- D001/D003 fresh JIT base is this D002 merge SHA.

### V001 / #39 — DONE

- PR #47 exact validated HEAD: `4a0933247112771ee3ce156981633ef1f1c29793`.
- Repo-native validation PASS; production source changed = NO.
- Review #58 was RECOMMENDED, explicitly waived by Controller after clean live-base currentness.
- merge SHA: `79273c473426e56251fb6b8b18caa930fef443f6`.
- V001 merge is not E2/E3/Release PASS; the R002 `it.fails` quarantine remains until E002 closes the defect.

### W001 / #37 — DONE

- PR #48 exact validated HEAD: `48e13cace742029d3a3fccf52d3ee19cef823d36`.
- Real Woodpecker 3.18.1 AC9: 7/7 PASS with actual pipeline execution through an ECF-bootstrapped agent.
- Review #59 was RECOMMENDED, explicitly waived by Controller based on real-profile evidence and bounded medium-risk scope.
- merge SHA: `40258c1eef88e0426df7d34458bf10605c33bee7`.
- Known legacy `WOODPECKER_AGENT_TOKEN` emission remains a disclosed P3/out-of-scope concern; it was not hidden inside W001.

## 2. Second implementation wave — READY

### D001 / #34 — Break-glass EIP reconciliation

Status: **READY_FOR_BUILDER**.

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

### D003 / #36 — Single-active SQLite

Status: **READY_FOR_BUILDER**.

```text
base=2fad5a229b4a00a2b15721845659ad8ca9fc21b1
branch=task/v0.3-D003-sqlite-single-active
jit_head=b20bb2b709f97dc8664e5309496358accf31d9e1
pack=docs/implementation/v0.3/execution-packs/D003/2fad5a22/
```

Bound authority:

```text
file-backed SQLite
-> locking_mode=EXCLUSIVE
-> force real lock acquisition before readiness
-> same long-lived DatabaseSync owns admission
-> second active process fails closed
```

`:memory:` remains unaffected. Separate-process contention, clean/crash handover and offline backup/restore are mandatory. No PID lockfile/Postgres/distributed-lock/NFS/HA claim. Fresh Independent Review REQUIRED.

The D001/D003 JIT identities stay bound to `2fad5a22...`; later integration movement through V001/W001 and routing docs does not modify their production write sets and does not by itself require a rebase. Builder must still check live branch currentness before editing and must stop on overlapping source changes.

## 3. Critical contract gates

### E001 / #40

- repaired contract blob: `566f2f9bb26ce6de7e1a7ac7c8abd6f0385dddd8`
- Fresh Independent repaired-candidate review: #54 — **REQUIRED / PENDING**
- E002 #42 — **BLOCKED_ON_E001_FREEZE**

The integration movement through D002/V001/W001 does not change the repaired E001 blob. Do not start #42 until #54 returns PASS, #40 is explicitly FROZEN, and a post-contract JIT pack is generated from the then-live integration HEAD.

### N001 / #41

- repaired contract blob: `54491ead5bfddf09505b2ac48d41e4fba42c6ef4`
- Fresh Independent repaired-candidate review: #55 — **REQUIRED / PENDING**
- N002 #43 — **BLOCKED_ON_N001_FREEZE**

The integration movement through D002/V001/W001 does not change the repaired N001 blob. Do not start #43 until #55 returns PASS, #41 is explicitly FROZEN, and a post-contract JIT pack is generated from the then-live integration HEAD.

## 4. First-wave REQUIRED candidates still awaiting review

| Task | Issue | PR / exact validated HEAD | Evidence | Review |
|---|---:|---|---|---|
| S001 | #33 | #51 `6bc4bbe881652e144f32841794bb59dc200162f3` | admin+CLI+full regression/typecheck PASS | #57 REQUIRED PENDING |
| I001 | #38 | #49 `8fadef188606a2ce9d2bc1a0112be87f126af2bf` | real qcow2 build/checksum/manifest + real Aliyun guest boot PASS | #60 REQUIRED PENDING |

S001 currentness: D002 already integrated the identical one-line TS2532 baseline repair, so that line is no longer a material S001 diff against live base. S001 merits remain the fail-closed admin/CLI bootstrap security changes. #57 remains bound to exact HEAD `6bc4bbe...`.

I001 currentness: D002/V001/W001 do not modify image-build/provenance paths. #60 remains bound to exact HEAD `8fadef18...` and must explicitly decide the smoke-only NodeImage binding and mirror-trust acceptance questions.

## 5. Merge/currentness rule

1. REQUIRED review must PASS with no P0/P1 before merge.
2. Recommended review may be explicitly waived only by Controller with durable rationale; #58/#59 are already consumed this way.
3. Immediately before merge, reread live integration HEAD, exact PR HEAD and mergeability.
4. Expected-head merge one concern at a time.
5. After every shared-write-set merge, regenerate stale downstream JIT maps.
6. No Builder or Controller session may impersonate a Fresh Independent Reviewer for work it helped author/repair.

Task PASS is not Release PASS.

## 6. Active DAG

```text
D002 DONE/MERGED
V001 DONE/MERGED
W001 DONE/MERGED

#34 D001 READY_FOR_BUILDER
#36 D003 READY_FOR_BUILDER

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

Stop/escalate if a Fresh Independent review cannot satisfy independence; a review returns P0/P1; an exact candidate HEAD moves after evidence; Builder needs files outside its bounded write set; a Task would change frozen product/architecture; required real-provider/local validation is unavailable; implementation evidence contradicts the frozen contract; or a shared-write-set merge makes a queued JIT stale.
