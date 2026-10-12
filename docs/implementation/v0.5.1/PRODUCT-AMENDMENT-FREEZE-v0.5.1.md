# runx v0.5.1 — Single-Tenant Product Amendment Freeze

**STATE: PRODUCT_AMENDMENT_FREEZE=PASS (scope authority only).** This record adds an owner-directed, independently reviewed successor Product overlay. It is **NOT** L2 Freeze, security validation, implementation authorization, Task DAG authorization, or Release Qualification.

## 1. Baseline, review and successor authority

| Subject | Immutable identity |
| --- | --- |
| Original v0.5.1 Product checkpoint | `version/v0.5.1@9c5208f86fbd5ebc3eec80daa7377253c0c3295b` |
| Original Product Freeze tree | `b874a201b5a7eac265cf1d413c9f7b1e6718bc11` |
| Original frozen PRD blob | `bb7edb90a00d89c9e3302475ce16cbf1873e362b` |
| Original Product Freeze record blob | `6696c43e26ead5a517da654f1e89ca3c662178f8` |
| Product amendment Issue / reviewed PR | [#247](https://github.com/kaicreator-mm/runx/issues/247) / [#248](https://github.com/kaicreator-mm/runx/pull/248) |
| Independently reviewed PR HEAD | `67a36d67bb417a39d06cb65f6efcec7544660cbf` |
| Reviewed HEAD tree | `8cdfb3e9ee8277057e3a3bfb28c7efe8a97d3699` |
| Normative amendment | `docs/product/AMENDMENT-v0.5.1-single-tenant-r0.md` |
| Reviewed and merged amendment blob | `59ecd1a8a995633be97148e3fb619ea87c89bd7f` |
| Fresh independent Product/Security review | [PR #248 review 5477427723](https://github.com/kaicreator-mm/runx/pull/248#pullrequestreview-5477427723), `PASS_FOR_OWNER_FREEZE_DECISION` (P0=0/P1=0/P2=3) |
| Amendment integration | `version/v0.5.1@9f0300d93861d946344592e05a52a73cb0591819` (PR #248 squash merged) |

### Owner direction and freeze decision

The Product owner explicitly specified runx is **single-tenant**, gave the exact proposed #248 HEAD and requested independently reviewed Product Amendment → Product Amendment Freeze → L2, while keeping CJ02, historic compatibility and single-tenant security gates. That direction is the owner scope authorization applied by the Web controller **only after** exact-HEAD independent review yielded `PASS_FOR_OWNER_FREEZE_DECISION`. Nonblocking P2 reviewer observations are accepted for L2/Version Closure disposition, **not claimed repaired**. The original immutable Product checkpoint remains preserved.

This checkpoint ratifies **only the specific v0.5.1 scope overlay** in the reviewed amendment; all unaffected original PRD requirements, CJ02 and previously frozen v0.4/v0.5 contracts survive. If the Product owner later repudiates this interpretation, suspend downstream authorization and create a new reviewed successor, never rewrite history.

## 2. Scope delta with precedence

For v0.5.1, `AMENDMENT-v0.5.1-single-tenant-r0.md` supersedes the original PRD/Freeze clauses listed in its §2 exact replacement matrix (Overview, Workloads, Environment, Integrations, Settings, §3, CJ04/CJ08, P0 correctness, §5/§5A/D06 and original Freeze §4). All unrelated frozen Product authority retains precedence.

**ONE effective tenant per deployment.** No multitenant UI, tenant switch, multi-customer quotas/IAM/shared marketplace or full two-tenant SaaS feature campaign. Historical `tenant` fields remain for wire/schema/storage and authenticity, not new multitenant UX. Local users, viewer/operator/admin RBAC, tokens, authentication/CSRF, credentials, audit, object-state/target admission, and trusted CP service-token boundary remain mandatory.

Legacy mismatched tenant rows must fail closed and be quarantined/denied or migrated only through an explicit authenticated, authorized path. No silent retagging/default coalescing. L2 must choose a single stable deployment tenant authority and enforce it for Admin, bearer/session, API002, CP, and Job/Lease/terminal actions.

## 3. Release gate replacement — not a waiver

- Previous `#242 NON_WAIVABLE_FULL_MULTI_TENANT_RELEASE_CAMPAIGN` is **removed only as a v0.5.1-specific Product release requirement**, replaced by **`ST-SEC01` mandatory single-deployment executable security validation** defined in amendment §3. This requires positive/negative role/CSRF/token, forged identity, mismatched historical records, direct JobSpec/terminal/cancel/release, high-privilege CP isolation, no unknown→success, and denied side-effect count=0. `ST-SEC01=NOT_RUN` now; cannot be bypassed on release.
- [#242](https://github.com/kaicreator-mm/runx/issues/242) remains **OPEN as unresolved historical/source-only security risk**, not marked FIXED/PASS; any legacy multi-tenant support/deprecation or in-place upgrade needs separate documented disposition. Do not dispatch the full v0.5.1 multitenant campaign merely because this issue stays open.
- `CJ02` real Dockerfile+Context → published verified RuntimeRevision → authorized digest → Job admission → real terminal/logs remains a **non-waivable v0.5.1 Release blocker**. Research [#246](https://github.com/kaicreator-mm/runx/issues/246) is still LOCAL_AGENT_CLAIMED / E2 result NOT YET REPORTED.
- Existing performance/resource truth, six-menu UI, Environment lifecycle, backward deep links, full regression/real platform Validation, applicable Hidden Validation and release gates remain as frozen.

## 4. Reviewer P2 disposition / L2 obligations

- **P2-01 → L2 U03 required:** source of deployment-effective tenant, mismatched existing user/API-token/session, signed API002 principal, CP ingress and upgrade behavior. No client-asserted tenant override.
- **P2-02 → ST-SEC01 tests required:** legacy `/jobs` JSON and form, Job cancel, Lease release, WebSSH open/close, CP privileged service-token, direct/guessed target and ambiguous failure; no side effects before authorization.
- **P2-03 → Release documentation and negative test:** fate of existing mixed-tenant persisted data and supported old installations; do not claim old v0.4/v0.5 multitenant vulnerability fixed.

## 5. Next permitted stage

L2 controller [#244](https://github.com/kaicreator-mm/runx/issues/244) and draft [PR #245](https://github.com/kaicreator-mm/runx/pull/245) MUST explicitly rebind to this successor Product amendment checkpoint, revise U03/U09 and trusted identity/security/read boundaries, and wait for #246's real executable findings before resolving U01/U02. Independent L2 Review and separate L2 Freeze required. **TASK_DAG=NOT_AUTHORIZED; IMPLEMENTATION=NOT_AUTHORIZED; RELEASE=NOT_AUTHORIZED.**

Only once L2 Freeze has passed may Stage 2.4/2.5 Task DAG/Task Packs and local implementation dispatch begin. Product Amendment and Review are not evidence that security or CJ02 execution has passed.
