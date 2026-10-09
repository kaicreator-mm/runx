# runx v0.5.1 — Product Freeze Readiness / Owner Decision Candidate

**Record status: FREEZE_CANDIDATE_ONLY — NOT A PRODUCT FREEZE.** No L2 authorization, implementation merge authorization, version closure, tag or release follows from this document.

This is the **distinct Product-owner decision handoff** following the user-approved six-menu HTML Demo, version designation `v0.5.1`, two Fresh reviews of #241 and added inspectable evidence. The reviewer terminal `UI_PRD_R1_REVIEW=PASS_FOR_OWNER_FREEZE_DECISION` is NOT an owner signature and did not execute runtime tests.

## 1. Exact authority inputs

- Source baseline: `main@d0e4dc6aa364b75a2ca9c87c5ec1b204a07fe2d6`, tree `34361a9d45540412fbd4e57a5b04baa01ea3acd3`.
- Version branch: `version/v0.5.1`, initially the same baseline; unrelated v0.6 Service/Ingress #152 is not imported.
- Product evidence: [#239](https://github.com/kaicreator-mm/runx/issues/239), owner-selected six primary menus and two Environment children.
- Product PRD: [`docs/product/PRD-runx-console-ui-r1.md`](../../product/PRD-runx-console-ui-r1.md). Its initial Fresh independent reviewed blob was `2998f11a9abd752e4a4e131f4bb268f8a0839f3d` at PR #243 head `291de1d26b7d388cfc475c7bdc8ae405cf383a9e`, tree `a381066cf8ae61f02289031a9e5460f38495b988`; **subsequent evidence-provenance editorial correction generated blob `bb7edb90a00d89c9e3302475ce16cbf1873e362b` at commit `edde73e3dc63415a0e35e9dd3438b045af19180c`; bounded independent currentness check required.**
- Independent R0 #241@6083452037: 3 P1+3 P2 CHANGES_REQUIRED, all P1 author-remediated.
- Independent R1 #241@6084880494: `PASS_FOR_OWNER_FREEZE_DECISION`, P1-01/02/03 CLOSED; P2-01 PARTIAL, P2-02 OPEN (at review time), P2-03 CLOSED, NEW_P0=0, NEW_P1=0; R1 does not authorize Freeze.
- Original owner-approved HTML: SHA-256 `230efdda858e9b4033a9903f5b974c61e7ced86e9651d43545250b39442d6429`, now committed byte-identical at [`docs/product/prototypes/runx-console-v0.5.1-demo.html`](../../product/prototypes/runx-console-v0.5.1-demo.html), Git blob `e9ee99fc199048355dc1c6fd3bc1da6b82546a48`. Source and synthetic replay [evidence](../../product/evidence/v0.5.1-demo-replay.md) are inspectable; no actual user productivity metrics measured.
- Field-level source E3 [matrix](../../product/evidence/v0.5.1-console-field-source-matrix.md): source provenance available, executable host proof and many read APIs remain UNKNOWN/GAP. This is NOT a full deployed-state certification.

## 2. Product Scope proposed for v0.5.1 Freeze

**Six primary menus:** 概览 / 负载 / 资源 / 环境 / 集成 / 设置.

- 负载 → 负载列表 / 创建负载 / 执行记录.
- 资源 → 计算 / 存储 / 网络; **网关** is a Network subview, not seventh top-level service.
- 环境 → 运行环境 (instances + immutable RuntimeRevision tabs) / 依赖与缓存 (dependency registries + cache + policy/stats tabs).
- 集成 → 接入 (existing cloud/fixed pool; unsupported WSL/Termux/generic SSH-host adapter candidates informational only) / 接出 (existing Woodpecker/CI caller).
- 设置 → 系统配置 / 用户与权限 / 审计与诊断.

**P0 delivery truth:** resource/currentness/error/tenant scoped projections using existing authoritative CP/API002 where possible; Dockerfile+Context → immutable published Revision → **real authorized one-off Job** and separately persistent Environment lifecycle as required critical journeys; owner-backed Job/Lease/Worker links; existing cloud/CI exposure only when configured; unsupported/data-missing shown as unavailable/unknown not green/zero. Job and Environment state machines, Checkpoint semantics, network gate and storage ownership remain those of existing services.

**Explicitly not included**: Maven/Gradle shared cache implementation, new WSL/Termux/SSH-host execution adapter, new cloud Provider family, generalized Service/Ingress or Cloudflare Tunnel (#152/v0.6), universal storage total/live reuse metrics without APIs, reimplementing Dockerfile/pkg resolver/Job/Environment authority, speculative mirror/prefetch, IDE rewrite.

## 3. Owner decisions REQUIRED before Freeze (not authorized by this record)

| Owner decision | Recommended disposition | Consequences/gates |
| --- | --- | --- |
| P2-01: source-only E3 matrix still lacks deployed per-tenant/host wiring and some field DTOs | **ACCEPT BOUNDED UNKNOWN FOR PRODUCT FREEZE ONLY**; no fake green/metrics. Assign actual interface, tenant and host currentness to L2 plus Version Closure/real-host evidence before enabling affected UI controls | Must not demote mandatory CJ02, authorization, safe false-negative/degraded UI, or future runtime qualification |
| P2-02: artifact not previously in repo and no objective usability improvement baseline | **TAKE NEW INSPECTABLE SOURCE/SYNTHETIC REPLAY** as evidence for owner's approved IA; explicitly accept no measured UX gain yet; do NOT claim real-user test PASS or performance percentage | Reviewer may rehash/replay repository artifact; UX evidence can remain qualitatively user-accepted until real operator trial during implementation validation |
| #242 legacy Admin tenant authorization SOURCE-P1 hypothesis | **Keep independent release blocker until local negative tests and fix (if reproduced)**. Do not require closing this code defect before freezing the Product requirement | No multi-tenant release qualification without target-object authorization tests/pass |
| CJ02 Dockerfile→real Job | **NON-WAIVABLE v0.5.1 RELEASE BLOCKER** (owner-selected Demo) | L2 must design minimal tenant-safe RuntimeRevision→JobSpec(image,digest) binding, implement, real-host execute with terminal/log evidence |
| R1 editorial evidence-currentness successor | Require **bounded Fresh review/currentness** on successor PR #243 HEAD/PRD blob + added evidence files | A prior exact-SHA review cannot automatically transfer to a mutated PR head |
| v0.4/v0.5 freeze preservation / v0.6 separation | ACCEPT CURRENT R1 limits | v0.5.1 does not rewrite already frozen Release authority or absorb Service/Ingress work |

The above recommendations are **not signed Product-owner dispositions**. UI prototype acceptance and version naming did not themselves specifically waive or accept unresolved E2/E3 evidence risks.

## 4. ADS stage transition gate

`PRODUCT_FREEZE_READY_TO_DECIDE` requires:
1. current exact PR head and PRD blob pinned with independent currentness confirmation;
2. Product owner explicitly chooses ACCEPT bounded P2-01/P2-02 unknowns versus HOLD until fully closed; no automatic escalation of UNKNOWN to VERIFIED;
3. Product owner approves this exact P0/non-goal/release-blocker/critical-journey scope;
4. Product Freeze Record and version branch stable checkpoint constructed per ADS Stage 1; only **then** `L2_AUTHORIZED=YES`, after which L2 can examine API ownership/DTOs and produce Task DAG.
5. Actual Version Closure/HV/full regression/security validation **later**, not conflated with Product Freeze.

Current terminal: `PRODUCT_FREEZE=NO`, `L2=NOT_AUTHORIZED`, `UI_IMPL=NOT_AUTHORIZED`, `TAG=NO`, `MERGE=FORBIDDEN`. PR #243 remains Draft for Product-owner decision, not an implementation PR.
