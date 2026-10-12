# runx v0.5.1 — Console L2 Architecture Freeze Record

**Status: FROZEN L2 AUTHORITY — STAGE 2 COMPLETE.** This record is a separate Controller authority decision *after* independently reviewed, byte-preserved Architecture Evidence entered `version/v0.5.1`. It is not Task DAG Freeze, Builder authorization, actual security/CJ02/Hidden validation or Release PASS.

## 1. Exact identity and review

```ini
REPOSITORY=kaicreator-mm/runx
VERSION=v0.5.1
FROZEN_STANDARD=ai-development-standard@4.0.0/88aa35a6ac6ceec859c7c1d9114828873842c0c5
SOURCE_MAIN=d0e4dc6aa364b75a2ca9c87c5ec1b204a07fe2d6
ORIGINAL_PRODUCT_FREEZE=version/v0.5.1@9c5208f86fbd5ebc3eec80daa7377253c0c3295b
ORIGINAL_PRODUCT_PRD_BLOB=bb7edb90a00d89c9e3302475ce16cbf1873e362b
PRODUCT_SUCCESSOR_FREEZE_BASE=eecb1d7229d7be6308ca165f1468ec8adebbb48c
PRODUCT_AMENDMENT_BLOB=59ecd1a8a995633be97148e3fb619ea87c89bd7f
PRODUCT_AMENDMENT_FREEZE_BLOB=8e3404e20950bd4eddd11e365feb8cab5d663320
L2_CONTROLLER=#244
REVIEWED_ARCH_PR=#245
REVIEWED_ARCH_HEAD=2a7003367ebc6f5cfa025b13bcaa588a17f459e5
REVIEWED_ARCH_TREE=4b317205ee1deea20936501c39fb0cae0bcce099
REVIEWED_R0_BLOB=8b82b6f72457c23bcbce84c61efc49b7566ba5f6
REVIEWED_R1_BLOB=fddb7295b5a5c0e355dc41eacf3159f9bbe7eaa4
REVIEWED_R2_D_BLOB=f2e43371999d9a83a4cf2e528172a3e83e6174dd
INDEPENDENT_FORMAL_REVIEW=#256@6095916545
PR245_REVIEW=5478395233
REVIEW_VERDICT=PASS_FOR_L2_FREEZE
REVIEW_P0=0
REVIEW_P1=0
REVIEW_P2=1_EDITORIAL_NONBLOCKING
ARCH_INTEGRATION=PR#245_SQUASH_MERGED
ARCH_INTEGRATION_COMMIT=f056e418a1ac823caef0d1fd45fa25bab09a5e19
ARCH_INTEGRATION_R2_BLOB=f2e43371999d9a83a4cf2e528172a3e83e6174dd
L2_FREEZE=YES
TASK_DAG_STAGE=AUTHORIZED_TO_START
TASK_DAG_FREEZE=NO
TASK_PACKS=NOT_AUTHORIZED
BUILDER_IMPLEMENTATION=NOT_AUTHORIZED
RESEARCH_BRANCH_MERGE=FORBIDDEN
RELEASE_QUALIFICATION=NOT_RUN
```

After merging PR #245, the integration branch HEAD was read as `f056e418a1ac823caef0d1fd45fa25bab09a5e19`; the incorporated R2-D Git blob was independently re-fetched and matches **exactly** the reviewed `f2e43371999d9a83a4cf2e528172a3e83e6174dd`. This Freeze record's own later commit is only a new authority checkpoint: it does **not** change the reviewed L2 evidence blob. The controller explicitly accepts the single bounded P2 (F256-01) and resolves its ambiguity by the precedence rule below.

## 2. Normative architecture precedence (F256-01)

For this frozen v0.5.1 L2, **R2-D §§8–9 supersede tentative R2 §3.1/§3.2 descriptions on disagreement**; R0/R1 are retained provenance, not current conflicting authority:

1. **S0 immutable.** The new Job-from-Revision Admin facade and CP internal invocation are *separately typed/versioned successor interfaces*, using existing subject-bound HMAC primitives, not by adding an action to the frozen API001 `ApplicationActionSchema` / S0 legacy route matcher. No legacy route rewrite. Verify operator+/CSRF/tenant/signature/subject/nonce before effects; CP bearer alone is not user authority.
2. **CP owns atomic admission.** The Store re-reads fully verified READY tenant-owned Revision; same `BEGIN IMMEDIATE` commits standard Queued Job, unique persisted Job↔Revision/fingerprint binding and one consumer reference. Replay checks canonical JobSpec + immutable Revision equality. New committed reference begins `retained`, because the atomic binding is proven; `uncertain` stays sticky where external facts are genuinely unproven.
3. **Reference release disabled by default.** Do not copy experimental U03's caller-provided retention-proof string as authority. No successor Job reference may be removed via any Admin, browser, machine or automatic path without actual CP-owned, durable and fenced Job/binding/Lease/assignment/worker/retry/retention proof and real forbidden-effect validation. If proof cannot be derived, retain ref, truthful capacity diagnostic, typed block. Physical RuntimeRevision DB row deletion is outside v0.5.1.
4. **Deployment boundary.** Exactly one effective tenant per deployment, no tenant switch/foreign legacy identity admission, private CP ingress and real RBAC/CSRF/target checks. Six SSR-first top menus exactly 概览/负载/资源/环境/集成/设置; reuse authoritative Job/Environment/Resource/Storage/Network/Integration owners and show unavailable/missing metrics truthfully.
5. **One concern per PR.** Separate Contract, CP Store/Core, Admin integration/security and UI ownership; integration is a dependent convergence node. Do not merge source-only research branches (U01/U02/U03), and do not confuse their E2 results with production implementation.

## 3. Evidence classified honestly

- U01 [#246@6094213094](https://github.com/kaicreator-mm/runx/issues/246#issuecomment-6094213094): `H_U01=FAIL`, real-component E2 **successful falsification of unsafe legacy composition A** (18/18 tests).
- U02 [#252@6094747171](https://github.com/kaicreator-mm/runx/issues/252#issuecomment-6094747171): `H_U02=PASS` 28/28 real Admin signer, CP verifier, two-process Fastify; downstream Job submit is permitted fake.
- U03 [#253@6094745579](https://github.com/kaicreator-mm/runx/issues/253#issuecomment-6094745579): `H_U03=PASS` 29/29 real `RuntimeRevisionService+SqliteStore+JobService`/SQLite atomic prototype; files SPIKE_ONLY and **unsafe positive ref-release producer not proven**.
- CJ02 Build Host [#254@6094737382](https://github.com/kaicreator-mm/runx/issues/254#issuecomment-6094737382): WSL Ubuntu Docker/buildx/registry `HOST_READY=YES`, **not** real Dockerfile→signed Job→worker E3.
- #251/#255 earlier negative reviews are preserved as history; #256 supersedes with exact-head `PASS_FOR_L2_FREEZE`, P0/P1 zero; its shared GitHub login alone is not cryptographic session independence proof.

## 4. Still-mandatory downstream gates

**Nothing below is certified by L2 Freeze:**

- ST-SEC01: real single-deployment tenant/role/CSRF/token/legacy target-object/direct CP ingress failures and side-effect-zero negatives (successor Product Amendment supersedes original full #242 v0.5.1 multitenant campaign). #242 remains open historical security risk, not marked fixed.
- CJ02: actual Dockerfile/BuildContext → real build+authenticated registry publication → independently verified READY RuntimeRevision/digest → signed, tenant-safe Job+reference → real OCI Worker pull/placement → terminal + logs (WSL Ubuntu host tuple), not legacy arbitrary raw JobSpec.
- True process kill/restart recoverability where claimed, D-REF-01 fail-closed negative tests, real browser SSR/deep-link/no-JS/390px, nonfabricated resource readings, full regression, independent source/security review, applicable hidden validation, packaging and Release Qualification. PR PASS is not Release PASS.

## 5. Stage authority and amendment rule

```ini
PRODUCT_STAGE=FROZEN
L2_ARCHITECTURE_STAGE=FROZEN
L2_REVIEW=PASS_FOR_L2_FREEZE
TASK_DAG_STATE=READY_TO_START
TASK_DAG_REVIEW=NOT_RUN
TASK_DAG_FREEZE=NO
TASK_PACKS=NOT_AUTHORIZED
LOCAL_BUILDER_DISPATCH=NOT_AUTHORIZED
RELEASE_PASS=NO
```

The **only** stage newly authorized by this checkpoint is Task DAG creation, review and its separate frozen repository checkpoint. Do not generate executable Builder dispatch solely from this record; Task DAG → Task Packs/L3 → Issue/PR implementation requires subsequent admission and review according to ADS. Any new architecture-semantics, ownership, trust boundary or durable Job/ref contract change requires explicit L2 amendment/reopen and affected independent review, not silent modification of these immutable blobs.
