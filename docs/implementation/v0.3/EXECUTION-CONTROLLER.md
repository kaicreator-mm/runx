# runx / ECF v0.3 — Live Execution Controller

Status: **FROZEN DAG / D001 VALIDATED / REQUIRED REVIEW WAVE ACTIVE**  
Integration branch: `version/v0.3.0`  
Integration checkpoint before this routing update: `8dbce16fdd855180d7c199b8183b57673d1bba09`  
Frozen Task DAG: `e9af5cef2677c3e9fff93610e790c2c91e9911c1`  
Machine-readable registry: `docs/implementation/v0.3/TASK_PACKS.json`

This is routing/currentness documentation, **not** a replacement for Product, L2, frozen DAG, Task Packs/L3, exact contract blobs or independent review outcomes. Recheck live GitHub facts immediately before any merge.

## 1. Integrated first-wave work

| Task | PR | Validated exact HEAD | Merge SHA | Review disposition |
|---|---:|---|---|---|
| D002 / #35 | #50 | `9a00f3f45796a5d8c9fa98c72e9c909ad73dbdb1` | `2fad5a229b4a00a2b15721845659ad8ca9fc21b1` | Fresh Independent #61 PASS, zero findings |
| V001 / #39 | #47 | `4a0933247112771ee3ce156981633ef1f1c29793` | `79273c473426e56251fb6b8b18caa930fef443f6` | Recommended #58 explicitly waived after clean currentness/repo-native validation |
| W001 / #37 | #48 | `48e13cace742029d3a3fccf52d3ee19cef823d36` | `40258c1eef88e0426df7d34458bf10605c33bee7` | Recommended #59 explicitly waived after real Woodpecker 3.18.1 AC9 7/7 |

V001 local validation does not prove E3/Release; its R002 `it.fails` quarantine remains until E002. W001 legacy control-plane TOKEN emission is a disclosed separate P3/out-of-scope item.

## 2. D001 / #34 — validated, REQUIRED review #63

**Current status:** `IMPLEMENTED_VALIDATED_AWAITING_REVIEW_63`; **do not merge yet**.

```text
PR=62
candidate_exact_head=909019ddb2d343d441c181993b2d2ddb87cca6df
base=2fad5a229b4a00a2b15721845659ad8ca9fc21b1
branch=task/v0.3-D001-eip-reconciliation
execution_pack=docs/implementation/v0.3/execution-packs/D001/2fad5a22/
review_issue=63
merge_authorization=NO
```

Builder reported full `pnpm typecheck=PASS`, `pnpm test=69 files / 799 tests PASS`, and focused control-plane/Aliyun/Tencent/CLI PASS. These results are Builder evidence, not an independent verdict. Review #63 binds exact HEAD `909019ddb...`, must inspect actual diff and crash/ownership negatives, and explicitly adjudicate a real-world production gap: at this candidate the default Tencent SDK factory builds a CVM client while EIP actions are optional VPC methods and `provider-tencent/package.json` lists only the CVM package. #63 must classify missing production Tencent VPC EIP binding as P1 if contract-critical, or justify an explicit, bounded deferred real-provider gate; fake PASS alone is insufficient.

Frozen ownership architecture: CP SQLite Store durable write-ahead BreakGlass intent before provider mutation; CLI orchestrates with `system.cp.store`; deterministic Aliyun/Tencent provider-side identity and rediscovery; destructive cleanup only after positive ownership proof; no foreign EIP deletion. No D003/E001/N001/generic Lease redesign.

**Next:** NEW high-capability READ-ONLY independent Reviewer executes #63 and writes its full fixed schema to #63 and PR #62. If PASS + `MERGE_AUTHORIZATION=YES`, Controller rereads candidate HEAD/current integration/mergeability, expected-head merges #62, then regenerates fresh D003 JIT. If P0/P1, repair SAME PR, rerun exact-head validation, and open a new fresh independent rereview identity.

## 3. D003 / #36 — serialized behind D001

**Current status:** `READY_WAITING_WRITESET_D001`.

The older JIT (`task/v0.3-D003-sqlite-single-active@b20bb2b709f97dc8664e5309496358accf31d9e1`, pack `docs/implementation/v0.3/execution-packs/D003/2fad5a22/`) is **historical/pre-dispatch reference only**, not implementation authority. Both D001 and D003 write `packages/control-plane/src/store/sqlite.ts`. Do not run concurrent Builders or rebase the old JIT blindly. After D001 merges, reread then-live Store/schema/sqlite and issue new D003 exact-base JIT/branch identity.

Frozen D003 boundary: file-backed `locking_mode=EXCLUSIVE`, real lock acquisition before readiness on same long-lived DatabaseSync, second active process fails closed; separate-process clean/crash handover and offline backup tests; preserve D002 and D001 durability; no PID lockfile/Postgres/NFS/HA.

## 4. Other REQUIRED review gates

| Gate | Exact identity | Downstream | Status |
|---|---|---|---|
| #54 E001 repaired contract | blob `566f2f9bb26ce6de7e1a7ac7c8abd6f0385dddd8` | #40 freeze -> fresh JIT #42 E002 | PENDING |
| #55 N001 repaired contract | blob `54491ead5bfddf09505b2ac48d41e4fba42c6ef4` | #41 freeze -> fresh JIT #43 N002 | PENDING |
| #57 S001 / PR #51 | exact HEAD `6bc4bbe881652e144f32841794bb59dc200162f3` | currentness -> merge #51 | PENDING |
| #60 I001 / PR #49 | exact HEAD `8fadef188606a2ce9d2bc1a0112be87f126af2bf` | currentness -> merge #49 | PENDING |

The #54/#55 repaired contract blobs are unchanged by D002/V001/W001 merge/routing-only movement. #57 must account for D002's already-integrated identical TS2532 baseline repair; #60 must adjudicate the actual Aliyun guest evidence, smoke-only NodeImage binding and TUNA mirror/input-trust caveat. Current Controller cannot act as a Fresh Independent Reviewer for work it helped author or govern.

## 5. DAG/currentness rules

```text
D002 + V001 + W001 MERGED
D001 #62 VALIDATED -> #63 REQUIRED review -> (if PASS) exact-head merge
    -> fresh JIT -> D003 #36 Builder -> REQUIRED review -> merge
#54 PASS -> explicitly FROZEN E001 #40 -> fresh JIT -> E002 #42
#55 PASS -> explicitly FROZEN N001 #41 -> fresh JIT -> N002 #43
#57 PASS -> currentness -> merge S001 #51
#60 PASS -> currentness -> merge I001 #49
accepted #33/#34/#35/#36/#37/#38/#39/#42/#43
    -> #44 INT001 -> #45 VAL001 -> #46 C001 closure/release qualification
```

No Builder/Controller self-review or silent waiver of REQUIRED review. One concern/PR; exact-head validation and currentness before merge; regenerate downstream JIT after shared-write-set merge. Task PASS != Release PASS. Stop/escalate on review P0/P1, candidate drift, true write-set conflict, contract contradiction or missing real-provider gate; record precise blocker and minimal repair authority.
