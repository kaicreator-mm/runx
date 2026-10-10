# runx v0.5.1 Product Amendment R0 — Single-Tenant Console and Bounded Security

> **STATE: REVIEW_CANDIDATE / NOT_FROZEN.** This is a proposed **successor amendment** to an existing frozen Product decision. It is not an automatic rewrite of the frozen PRD, not an approval of security risks, not an executable security PASS and not an implementation authorization.
>
> **Owner intent:** "runx 不需要多租户，是否能跳过 #242" (2026-10-10, repeated request). This establishes the Product owner's single-tenant direction; independent impacted Product/security review, precise amendment/freeze and owner disposition are still required before de-registering an explicit previously frozen release blocker.
>
> **Frozen original baseline:** `version/v0.5.1@9c5208f86fbd5ebc3eec80daa7377253c0c3295b`; tree `b874a201b5a7eac265cf1d413c9f7b1e6718bc11`. PRD `docs/product/PRD-runx-console-ui-r1.md` blob `bb7edb90a00d89c9e3302475ce16cbf1873e362b`; Product Freeze record `docs/implementation/v0.5.1/PRODUCT-FREEZE-v0.5.1.md` blob `6696c43e26ead5a517da654f1e89ca3c662178f8`. The immutable original files are **not edited**. Amendment tracking [#247](https://github.com/kaicreator-mm/runx/issues/247); old source-only finding [#242](https://github.com/kaicreator-mm/runx/issues/242); L2 controller [#244](https://github.com/kaicreator-mm/runx/issues/244) and draft [PR #245](https://github.com/kaicreator-mm/runx/pull/245).

## 1. Approved direction proposed as normative successor Product scope

runx v0.5.1 supports **one effective tenant/security domain per runx deployment**. It does not promise an independently managed multi-customer/multi-tenant SaaS, tenant provisioning/switching, per-tenant quotas, tenant IAM partitions, tenant sharing marketplace or cross-tenant publicly consumable resources.

There may be several local human users and service credentials **inside that one deployment**, retaining existing `viewer/operator/admin` roles, Admin session/API-token authentication, CSRF and audit boundaries. **Single tenant does not mean no authorization** and does not permit arbitrary client-requested tenant selection.

The runx console has **no tenant selector**. The deployment owns an internal effective-tenant identity; authenticated user actions cannot change it by form body/query/URL/header. Historical `job.tenant`, `RuntimeRevision.tenant`, `BuildSource.tenant`, `Environment.tenant`, signed API002 principal bindings and SQLite state remain for compatibility, data lineage and isolation against forged/mismatched identities. Do not delete tenant fields, silently collapse other historical rows, or rewrite v0.4/v0.5 frozen tags/contracts. L2 chooses how to handle pre-existing mismatched data: **deny/quarantine or explicit authenticated migration**, never implicitly merge.

**Same-deployment functional scopes** are permitted: a platform-wide compute/storage/network dashboard may summarize resources of this one installation when the logged-in role has permission; it is not required to manufacture separate "tenant views". Privileged terminals, Job cancellation, Lease release, credential management and destructive operations still require effective authentication/role/CSRF, server admission and verified state; UI hiding alone is insufficient.

## 2. Exact replacement matrix for frozen Product references

All changes are **scoped only to v0.5.1** and take effect **only after independent amendment review and successor Product Freeze**. Previously frozen source is retained as immutable provenance.

| Frozen original reference | Replacement intent for v0.5.1 | Unaffected invariant |
| --- | --- | --- |
| PRD §2 navigation, §2.1 Overview: "deployment/tenant" and private cross-tenant aggregate separation | One authenticated deployment resource view; no tenant selector; role-gated inventory and truthful unknown/zero | Six menus, owner source, observed-at, capability proof |
| PRD §2.2 create flow and §2.4 RuntimeRevision/Env: explicit multiple-tenant consumer isolation | One trusted effective tenant; reject forged `tenant`, mismatched historical Revision, guessed `revision_id` or unadmitted digest | Immutable OCI verification, READY/publication, JobSpec admission, Job/Env distinct identities |
| PRD §2.5 Integrations / §2.6 Settings: "tenant and roles", role+object tenant authority | Settings retains users/roles/secrets; no tenant administration UX. Server role+operation/object-state guard and CSRF still mandatory | Privileged CP service-token never browser-visible, audited write actions |
| PRD §3 invariant 2, 5, 7: cross-tenant object joins and full tenant route isolation | Single-deployment scope, role/secret/target-state authorization, and forged or legacy-foreign identity denial; no requirement for supporting two simultaneous tenant populations | Owner-backed joins, no unauthorized terminal/probe, no fabricated savings |
| PRD CJ04 | Workload→resources links within authorized deployment; no guessed foreign legacy identity, no cross-domain false join | Proven placement/runtime identity, no invented full graph |
| PRD **CJ08** | **Replace full two-tenant fixture campaign with bounded single-tenant security matrix in §3 below** | Role/CSRF/credential, CP service-boundary, failure/CAS and zero unauthorized effects |
| PRD P0 correctness and §4A CJ08 | Replace "0 cross-tenant leak" SaaS product promise with **0 unauthenticated/underprivileged sensitive effects, 0 forged active tenant admission and 0 unverified legacy identity inclusion** | Failure truth, no destructive mutation without server gate |
| PRD §5 scope, §5A owner/field matrix and D06 | Classify deployment identity/source/currentness, API token RBAC, safe fallback; old #242 comprehensive cross-tenant campaign is no longer a **v0.5.1 release-specific** gate **after amendment acceptance** | Data provenance, correct source, nonfabricated platform metrics |
| Original Product Freeze §4 `#242 NON_WAIVABLE_MULTI_TENANT_RELEASE_BLOCKER` | **Supersede only for v0.5.1** with mandatory **single-tenant deployment security validation gate ST-SEC01** | **CJ02 Dockerfile→real Job remains a non-waivable P0 release blocker**; all other applicable release tests remain |

This is a **Product amendment overlay**: when ratified, the overlay controls exactly these single-tenant scope clauses; the original PRD/freeze remains authoritative everywhere else. No implementation task may broaden this into removal of foundational API002/CP authorization.

## 3. Replacement mandatory release gate ST-SEC01 (not a waiver)

| Case | Required executed negative/positive evidence before v0.5.1 Release |
| --- | --- |
| Deployment tenant identity | Single effective tenant selected by trusted configuration; no unauthenticated/user-body/query/header override; mismatch rejected rather than switching tenant |
| Authentication | Anonymous and bad bearer/session credentials cannot view protected API/Console or cause mutation; normal valid user remains functional |
| Role and API Token | Viewer read-only; operator cannot perform admin-only Settings/credential changes; admin explicitly authorized; token role does not escalate via endpoint aliases |
| CSRF | Cookie-backed state-changing POST without/mismatched CSRF denied; authorized same-role POST with correct CSRF accepted |
| Job cancel / Lease release | Unauthorized roles, malformed or unknown object IDs and disallowed object state result in **zero CP side effects**; authorized operator positive controls work exactly once |
| SSH/WebSSH terminal | Authorization and current Lease/terminal policy verified before opening/closing; no arbitrary untrusted host/IP or exposed secret. Existing source risk means a focused probe-and-spy test is required |
| CP service token | CP admin credential is never exposed to browser/logs; public CP mutation surface cannot be called without its credential; Admin→CP operations must honor local validated role/action |
| Legacy foreign tenant row | An intentionally mismatched historical Job/Lease/Env/Revision fixture cannot be selected as an active local object, submitted into JobSpec, or gain privileged side effects without an explicit approved migration path |
| Build→Revision→Job (CJ02) | Missing/ambiguous/failed/foreign Revision or user-provided digest rejected without real Job; immutable publication verification and idempotent submit required; actual terminal/log validation separately mandatory |
| Degraded CP / ambiguity | CP outage is unavailable, not empty/healthy; uncertain submission never labelled Complete or repeated with new idempotency identity |

ST-SEC01 does **not** require implementing a second tenant's accounts, UI selectors, quotas or generalized A/B multitenant authorization pathways. It does still demand an intentionally malformed/foreign historical fixture to prove fail-closed behavior of existing compatibility fields. It does not claim the actual tests have run.

## 4. #242 disposition and compatibility

[#242](https://github.com/kaicreator-mm/runx/issues/242) is a historical source-only P1 concern that the legacy Admin claims cross-tenant safety while some routes may operate through global CP privileged credentials. Since that concern predates v0.5.1, it is **not safe or accurate** to close #242 as `FIXED` or `SECURITY_PASS` without proof.

**After this amendment is independently reviewed and the successor Product Freeze is authorized**, de-scope the *full multi-tenant* #242 campaign from **v0.5.1 release scope**. Keep #242 explicitly archived/retained as a **legacy multi-tenant compatibility/support-risk** issue (or close `not_planned` only if the old supported behavior is formally deprecated and documented, and separately review the security implications). Move retained single-tenant operation checks to ST-SEC01 in the v0.5.1 stage/release planning artifacts, without creating another broad multi-tenant implementation epic.

Until successor freeze, #242 is formally still an old frozen Product release dependency but **its local full two-tenant execution dispatch is HOLD**. No new v0.5.1 multi-tenant implementation should be started based solely on this pending amendment.

## 5. L2 / CJ02 interaction

- #244 and PR #245 must not finalize their current `U03`/ `U09` as if multiple simultaneous tenants were a new v0.5.1 functional requirement while #247 is pending. The revised L2 needs a single effective deployment identity, secure admin/CP transport, local role/admission gates and fail-closed mismatch handling.
- Existing `RuntimeRevisionService.projectForJob`, `projectRuntimeRevision`, signed API002 and `JobSpec(runtime.image,digest)` are compatibility-aware, so their tenant fields remain. No direct browser-provided digest/foreign revision or `READY` bypass becomes permitted.
- **#246** real-component U01 architecture experiment remains required (or equivalent exact-source evidence) because Job submission/idempotency/reference-retention safety is a separate concern; only drop unnecessary full A/B multi-customer feature validation, not a security/identity negative.
- L2 Freeze, Task DAG, actual implementation and v0.5.1 release remain separately gated. All other Product Freeze R1 P0 items and exclusions remain unchanged.

## 6. Independent review and owner authorization gate

A genuinely independent reviewer must inspect this amendment's **exact HEAD, tree, file blob** and original Product Freeze subject, test whether single-tenant installation can be enforced at existing Admin/API002/CP boundaries without violating old contract promises, and adjudicate the ST-SEC01 matrix against #242's actual risk. Specifically check whether legacy foreign-row denial and token/terminal/CP assertions are implementable with available data, and whether revised CJ08 is adequate.

Reviewer terminal: `AMENDMENT_REVIEW=PASS_FOR_OWNER_FREEZE_DECISION | CHANGES_REQUIRED | BLOCKED`, with P0/P1/P2 findings and counterexamples. A review PASS is not itself owner Freeze authorization.

Product owner then explicitly ratifies the **exact reviewed successor Product scope and the replacement of the v0.5.1 #242 release requirement with ST-SEC01** (or holds it). Only after that decision should an immutable `PRODUCT-AMENDMENT-FREEZE-v0.5.1.md` checkpoint be placed on `version/v0.5.1`, and L2 rebind exact Product authority.

**Current terminal:** `AMENDMENT=REVIEW_CANDIDATE`, `ORIGINAL_PRODUCT_FREEZE=STILL_BINDING`, `#242=OPEN/HOLD_FULL_MULTITENANT_CAMPAIGN`, `CJ02=MANDATORY`, `ST-SEC01=PROPOSED`, `L2_FREEZE=NO`.
