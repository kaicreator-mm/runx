# runx v0.6 — Task DAG Freeze Record

**Status: FROZEN TASK DAG AUTHORITY / Task Pack materialization may begin / Implementation requires admitted individual Task Packs**  
**Version:** v0.6.0  
**Program:** #318 · **Task DAG Controller:** #335 · **Freeze Controller:** #339  
**Product Freeze:** #327 PASS · **L2 Freeze:** #332 PASS  
**DAG PR:** #336 · **Fresh R1 DAG Review:** #338@6113072983 (independent PASS_FOR_DAG_FREEZE)  
**Date:** 2026-10-12  
**Pinned ADS:** kaicreator-mm/ai-development-standard@b9461d48d902a2c7c00adff6746afc7a02a0ac3e

## 1. Exact reviewed authority

```ini
FROZEN_PRODUCT_PRD_BLOB=c389060c964b038c63281e7621a1badefbefe9b9
FROZEN_PRODUCT_L1_BLOB=c613ac8e03e56b873caeb0a947471b72092b34d8
FROZEN_L2_ARCHITECTURE_BLOB=b614628c4c2f5bc336fab13283d439fe98bc5fdb
FROZEN_L2_FREEZE_RECORD_BLOB=2ac3b5fe2515603eaa2b6bdf1742365a7e04899d
FROZEN_L2_FREEZE_SUCCESSOR=e4dddb9bbb629d1bf7778e7e7c90297b8ef2c303
REVIEWED_DAG_HEAD=553a42ee409b1a86f3e4ff4c6be13dae3c2d09f7
REVIEWED_DAG_TREE=8d76024bca3a4fc3bf8d0c7712c82450a22eb072
REVIEWED_DAG_PATH=docs/implementation/v0.6/TASK-DAG-v0.6-r0.md
REVIEWED_DAG_BLOB=f7b9b417b46a13d9f417351b4bcc7281f75ef9e1
R0_REVIEW=#337@6112926775 CHANGES_REQUIRED
R1_REVIEW=#338@6113072983 PASS_FOR_DAG_FREEZE
REVIEW_INDEPENDENCE=PASS
DAG_NODES=23
P0=0
P1=0
P2=0
P3=0
```

The 23-node DAG is frozen at the reviewed blob, **not** a moving branch name. This Freeze record is additive only: no mutation of DAG, Frozen L2, Product PRD/L1, source or production behavior. The reviewed R1 closure accepts only:
- RUNX337-P1-01 — conditional validators report `QUALIFIED | NOT_QUALIFIED_DISABLED | BLOCKED_MISSING_EVIDENCE`; Q05 runs qualified cases and marks unavailable cases `NOT_RUN_UNSUPPORTED`; Q07 does not waive uncovered Frozen Product P0 critical journeys.
- RUNX337-P2-01 — Docker baseline R01 source/core can proceed before provider image B01; Native-specific admission is gated by B01 integration and positive Q04 evidence before effects.
- RUNX337-P2-02 — N01 P0 only npm/PyPI, OCI/BuildKit, bounded HTTP(S)/host paths; Git/Maven/Go/OS package adapters optional.

## 2. Task graph, ownership and protected concurrency

W0 independent contract nodes: **C01 C02 C03 C04 C05**, each writing distinct new `packages/contracts/src/v06-*.ts` modules and focused tests; shared `packages/contracts/src/index.ts` reserved for X01.  
W1: **T01** CP effect-ingress guard after C01; **K01** sole Store schema/migrations/sqlite owner after C02–C05; **B01** Cloud Image qualification after C04.  
W2: **A01 S01 N01 R01 E01** on frozen upstream seams; **G01** ingress guard after N01+E01 and their contracts/CP. R01 Docker/core can start without B01, but Native effects are gated.  
W3: **U01** Admin/CLI projections.  
W4: **X01** single writer for package exports, central CP/Admin server/compose registration.  
W5: **Q01 Q02 Q03 Q04 Q06** independent real security/NFS/builder-network/provider-image/ingress validation evidence.  
W6: **Q05** qualified capability subset × equivalence and total-cost evaluation.  
W7: **Q07** full regression, Hidden Validation as applicable, packaging and Release Qualification.

No Task has permission to modify another Task's frozen contract or reserved central write-set without explicit Controller serialization. Every Task Issue/Pack must include Tests → Contract → Implementation → Failure Handling → Reference; actual commands, exact base/currentness, narrow write-set and independent Review. Creation of Task Issues is not authorization to skip their claims, dependency admission, source review, CI or real-provider tests.

## 3. Conditional release/evidence posture

```ini
U_S1_NFS_ZOMBIE_WRITER=E3_NOT_RUN
U_N1_BUILDKIT_HOST_EGRESS=E3_NOT_RUN
CLOUD_IMAGE_FRESH_BOOT=E3_NOT_RUN
NATIVE_SECURITY_PARITY=E3_NOT_RUN
SERVICE_INGRESS_OLD_ROUTE_FENCE=E3_NOT_RUN
TOTAL_COST=NOT_MEASURED
CONTAINERD=CONDITIONAL
RCLONE_L3=OPTIONAL
REAL_CLOUD_RESOURCE_USE=REQUIRES_APPROVED_LIMITS_AND_CLEANUP
FULL_RELEASE_QUALIFICATION=NOT_RUN
VERSION_TAG=NOT_AUTHORIZED
```

Optional provider/feature negative results may be truthfully `NOT_QUALIFIED_DISABLED`, **never** a release waiver for a Frozen Product P0 critical journey. Baseline Docker+Local must remain usable, yet a missing P0 Workspace continuity or Service Exposure path must BLOCK full v0.6 release until qualified or formally amended. Failure in Q validators returns defects to correct source Task/PR; Q nodes never modify source as stealth fixes.

## 4. Freeze and downstream authorization

```ini
TASK_DAG_FREEZE=PASS
TASK_ISSUE_MATERIALIZATION=AUTHORIZED
TASK_PACK_JIT_BASE=REQUIRED_AT_ACTUAL_DISPATCH
SOURCE_IMPLEMENTATION=ONLY_AFTER_DEPENDENCY_AND_TASK_PACK_ADMISSION
PR_LOCAL_CI_REVIEW_REQUIRED=YES
PR_PASS_DOES_NOT_EQUAL_RELEASE_PASS=YES
HIDDEN_VALIDATION=PER_PINNED_ADS_VERSION_CLOSURE
VERSION_RELEASE=NO
```

The Controller must record the actual Freeze successor commit/tree/Freeze Record blob in Issue #339 and Program #318. Freeze is independent of GitHub PR merge or any source build/validation; none is inferred here.
