# runx v0.5.1 — Console UI Product / PRD R1 Freeze Record

**Status: FROZEN PRODUCT AUTHORITY — STAGE 1 COMPLETE**  
Version: `v0.5.1`  
Integration branch: `version/v0.5.1`  
Product authority: explicit user approval, recorded at [#239@6086292604](https://github.com/kaicreator-mm/runx/issues/239#issuecomment-6086292604)  
Independent reviews: [#241@6084880494](https://github.com/kaicreator-mm/runx/issues/241#issuecomment-6084880494) and [#241@6086167302](https://github.com/kaicreator-mm/runx/issues/241#issuecomment-6086167302)  
Date: 2026-10-10  
Pinned standard: `kaicreator-mm/ai-development-standard@88aa35a6ac6ceec859c7c1d9114828873842c0c5` (ADS `4.0.0`).

## 1. Exact frozen Product subject and remote checkpoint

```ini
PRODUCT_STAGE=STAGE_1_COMPLETE
PRODUCT_FREEZE=YES
PRD_STATE=FROZEN
SOURCE_MAIN_SHA=d0e4dc6aa364b75a2ca9c87c5ec1b204a07fe2d6
SOURCE_MAIN_TREE=34361a9d45540412fbd4e57a5b04baa01ea3acd3
INTEGRATED_PRODUCT_PR=243
INTEGRATED_PRODUCT_PR_HEAD=f5460ec66460c9d8d9b3bd01da084029f1a9a572
PRODUCT_INTEGRATION_COMMIT=7c0f9536bc55b437df5ea2fb410a8c6debf587d9
PRODUCT_INTEGRATION_TREE=ab5e688578cbbf51f3e55bd95e9e442b1b6a410a
FROZEN_PRD_PATH=docs/product/PRD-runx-console-ui-r1.md
FROZEN_PRD_BLOB=bb7edb90a00d89c9e3302475ce16cbf1873e362b
FROZEN_PROTOTYPE_PATH=docs/product/prototypes/runx-console-v0.5.1-demo.html
FROZEN_PROTOTYPE_GIT_BLOB=e9ee99fc199048355dc1c6fd3bc1da6b82546a48
PROTOTYPE_SHA256=230efdda858e9b4033a9903f5b974c61e7ced86e9651d43545250b39442d6429
FIELD_SOURCE_MATRIX_BLOB=83f39b097ca6f2c2fe4a2416a0c1539fb57c7449
SYNTHETIC_DEMO_REPLAY_BLOB=5d87002fb3158454e631370adab22ea78946bbc6
PRODUCT_FREEZE_READINESS_BLOB=04c13381266cf564b504f76c1df3f2a3a5f82ac1
OWNER_DECISION_ISSUE=239
OWNER_DECISION_COMMENT=6086292604
R1_INDEPENDENT_REVIEW_ISSUE=241
R1_REVIEW_COMMENT=6084880494
CURRENTNESS_REVIEW_COMMENT=6086167302
UI_PRD_R1_REVIEW=PASS_FOR_OWNER_FREEZE_DECISION
UI_R1_CURRENTNESS=PASS_FOR_OWNER_FREEZE_DECISION
L2_STATE=AUTHORIZED_TO_START
L2_FREEZE=NO
TASK_DAG=NOT_AUTHORIZED_UNTIL_L2_FREEZE
UI_IMPLEMENTATION=NOT_AUTHORIZED
RELEASE_QUALIFICATION=NOT_RUN
TAG=NOT_CREATED
```

The immutable integration commit/tree above contains the PRD and L1 prototype/evidence byte-identically to the last independent review. This distinct Freeze Record is an **authority transition** rather than editing the independently reviewed PRD blob, which retains its R1 review-candidate header as frozen source content. Downstream L2 MUST cite the PRD **blob SHA**, this record, and the remote Product checkpoint, not rely only on a moving branch name.

## 2. Explicit Product-owner decision — bounded P2 risk acceptance

The Product owner stated on 2026-10-10:

> 批准方案 A：接受 P2-01/P2-02 的有界 UNKNOWN，冻结 kaicreator-mm/runx v0.5.1 的 PRD R1，并授权进入 L2。保留 #242 多租户安全验证与 Dockerfile→真实 Job 的 CJ02 为必须通过的发布门禁。

**P2-01 (ACCEPT_BOUNDED_UNKNOWN_FOR_PRODUCT_ONLY):** Per-field source authority, tenant/currentness, deployment composition and optional read API gaps are documented in [field matrix](../../product/evidence/v0.5.1-console-field-source-matrix.md), but live provider/OSS/proxy/reuse wiring is not verified. L2 must explicitly allocate owners/contracts and negative states. Actual metrics cannot be displayed as known/online/savings until supported by authorized, scoped measured evidence. This acceptance is **NOT** a waiver of release Validation, security, or any P0.

**P2-02 (ACCEPT_INSPECTABLE_PROTOTYPE_AS_L1_INTENT_ONLY):** User-accepted offline HTML, byte-identified in GitHub and independently SHA-rehashed, is sufficient for this Product semantics choice; author-run synthetic smoke is not a real API or independent human usability measurement. No 'faster by X%' or real browser/backend qualification claims. Downstream prototype-to-implemented UI fidelity and real browser testing remain required by applicable implementation/Version Closure gates.

Independent Product review result: 3 prior P1 CLOSED, P2-03 CLOSED, P2-01/P2-02 PARTIAL with these exact explicit owner dispositions; NEW_P0=0, NEW_P1=0. No new Product Research or repeated reviewer dispatch required for frozen unchanged semantics.

## 3. Frozen six-menu Product IA, flows and ownership

Exactly six first-level Console destinations:

1. **概览** — tenant/deployment-scoped truthful overview, known versus unknown.
2. **负载** — 负载列表 / 创建负载 / 执行记录; Dockerfile+authorized context → immutable published RuntimeRevision → actual Job or persistent Environment consumer, no faked success.
3. **资源** — 计算 / 存储 / 网络, with **网关 under 网络** (not another first-level menu).
4. **环境** — 运行环境 (persistent Environment instances and immutable RuntimeRevision internal tabs) / 依赖与缓存 (dependency registries + cache + policy/stats internal tabs). One Environment state machine, no duplicate cache/storage owner.
5. **集成** — 接入 (existing cloud and fixed-pool provider capability status; WSL/Termux/generic SSH host as unsupported/future candidates) / 接出 (existing Woodpecker/CI and supported external consumers).
6. **设置** — 系统配置 / 用户与权限 / 审计与诊断.

Keep old CP, Application/API002, Job, Lease, Environment, RuntimeRevision, Checkpoint, Storage, Network and reuse authorities. No new parallel scheduler, resolver, lifecycle owner or provider engine. Resource/storage/network data can be informational UNKNOWN or OPTIONAL_GATED when real owner API missing; cannot invent capacity, cache hits, network savings or live gateway health. Preserve authorized/forbidden state, real observation timestamp, provenance and tenant scope on sensitive joins.

CJ01–CJ09 and their acceptance criteria are frozen **as Product requirements** in the exact PRD blob; execution status remains NOT_RUN for this new version.

## 4. Release blockers retained by explicit owner

**CJ02 = NON_WAIVABLE_P0_RELEASE_BLOCKER:** Dockerfile with authorized build context → genuine immutable published RuntimeRevision + digest → verified tenant-safe `JobSpec(runtime.image, runtime.digest)` → actual accepted Job placement and terminal/log evidence. Missing public Job binding must be designed in L2 and implemented/tested; fake in-browser task or opaque revision ID cannot satisfy it. The Environment creation path still requires an admitted `revision_id` and preserves Save/Release/Resume/Checkpoint/CAS semantics.

**Issue [#242](https://github.com/kaicreator-mm/runx/issues/242) = NON_WAIVABLE_MULTI_TENANT_RELEASE_BLOCKER:** Legacy Admin target-object authorization and GET/POST leakage concerns require real two-tenant role/CSRF/foreign-ID negative tests, bounded repair if reproduced, and independent security review. No cross-tenant data/terminal/lease side effects. Product Freeze does NOT claim issue resolved and is not a product rewrite of existing security model.

Other mandatory applicable gates at Version Closure (real platform/production validation, integration regression, critical journeys, Hidden where required, packaging, release qualification) retain their original authority. Product and Task PASS are not Release PASS.

## 5. Explicit exclusions and release non-goals

New Maven/Gradle dependency relay/cache, WSL/Termux/SSH-host workload adapters, unsupported new cloud providers, long-running Service/Ingress/Cloudflare Tunnel (separate v0.6 [#152](https://github.com/kaicreator-mm/runx/issues/152)), generic standalone Gateway product, globally accurate physical capacity/savings without a real scoped API, IDE conversion/mandatory SPA rewrite, LLM runtime/control automation and speculative prefetch are not admitted as v0.5.1 P0.

Do not mutate frozen v0.4/v0.5 product baselines/tags. Existing v0.5 OCI/npm/PyPI shipped capability may be labeled as a code/product feature, but deployed shared reuse remains NOT_PROVEN unless actual composed host/reader is verified.

## 6. Stage 2 boundary and amendment rule

Product Stage 1 closed by explicit owner authorization and immutable repository checkpoint. Start **L2 Architecture Evidence** with material architecture unknown disposition, including minimal JobSpec bridge, old Admin tenant-authorization boundary, read-only UI projections and actual host capabilities. L2 must independently review and freeze its own exact Architecture subject before Task DAG creation. Do **not** treat this Freeze Record as L2 Freeze, Task issue dispatch, code implementation or release authorization.

Any material Product scope change (dropping CJ02, broadening Maven or WSL, introducing unapproved lifecycle authority, changing tenant/security semantics, elevating OPTIONAL_GATED to guaranteed runtime observation, importing v0.6 Ingress) requires formal Product amendment/reopen and applicable independent review. A moving branch HEAD or a design spike cannot silently amend this frozen blob.
