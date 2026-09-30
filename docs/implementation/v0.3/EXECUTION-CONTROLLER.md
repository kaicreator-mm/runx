# runx / ECF v0.3 — Live Execution Controller

Status: **FROZEN DAG / CONTRACTS FROZEN / PARALLEL REPAIR + IMPLEMENTATION WAVE**  
Integration branch: `version/v0.3.0`  
Integration checkpoint before this routing update: `e66f30ce7c3bf3e07381ba97cdc517f2d7707507`  
Frozen Task DAG: `e9af5cef2677c3e9fff93610e790c2c91e9911c1`  
Machine registry: `docs/implementation/v0.3/TASK_PACKS.json`

This is **live routing/currentness authority only**. The Product/L2/frozen DAG, exact contract blobs, frozen Task Packs/L3, Issue/PR exact-HEAD evidence and independent review conclusions remain authoritative for their subjects. GitHub live facts and newer exact candidate evidence override historical progress claims.

## 1. Completed merges

- **D002/#35** PR #50, repaired+reviewed HEAD `9a00f3f45796a5d8c9fa98c72e9c909ad73dbdb1`, independent #61 PASS 0 findings, merge `2fad5a229b4a00a2b15721845659ad8ca9fc21b1`.
- **V001/#39** PR #47 validated HEAD `4a0933247112771ee3ce156981633ef1f1c29793`; review #58 RECOMMENDED and explicitly waived on clean currentness, merge `79273c473426e56251fb6b8b18caa930fef443f6`. Local fixture != E2/E3/release evidence.
- **W001/#37** PR #48 validated HEAD `48e13cace742029d3a3fccf52d3ee19cef823d36`; real Woodpecker 3.18.1 AC9 7/7 PASS, review #59 RECOMMENDED explicitly waived; merge `40258c1eef88e0426df7d34458bf10605c33bee7`. Legacy token alias remains disclosed low-priority separate concern.

## 2. Explicit Contract freezes — E001 and N001 DONE

Freeze record: `docs/implementation/v0.3/CONTRACT-FREEZE-2026-09-30.md` commit `e66f30ce7c3bf3e07381ba97cdc517f2d7707507`. Do not edit exact reviewed contract files just to change their historical candidate header.

- **E001/#40 FROZEN/CLOSED**: immutable contract blob `566f2f9bb26ce6de7e1a7ac7c8abd6f0385dddd8`; #54 comment `5906856459` fresh independent R2 PASS 0 findings. Same-incarnation post-terminal duplicate = pure admission no-op, no duplicate queue/run/status/result/outcome or implicit retry. Cross-restart/once-only not proven. E002 now unlocked.
- **N001/#41 FROZEN/CLOSED**: immutable contract blob `54491ead5bfddf09505b2ac48d41e4fba42c6ef4`; #55 comment `5906876032` fresh independent R1 PASS P0=0/P1=0/P2=1. Superseding authority fixes stale N001 Task Pack/#32 and L3 §4(7) references: requested `max_external_cost` without a proven current hard-cost capability = unsupported, refuse admission **before Runtime READY**; post-hoc accounting is not a fallback. Present deployment is NOT N001-compliant by mere freeze. N002 now eligible for mechanism probe.

## 3. NEW disjoint parallel lanes from post-freeze exact base

Both task branches were created from freeze commit `e66f30ce...`; if integration moves via controller/docs or other PR merge, reread actual effective changed paths before production edits. No force-rebase to disguise stale write sets.

### E002/#42 — READY FOR LOCAL F1 BOUNDED BUILDER

```
branch=task/v0.3-E002-delivery-dedupe
jit_base=e66f30ce7c3bf3e07381ba97cdc517f2d7707507
jit_head=696aa5187465eeb9bab232a6d5d0cf8728c0d0e6
l3=docs/implementation/v0.3/l3/E002_assignment-delivery-repair.md
pack=docs/implementation/v0.3/execution-packs/E002/e66f30ce/
```

Owner: `packages/node-agent/src/runner.ts` synchronous admission, optional minimal `agent.ts` if proven needed, focused `packages/node-agent/test/**`. Exact R002 delayed-Preparing oracle must become a production regression; post-terminal and identity-conflict negatives required. No CP Store, no network integration, no cross-restart guarantee. Run node-agent/full typecheck and tests, focused PR and REQUIRED independent review.

### N002/#43 — F3 REAL MECHANISM PROBE READY, PRODUCTION NOT AUTHORIZED

```
branch=task/v0.3-N002-network-hardgate
jit_base=e66f30ce7c3bf3e07381ba97cdc517f2d7707507
probe_pack_head=5675fb986f0ddb80d93298acf682dba710ae82cc
l3=docs/implementation/v0.3/l3/N002_network-hardgate-mechanism-seed.md
pack=docs/implementation/v0.3/execution-packs/N002/e66f30ce/
```

Real disposable production-faithful worker probe must identify actual job process/packet path and prove a feasible policy/enforcer/currentness-before-readiness mechanism, metadata/DNS/direct-IP fail-closed, byte counters and unsupported hard-cost pre-READY denial. Existing Squid/nftables config generators and gost env alone are NOT evidence. Preliminary owner only `packages/network/**` and disposable new `verify/v0.3-n002/**`. If mechanism cannot be proven, report BLOCKED, never config-only pseudo hard gate. After real probe, Controller approves architecture and creates successor exact-base production JIT, followed by implementation/repeated full R001 E3/REQUIRED review.

**Shared-file exclusion:** E002 exclusively owns node-agent runner/agent until merge. N002 MUST NOT edit those paths until post-E002 fresh JIT. N002 MUST NOT edit I001 worker image injection until accepted I001 merge; CP Store remains D001→D003 serialized. Parallelize only genuinely disjoint proof/core work.

## 4. Three completed FAIL reviews — SAME PR repair lanes may run concurrently

All three old review Issues are **closed as completed reviews, NOT accepted implementations**. No merge authorization is inherited from their builder's original validation reports.

- **S001/#33 → PR #51** exact reviewed HEAD `6bc4bbe881652e144f32841794bb59dc200162f3`; #57 `CHANGES_REQUESTED`, P1=1/P2=1. Core first-boot fail-closed semantics passed. P1: four live README/quickstart/operations/admin README files still advertise obsolete generated/login-displayed password; fix docs. P2: real successful explicit-secret CLI stdout/stderr negative, `admin --dev` pre-listener failure and two-Store concurrent SQLite bootstrap tests plus fresh exact-head validation evidence. Same PR R1, no merge. Durable repair handoff PR #51 comment `5907260364`.
- **I001/#38 → PR #49** exact reviewed HEAD `8fadef188606a2ce9d2bc1a0112be87f126af2bf`; #60 `CHANGES_REQUESTED`, P1=4/P2=2. Formal NodeImage revision→provider→instance manifest bind; independently authenticated Alpine base/recorded real build inputs; eliminate unverified pnpm npm fallback; OpenRC user-data fail-closed no false done marker. Also structural SSH key validation and auditable sanitized evidence bundle. Historic Aliyun guest PASS is not repaired-candidate acceptance. Same PR R1, clean trusted build + formal NodeImage-bound real guest + independent rereview. Handoff PR #49 comment `5907265338`.
- **D001/#34 → PR #62** exact reviewed HEAD `909019ddb2d343d441c181993b2d2ddb87cca6df`; #63 `CHANGES_REQUESTED`, P1=6/P2=2. Fix real Tencent CVM+VPC binding, unsafe optional cleanup/false terminal, immutable region/target, monotonic allocation identity, ownership name+tag+association proof, concurrent per-target live/CAS semantics; add integrated persistent remote cloud restart and error redaction negatives. SAME PR R1 + full exact-head focused/full gates + new REQUIRED review. Handoff PR #62 comment `5907270319`.

### D003/#36 — STILL BLOCKED / shared Store

`packages/control-plane/src/store/sqlite.ts` is modified by D001 and D003; current D003 branch `task/v0.3-D003-sqlite-single-active` and pack `docs/implementation/v0.3/execution-packs/D003/2fad5a22/` are **historical reference only**, NOT production-authorized. Only after repaired D001 PR #62 PASS and expected-head merge, reread actual Store/schema/sqlite and generate post-D001 D003 fresh exact-base JIT. Frozen D003 SQLite exclusive lock/separate-process/recovery semantics unchanged.

## 5. Merge/currentness / release gates

- All three repair PRs and E002 require local exact-HEAD validation and NEW Fresh Independent review after HEAD movement; P0/P1 block merge. No self-review/merge.
- One concern per PR; expected-head merge only after required PASS and immediate live target/head/status check. If a concurrently merged PR touches the same file/semantic authority, refresh JIT/revalidate, never inherit stale PASS.
- INT001/#44 waits S001 + D001 + D002 + D003 + W001 + I001 + V001 + E002 + N002 implemented/integrated; VAL001/#45 waits INT001 and real-provider/real E3 acceptance; C001/#46 owns full regression, Hidden Validation, Critical Journeys, packaging and Release Qualification. Task PASS is never Release PASS.

## 6. Parallel execution map

```
S001 same-PR bounded docs/test repair          (admin/CLI/docs)
I001 same-PR trusted image/build/boot repair  (image scripts + real Aliyun)
D001 same-PR EIP ownership repair             (CP Store + providers + CLI ssh)
E002 bounded node-agent dedupe implementation(node-agent runner + test)
N002 F3 real packet mechanism probe          (network + isolated verification only)
  ↓ after required exact-head review and appropriate merges
D003 post-D001 fresh Store JIT; N002 post-E002/I001 integration JIT
  ↓
INT001 -> VAL001 -> C001
```

Stop/escalate if missing cloud/host capability, unverifiable independent review, actual shared path collision, novel unapproved product/architecture scope, unproven real packet enforcement, or a candidate HEAD moves after validation.
