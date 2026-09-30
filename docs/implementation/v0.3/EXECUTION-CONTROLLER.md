# runx / ECF v0.3 — Live Execution Controller

Status: **FROZEN DAG / MATERIALIZED / REVIEW WAVE IN PROGRESS**  
Integration branch: `version/v0.3.0`  
Controller checkpoint before this update: `551ece63418d652b4a4dc15e386319f51f3fdf8f`  
Frozen Task DAG checkpoint: `e9af5cef2677c3e9fff93610e790c2c91e9911c1`  
Task registry: `docs/implementation/v0.3/TASK_PACKS.json`

This file is live routing/currentness authority only. It does not replace Product, L2, frozen Task DAG, Task Packs, L3, exact contract blobs, PR exact HEADs, or review Issues.

## 1. Critical contract gates

### E001 / execution delivery

- Contract Task: #40
- Prior review #31: **CHANGES_REQUESTED**, one P1 (`E002_ORACLE_PRECISION`)
- Repaired blob: `566f2f9bb26ce6de7e1a7ac7c8abd6f0385dddd8`
- Fresh Independent repaired-candidate review: #54 — **PENDING**
- E002 Task: #42 — **BLOCKED_ON_E001_FREEZE**

Frozen repair semantics: same-incarnation post-terminal duplicate delivery is an admission no-op; it cannot create another queue/run, manufacture a new terminal outcome, replace the prior outcome, or become retry authority.

Do not start #42 until #54 returns `FINAL=PASS`, #40 is explicitly FROZEN, and a post-contract JIT L3/Execution Pack is generated from the then-live integration HEAD.

### N001 / network enforcement

- Contract Task: #41
- Prior review #32: **CHANGES_REQUESTED**, one P1 (`max_external_cost` fallback/oracle)
- Repaired blob: `54491ead5bfddf09505b2ac48d41e4fba42c6ef4`
- Fresh Independent repaired-candidate review: #55 — **PENDING**
- N002 Task: #43 — **BLOCKED_ON_N001_FREEZE**

Frozen repair semantics: `max_external_cost` remains a hard requirement. If the exact policy/binding cannot prove a current real-time hard-cost enforcement capability, Runtime admission fails closed; accounting/post-observation cannot downgrade or satisfy it.

Do not start #43 until #55 returns `FINAL=PASS`, #41 is explicitly FROZEN, and a post-contract JIT L3/Execution Pack is generated from the then-live integration HEAD.

## 2. Implementation review wave

| Task | Issue | PR / exact candidate HEAD | Validation state | Current review | Routing |
|---|---:|---|---|---|---|
| D002 | #35 | #50 `9a00f3f45796a5d8c9fa98c72e9c909ad73dbdb1` | repaired-head revalidation PASS: CP 12 files/130 tests; full 65 files/763 tests; typecheck PASS | **#61 REQUIRED R1** | **VALIDATED_AWAITING_FRESH_INDEPENDENT_R1 / preferred first merge** |
| S001 | #33 | #51 `6bc4bbe881652e144f32841794bb59dc200162f3` | admin+CLI+full regression/typecheck PASS | **#57 REQUIRED** | AWAITING_FRESH_INDEPENDENT_REVIEW |
| V001 | #39 | #47 `4a0933247112771ee3ce156981633ef1f1c29793` | repo-native harness/node-agent/full tests PASS; no production source | #58 recommended | VALIDATED_AWAITING_REVIEW |
| W001 | #37 | #48 `48e13cace742029d3a3fccf52d3ee19cef823d36` | real Woodpecker 3.18.1 AC9 7/7 PASS; full tests PASS | #59 recommended | VALIDATED_REAL_PROFILE_AWAITING_REVIEW |
| I001 | #38 | #49 `8fadef188606a2ce9d2bc1a0112be87f126af2bf` | real qcow2 build + checksums + manifest + real Aliyun guest boot PASS | **#60 REQUIRED** | VALIDATED_REAL_PROVIDER_AWAITING_REVIEW |

### D002 review history and current gate

#56 reviewed old exact HEAD `b3ab829f446562da07364d551a5558e0df6fcf20` and returned `VERDICT=FAIL` with one P1 only: with `active_revision_id=NULL`, equal-`created_at` matching revisions could sort differently before vs after restart because runtime ordering used only `created_at`, while SQLite reconstruction used `created_at DESC, revision_id ASC`.

The SAME PR branch repaired that P1:

- `NodeImageRegistry` construction and runtime `register(..., false)` now use deterministic `created_at DESC, revision_id ASC`, matching SQLite reconstruction;
- `packages/control-plane/test/node-image-ordering-restart.test.ts` covers equal timestamps + null active + non-activating runtime registration -> pre-restart `refFor()` -> close/reopen -> identical `refFor()` -> scheduler selects the same revision/provider image.

Exact repaired HEAD `9a00f3f45796a5d8c9fa98c72e9c909ad73dbdb1` was revalidated:

```text
pnpm --filter @ecf/control-plane typecheck = PASS
pnpm exec vitest run --project "@ecf/control-plane" = 12 files / 130 tests PASS
pnpm typecheck = PASS
pnpm test = 65 files / 763 tests PASS
node-image-ordering-restart.test.ts = PASS
```

#56 is closed as a completed FAIL on the superseded HEAD and is not authorization. The only current D002 merge gate is **#61 Fresh Independent R1**. Do not merge #50 unless #61 returns `FINAL=PASS` and `MERGE_AUTHORIZATION=YES` on exact HEAD `9a00f3f4...`.

## 3. D002 serialization / next implementation nodes

### D001 / #34

Status: **READY_WAITING_WRITESET_D002**.

Strong semantic direction is already frozen in `docs/implementation/v0.3/l3/D001_provider-eip-evidence-2026-09-29.md`:

```text
durable write-ahead BreakGlass intent
+ deterministic provider allocation identity
+ provider rediscovery after restart/ambiguous response
+ positive ownership proof before destructive cleanup
```

Only after #50 is independently accepted and merged: reread the live Store/schema/provider APIs and generate a fresh exact-base D001 JIT Pack. Never reuse a pre-D002 implementation map.

### D003 / #36

Status: **READY_WAITING_WRITESET_D002**.

Frozen behavior remains: file-backed SQLite lifetime single-active admission before readiness; `:memory:` unaffected; second active process fails closed; clean/crash exit permits successor recovery; separate-process tests required; no HA/NFS/distributed-lock claim.

Only after #50 merge: generate a fresh D003 JIT Pack from the new live integration HEAD.

## 4. Candidate-specific currentness

### S001 / #51

Exact validated HEAD remains `6bc4bbe...`; #57 is REQUIRED. Its one-line TS2532 baseline repair overlaps #50 identically. Whichever PR merges first, reread the other against live base and treat the duplicate line as currentness/overlap, not new product scope.

### V001 / #47

Repo-native validation is complete; candidate is validation/test/docs only. The temporary R002 `it.fails` quarantine remains until E002 repairs duplicate admission. V001 PASS is not E2/E3/Release PASS.

### W001 / #48

Real Woodpecker 3.18.1 profile passed 7/7 AC9 with actual pipeline execution through an ECF-bootstrapped agent. A reported P3 legacy `WOODPECKER_AGENT_TOKEN` emission remains outside W001's frozen write set; do not broaden #48 unless #59 reclassifies it as blocking.

### I001 / #49

Real provider chain passed: verified image build -> OSS -> Aliyun UEFI ImportImage -> real ECS guest -> DHCP/user-data/OpenRC/runtime/no-Docker/SSH evidence. #60 must explicitly judge the smoke-only NodeImage binding posture and mirror-trust classification; Builder/Controller must not self-waive them.

## 5. Merge/currentness rule

For every candidate:

1. bind review to exact PR HEAD and recorded validation evidence;
2. REQUIRED review must PASS with no P0/P1 before merge;
3. recommended review should be consumed before merge unless Controller records an explicit waiver;
4. immediately before merge, reread live integration HEAD, exact PR HEAD, and mergeability;
5. merge one concern at a time; after each merge refresh downstream JIT/currentness;
6. never carry a stale implementation map across a shared write-set merge.

Preferred sequence once reviews permit:

```text
#61 PASS -> expected-head merge #50 D002
-> refresh #51/#47/#48/#49 against new live base
-> fresh JIT for #34 D001 and #36 D003
-> merge other independently accepted concerns one at a time
```

Task PASS is not Release PASS.

## 6. Downstream chain

```text
#54 PASS -> #40 E001 FROZEN -> post-contract JIT -> #42 E002
#55 PASS -> #41 N001 FROZEN -> post-contract JIT -> #43 N002

#61 PASS -> merge #50 D002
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

Do not advance a blocked lane merely because an Issue/PR exists. Stop/escalate when Fresh Independent review independence cannot be satisfied; a review returns P0/P1 or exact-head mismatch; a Builder needs files outside its bounded write set; a Task changes frozen product/architecture semantics; required real-provider/local validation is unavailable; implementation evidence contradicts the frozen contract; a shared write-set merge makes a queued JIT Pack stale; or a candidate HEAD moves after its validation/review evidence without revalidation.
