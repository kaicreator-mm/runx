# runx / ECF v0.3 — Live Execution Controller

Status: **FROZEN DAG / D002 MERGED / SECOND IMPLEMENTATION WAVE ACTIVE**  
Integration branch: `version/v0.3.0`  
Live integration checkpoint: `2fad5a229b4a00a2b15721845659ad8ca9fc21b1`  
Frozen Task DAG checkpoint: `e9af5cef2677c3e9fff93610e790c2c91e9911c1`  
Task registry: `docs/implementation/v0.3/TASK_PACKS.json`

This file is live routing/currentness authority only. It does not replace Product, L2, frozen Task DAG, Task Packs, L3, exact contract blobs, PR exact HEADs, or review Issues.

## 1. Completed/merged concern

### D002 / #35 — DONE

- PR #50 repaired+validated exact HEAD: `9a00f3f45796a5d8c9fa98c72e9c909ad73dbdb1`
- #56 found one P1 on the prior candidate; same PR repaired it with deterministic `created_at DESC, revision_id ASC` ordering and an equal-timestamp/null-active restart adversarial test.
- Exact repaired-head validation: control-plane 12 files / 130 tests PASS; full 65 files / 763 tests PASS; typecheck PASS.
- Fresh Independent R1 #61: `FINAL=PASS`, `MERGE_AUTHORIZATION=YES`, P0/P1/P2/P3 all zero.
- Expected-head merge SHA: `2fad5a229b4a00a2b15721845659ad8ca9fc21b1`.
- #35 and #61 are closed completed.

D002 is now part of integration and is the source baseline for D001/D003 JIT work.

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

D001 and D003 are now disjoint enough to implement in parallel under their JIT write sets. If either needs to modify the other's central authority beyond its pack, stop and route back to Controller.

## 3. Critical contract gates

### E001 / #40

- repaired contract blob: `566f2f9bb26ce6de7e1a7ac7c8abd6f0385dddd8`
- Fresh Independent repaired-candidate review: #54 — **PENDING**
- E002 #42 — **BLOCKED_ON_E001_FREEZE**

Do not start #42 until #54 returns PASS, #40 is explicitly FROZEN, and a post-contract JIT pack is generated from the then-live integration HEAD.

### N001 / #41

- repaired contract blob: `54491ead5bfddf09505b2ac48d41e4fba42c6ef4`
- Fresh Independent repaired-candidate review: #55 — **PENDING**
- N002 #43 — **BLOCKED_ON_N001_FREEZE**

Do not start #43 until #55 returns PASS, #41 is explicitly FROZEN, and a post-contract JIT pack is generated from the then-live integration HEAD.

## 4. First-wave candidates still awaiting review

| Task | Issue | PR / exact validated HEAD | Evidence | Review |
|---|---:|---|---|---|
| S001 | #33 | #51 `6bc4bbe881652e144f32841794bb59dc200162f3` | admin+CLI+full regression/typecheck PASS | #57 REQUIRED PENDING |
| V001 | #39 | #47 `4a0933247112771ee3ce156981633ef1f1c29793` | repo-native validation/full tests PASS; no production source | #58 recommended PENDING |
| W001 | #37 | #48 `48e13cace742029d3a3fccf52d3ee19cef823d36` | real Woodpecker 3.18.1 AC9 7/7 PASS | #59 recommended PENDING |
| I001 | #38 | #49 `8fadef188606a2ce9d2bc1a0112be87f126af2bf` | real qcow2 build/checksum/manifest + real Aliyun guest boot PASS | #60 REQUIRED PENDING |

D002 merge changed the integration base. These reviewers remain bound to their exact candidate identities; before any permitted merge, Controller must re-check live-base write-set overlap/currentness. The duplicate historical TS2532 repair in S001/#51 versus merged D002 must be handled as overlap/currentness, not scope expansion.

## 5. Merge/currentness rule

For every candidate:

1. bind review to exact candidate HEAD and evidence;
2. REQUIRED review must PASS with no P0/P1 before merge;
3. recommended review should be consumed unless Controller records an explicit waiver;
4. immediately before merge, reread live integration HEAD, candidate HEAD and mergeability;
5. expected-head merge one concern at a time;
6. after every shared-write-set merge, regenerate stale downstream JIT maps.

Task PASS is not Release PASS.

## 6. Active DAG

```text
D002 DONE/MERGED
  ├─> #34 D001 READY_FOR_BUILDER
  └─> #36 D003 READY_FOR_BUILDER

#54 PASS -> #40 E001 FROZEN -> fresh JIT -> #42 E002
#55 PASS -> #41 N001 FROZEN -> fresh JIT -> #43 N002

#57 PASS -> currentness -> merge #51 S001
#58 consumed -> currentness -> merge #47 V001
#59 consumed -> currentness -> merge #48 W001
#60 PASS -> currentness -> merge #49 I001

accepted #33 + #34 + #35 + #36 + #37 + #38 + #39 + #42 + #43
-> #44 INT001
-> #45 VAL001 exact-SHA validation
-> #46 C001 Version Closure / Release Qualification
```

## 7. Stop conditions

Stop/escalate if a Fresh Independent review cannot satisfy independence; a review returns P0/P1; an exact candidate HEAD moves after evidence; Builder needs files outside its bounded write set; a Task would change frozen product/architecture; required real-provider/local validation is unavailable; implementation evidence contradicts the frozen contract; or a shared-write-set merge makes a queued JIT stale.
