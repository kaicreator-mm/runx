# runx / ECF v0.3 — Live Execution Controller

Status: **FROZEN DAG / MATERIALIZED / REVIEW WAVE IN PROGRESS**  
Integration branch: `version/v0.3.0`  
Controller checkpoint when written: `35c813f77f97cd6e5faebda74b16ef2ef8df6a1a`  
Frozen Task DAG checkpoint: `e9af5cef2677c3e9fff93610e790c2c91e9911c1`  
Task registry: `docs/implementation/v0.3/TASK_PACKS.json`

This file is live routing/currentness authority only. It does not replace Product, L2, frozen Task DAG, Task Packs, L3, exact contract blobs, PR exact HEADs, or review Issues.

## 1. Critical contract gates

### E001 / execution delivery

- Contract Task: #40
- Prior merits review #31: **CHANGES_REQUESTED**, one P1 only (`E002_ORACLE_PRECISION`)
- Repair commit: `aa0bd5570ad5bb9f62c96bc9bceba5e4f29843b2`
- Repaired blob: `566f2f9bb26ce6de7e1a7ac7c8abd6f0385dddd8`
- Fresh Independent repaired-candidate review: #54 — **PENDING**
- E002 implementation Task: #42 — **BLOCKED_ON_E001_FREEZE**

Repair frozen by the Controller: same-incarnation post-terminal duplicate delivery is an admission no-op. It cannot create another queue/run, cannot manufacture a new terminal transition/result, cannot replace the prior outcome, and cannot become retry authority.

Do not start #42 until #54 returns `FINAL=PASS`, #40 is explicitly marked FROZEN, and a post-contract JIT L3/Execution Pack is generated from the then-live integration HEAD.

### N001 / network enforcement

- Contract Task: #41
- Prior merits review #32: **CHANGES_REQUESTED**, one P1 only (`max_external_cost` fallback/oracle)
- Repair commit/current checkpoint: `badaebbe2276fe482dcb41e40c52c78d4715adb3`
- Repaired blob: `54491ead5bfddf09505b2ac48d41e4fba42c6ef4`
- Fresh Independent repaired-candidate review: #55 — **PENDING**
- N002 implementation Task: #43 — **BLOCKED_ON_N001_FREEZE**

Repair frozen by the Controller: `max_external_cost` remains a hard requirement. Without a proven/current hard-cost enforcement capability for the exact policy/binding, Runtime admission fails closed; accounting/post-observation cannot silently downgrade or satisfy the requirement.

Do not start #43 until #55 returns `FINAL=PASS`, #41 is explicitly marked FROZEN, and a post-contract JIT L3/Execution Pack is generated from the then-live integration HEAD.

## 2. Implementation review wave

The original READY builder batch has produced validated candidates. No task below should be sent back to a generic Builder unless its review requests changes.

| Task | Issue | PR / exact candidate HEAD | Validation state | Review | Routing |
|---|---:|---|---|---|---|
| D002 | #35 | #50 `9a00f3f45796a5d8c9fa98c72e9c909ad73dbdb1` | #56 found 1 P1; repair committed; exact-head revalidation pending | #56 completed FAIL; Fresh Independent R1 after revalidation | **REPAIRED_AWAITING_REVALIDATION / merge priority** |
| S001 | #33 | #51 `6bc4bbe881652e144f32841794bb59dc200162f3` | admin+CLI + full regression/typecheck PASS | **#57 REQUIRED** | AWAITING_FRESH_INDEPENDENT_REVIEW |
| V001 | #39 | #47 `4a0933247112771ee3ce156981633ef1f1c29793` | repo-native harness/node-agent/full tests PASS; baseline TS2532 only | #58 recommended | VALIDATED_AWAITING_REVIEW |
| W001 | #37 | #48 `48e13cace742029d3a3fccf52d3ee19cef823d36` | real Woodpecker 3.18.1 AC9 7/7 PASS; full tests PASS | #59 recommended | VALIDATED_REAL_PROFILE_AWAITING_REVIEW |
| I001 | #38 | #49 `8fadef188606a2ce9d2bc1a0112be87f126af2bf` | real qcow2 build + checksums + manifest + real Aliyun guest boot PASS | **#60 REQUIRED** | VALIDATED_REAL_PROVIDER_AWAITING_REVIEW |

### D002 #56 repair currentness

#56 reviewed exact HEAD `b3ab829f...` and returned `VERDICT=FAIL` with one P1 only: when `active_revision_id=NULL`, equal-`created_at` matching revisions could be ordered differently before vs after restart because runtime sorting compared only `created_at` while SQLite reconstruction used `created_at DESC, revision_id ASC`.

The same PR branch now carries repaired HEAD `9a00f3f4...`:

- `NodeImageRegistry` construction and runtime `register(..., false)` now use `created_at DESC, revision_id ASC`, matching SQLite reconstruction;
- `packages/control-plane/test/node-image-ordering-restart.test.ts` covers equal timestamps + null active + non-activating runtime registration -> pre-restart `refFor()` -> close/reopen -> identical `refFor()` -> scheduler selects the same revision/provider image.

The repaired HEAD has **not** yet received repo-native focused/full validation. No Fresh Independent R1 should start until that exact-head validation is posted. #56 is closed as a completed FAIL and is not merge authorization.

The pre-existing unrelated `packages/control-plane/test/woodpecker.test.ts:287` TS2532 baseline defect is repaired identically by #50 and #51. D002/#50 remains the preferred first merge once its repaired HEAD is revalidated and independently accepted because it also unlocks D001/D003.

## 3. D002 serialization / next implementation nodes

### D001 / #34

Status: **READY_WAITING_WRITESET_D002**.

D001 shares the live Control Plane durable Store/schema seam with D002. Its strong semantic direction is already frozen in:

`docs/implementation/v0.3/l3/D001_provider-eip-evidence-2026-09-29.md`

Required direction remains:

```text
durable write-ahead BreakGlass intent
+ deterministic provider allocation identity
+ provider rediscovery after restart/ambiguous response
+ positive ownership proof before destructive cleanup
```

Only after #50 repaired candidate is independently accepted and merged: reread live Store/schema/provider APIs and generate a fresh exact-base D001 JIT pack. Do not reuse a pre-D002 implementation map.

### D003 / #36

Status: **READY_WAITING_WRITESET_D002**.

Frozen behavior remains:

- file-backed SQLite acquires lifetime single-active admission before readiness;
- `:memory:` stays unaffected;
- second active process fails closed;
- clean/crash exit permits successor recovery;
- separate-process tests required;
- no HA/NFS/distributed-lock claim.

Only after #50 merge: generate a fresh D003 JIT pack from the live integration HEAD.

## 4. Candidate-specific currentness notes

### V001 / #47

Repo-native validation is complete. The candidate is validation/test/docs only. `it.fails` remains a temporary R002 product-defect quarantine until E002 closes the duplicate-delivery defect. V001 PASS is not E2/E3/Release PASS.

### W001 / #48

Real Woodpecker 3.18.1 profile passed 7/7 AC9 assertions with actual pipeline execution through the ECF-bootstrapped agent. Fixture repairs are part of #59 review currentness. A reported P3 legacy `WOODPECKER_AGENT_TOKEN` emission exists in control-plane rendering outside the frozen W001 write set; do not broaden #48 to clean it up unless review reclassifies it as blocking.

### I001 / #49

Real provider chain passed at exact HEAD `8fadef1...`: verified build -> OSS -> Aliyun UEFI ImportImage -> real ECS -> guest-level DHCP/user-data/OpenRC/runtime/no-Docker/SSH evidence. The validated provider image was retained for reviewer inspection; smoke instance was released.

#60 must explicitly decide whether the smoke-only NodeImage binding posture (real provider image and guest, but no formal Control Plane NodeImage revision registration in that profile) satisfies I001 merge acceptance. Builder/controller must not self-waive it.

## 5. Merge/currentness rule

For every candidate:

1. bind review to exact PR HEAD and recorded validation evidence;
2. REQUIRED review must PASS with no P0/P1 before merge;
3. recommended review should be consumed before merge unless a Controller records an explicit waiver;
4. immediately before merge, reread live integration HEAD and PR currentness/mergeability;
5. merge one concern at a time; after each merge, refresh downstream JIT/currentness;
6. never carry a stale implementation map across a shared write-set merge.

Preferred merge order once reviews permit:

```text
revalidate repaired #50 D002 HEAD 9a00f3f4...
-> Fresh Independent D002 R1 PASS
-> merge #50 D002
-> refresh #51/#47/#48/#49 against new live base
-> generate fresh JIT for #34 D001 and #36 D003
-> merge other independently accepted concerns one at a time
```

Task PASS is not Release PASS.

## 6. Downstream chain

```text
#54 PASS -> #40 E001 FROZEN -> post-contract JIT -> #42 E002
#55 PASS -> #41 N001 FROZEN -> post-contract JIT -> #43 N002

D002 repaired-head validation PASS -> Fresh Independent R1 PASS -> merge #50
-> fresh JIT -> #34 D001
-> fresh JIT -> #36 D003

#57 PASS -> merge #51 S001 after live-base currentness
#58 PASS/recommended-consumed -> merge #47 V001 after live-base currentness
#59 PASS/recommended-consumed -> merge #48 W001 after live-base currentness
#60 PASS -> merge #49 I001 after live-base currentness

accepted #33 + #34 + #35 + #36 + #37 + #38 + #39 + #42 + #43
-> #44 INT001
-> #45 VAL001 exact-SHA validation
-> #46 C001 Version Closure / Release Qualification
```

## 7. Controller stop conditions

Do not advance a blocked lane merely because an Issue/PR exists. Stop/escalate when:

- Fresh Independent review independence cannot be satisfied;
- a review returns P0/P1 or exact-head mismatch;
- a Builder needs files outside its bounded write set;
- a Task would change frozen product/architecture semantics;
- real-provider/local validation is required but unavailable;
- implementation evidence contradicts the frozen contract;
- a shared write-set merge makes a queued JIT pack stale;
- current PR HEAD moves after its validation/review evidence without revalidation.
