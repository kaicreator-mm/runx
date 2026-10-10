# runx v0.5.1 — Console UI L2 Architecture Evidence R1 (amendment-bound; U01 pending)

> **STATUS: L2_R1_SOURCE_CANDIDATE / NOT_FROZEN / U01_E2_PENDING.** This is source-backed architecture proposal, **not** Product amendment, approved public API contract, Task DAG, implementation authority or real-host evidence. Owned by [#244](https://github.com/kaicreator-mm/runx/issues/244). All component and public API changes marked **PROPOSED** require architecture decisions and appropriate independent review before L2 Freeze.
>
> **Original scope baseline (unchanged provenance):** exact Frozen Product checkpoint `version/v0.5.1@9c5208f86fbd5ebc3eec80daa7377253c0c3295b`, tree `b874a201b5a7eac265cf1d413c9f7b1e6718bc11`, PRD blob `bb7edb90a00d89c9e3302475ce16cbf1873e362b`; Freeze record `docs/implementation/v0.5.1/PRODUCT-FREEZE-v0.5.1.md` blob `6696c43e26ead5a517da654f1e89ca3c662178f8`; ADS `4.0.0@88aa35a6ac6ceec859c7c1d9114828873842c0c5`. Initial source readings are on this commit. Recheck exact refs before any freeze.
>
> **Successor Product authority (current):** `version/v0.5.1@eecb1d7229d7be6308ca165f1468ec8adebbb48c` tree `5f360e73d9bcfc95e0e39db166f19a68f96decce`, Product Amendment Freeze `docs/implementation/v0.5.1/PRODUCT-AMENDMENT-FREEZE-v0.5.1.md` blob `8e3404e20950bd4eddd11e365feb8cab5d663320`, normative amendment blob `59ecd1a8a995633be97148e3fb619ea87c89bd7f`. Only enumerated single-tenant scope clauses supersede the original Product record. Independent Product review is [#248 review 5477427723](https://github.com/kaicreator-mm/runx/pull/248#pullrequestreview-5477427723). This R1 architecture document remains a **non-frozen** candidate while #246 U01 real-component experiment is pending.
>
> **Review roots:** [#239](https://github.com/kaicreator-mm/runx/issues/239) Frozen L1; [#241](https://github.com/kaicreator-mm/runx/issues/241) independent product review; [#242](https://github.com/kaicreator-mm/runx/issues/242) unresolved historical source-only security finding; for v0.5.1 full two-tenant gate superseded by ST-SEC01. Real execution for v0.5.1 CJ01–CJ09 = NOT_RUN.

## 1. Architecture drivers and adopted invariants

A1. **Reuse-first, SSR-first.** The existing Fastify Admin server and API002 application gateway are the human Console projection and existing security/authentication entrypoints. Do not introduce SPA/React dependency, a separate permanent Console controller or duplicate Job/Environment state owner merely for navigation.

A2. **Exactly six primary menus:** 概览 / 负载 / 资源 / 环境 / 集成 / 设置. Resources second level 计算 / 存储 / 网络 (网关 under 网络), Environment second level 运行环境 / 依赖与缓存, Integration second level 接入 / 接出. Subpages, internal tabs and deep links may coexist with old routes; navigation does not rename or change wire contracts.

A3. **One owning state per object.** CP Job API owns JobSpec, Job state, retries, placement, logs, artifacts. Application/API002 + Environment domain owns persistent Environment/Build/RuntimeRevision/Checkpoint/Operation. Storage owns durable physical artifacts; Network owns policy and measured traffic; v0.5 immutable reuse is optional acceleration, not correctness. UI is a task-oriented projection, not a new Scheduler, artifact repository, package resolver, runtime control authority or lifecycle.

A4. **Single deployment-effective tenant, signed principal & target-object scope.** All Admin session/token identities and API002 principal assertions must match one trusted deployment tenant (legacy mismatches fail closed). Role/CSRF/state/target admission is checked before privileged CP calls, terminal/probe, mutation or cross-domain joins. CP `CpClient` uses a shared admin service token, NOT an end-user tenant assertion. API002 has separately signed tenant/subject assertions; no claim can bypass this through UI links, user-submitted tenant, mutable revision detail or JSON form.

A5. **Truth and currentness.** Every displayed sensitive datum has owner, deployment/policy scope, observation timestamp, actual host composition/capability, `known|unavailable|unauthorized|unknown` and source. No implicit global totals; null/failed probes cannot be measured zero/healthy. P2-01/P2-02 Product acceptance did not authorize fake runtime data.

A6. **Frozen security/retry/lifecycle**: existing CSRF, permission, RuntimeRevision immutable manifest identity, Environment generation/state-version/CAS, Save/Release/Resume ambiguity fencing, Job side-effects and Spot policy must be preserved exactly.

## 2. Current architecture and recommended location of changes

```text
Browser (six-menu SSR Console + bounded JS progressive enhancement)
   |
   | session or API token; CSRF for session mutations
   v
packages/admin/src/server.ts and existing ui/* views
   |--------------------------------------------|
   | (i) legacy CpClient (global CP service token)     |
   |     -> CP /v1/jobs, /v1/leases, /v1/pool/nodes    |
   |     -> server MUST verify viewer/operator target   |
   |                                                    |
   | (ii) signed Application API002 (principal/tenant) |
   |      -> /api/v1/builds/context, /builds,          |
   |         /runtime-revisions/:id, /environments     |
   |      -> CP ApplicationGateway -> Revision/Env svc |
   |--------------------------------------------|
   |
   | PROPOSED bounded server-side compose for CJ02:
   |  Auth → authoritative Revision detail → READY/verified/scope
   |    → trusted projection(image,digest) → bind existing JobSpec
   |    → CP submitJob → authoritative Job/status/log details
   |
packages/cli/src/compose.ts remains composition root
```

**Confirmed source seams on frozen base:** `packages/admin/src/server.ts:500–533` auth/CSRF/tenantFilter; `server.ts:935–985` legacy Job POST currently injects placeholder digest for non-JSON form, which CANNOT satisfy CJ02; `packages/admin/src/cp-client.ts:20–99` service-admin Bearer; `packages/control-plane/src/api.ts:123–171` legacy Job submit/get/log; `packages/admin/src/application-api.ts:562–632` signed API002 routes; `packages/admin/src/ui/environment-pages.ts:575–715` actual Context upload, Build, Revision poll, Environment create; `packages/control-plane/src/application-gateway.ts:270–318,890–933,1500–1599` build status and authorization; `packages/cli/src/compose.ts:235–313` Composition and disabled capability reporting.

### 2.1 No duplicate wire authority

- Keep `JobSpecSchema` and `RuntimeRefSchema` as existing contracts (Job spec `runtime.image: string` plus `runtime.digest: OciDigest`, `packages/contracts/src/job.ts:27–43`, `runtime.ts:18–23`).
- RuntimeRevision persisted definition is **different** from legacy consumer RuntimeRef and NodeImage. `packages/contracts/src/runtime-revision.ts:322–410` has `repository`, `manifest_digest`, `manifest_media_type`, `state`, `publication.complete`, `publication.platform_verified`, tenant/visibility and provenance.
- Existing pure `projectRuntimeRevision(record, requester_tenant)` at `runtime-revision.ts:550–556` projects a digest-ref after an authorization check, and `RuntimeRevisionService.projectForJob` at `control-plane/src/runtime-revisions.ts:636–639` composes its own read/projection. **CRITICAL:** pure projection alone does not check `state=READY`, `publication.complete`, `publication.platform_verified`, nor the running Job's requested platform; `getRevision` at `runtime-revisions.ts:624–629` enforces per-tenant visibility but does not implement the full product promise of cross-tenant shareability. An L2 trusted admission guard or compatible service seam is required; do not equate a valid-looking sha256 string with published verified runtime authorization.
- Existing `RuntimeRevisionService.addConsumerReference` / `removeConsumerReference` in `runtime-revisions.ts:653–679` manages consumer references and conservative purge safety. It is not by itself proof of atomic Job submit/reference-retention across two stores. This is one material architecture UNKNOWN.

## 3. CJ02 real Dockerfile→Job: minimal trusted orchestration candidate

### 3.1 Proposed flow (NOT YET APPROVED AS IMPLEMENTATION)

1. Authenticated operator supplies build context + safe Dockerfile path; the existing CTX1 upload endpoint derives tenant and immutable context_ref/hash from verified identity (Admin `application-api.ts:616–620`, CP Gateway `application-gateway.ts:1423–1505`).
2. Existing Build API creates idempotent build request; source tenant and uploaded_by do NOT come from unchecked user fields. Poll `GET /api/v1/builds/:operationId` through typed operation. Never infer READY from a successful POST or ambiguous publication; the existing build status response contains RuntimeRevision only if operation READY.
3. Resolve published **tenant-authorized** Revision from trusted server-side read (not posted by browser as repository/digest); require `state=READY`, `publication.complete=true`, `publication.platform_verified=true`, valid manifest/index media type and platform compatibility. Reject missing, partial, failed, ambiguous, foreign tenant, revoked/unreachable identity. Define exact check authority to prevent frontend presentation from becoming admission.
4. Use existing safe `RuntimeRef` projection (`image=repository`, `digest=manifest_digest`), not config image ID, mutable tag, arbitrary build output or a locally generated checksum. Bind to complete `JobSpec` with server-authorized tenant, idempotency key, side-effect declaration, timeout/compute/network/storage limits; CP owns final JobSpec schema and admission.
5. Submit via existing CP Job API. A returned `201 created`/`200 replay` is only accepted/idempotent admission, **not terminal completion**. Query actual Job GET/logs/evidence until terminal; partial/failed CP read cannot become success, and no automatic retry of external side effects.
6. Preserve exact Revision→Job consumer reference/lifecycle until Job no longer requires runtime materialization. Reference acquisition, submit, retry, cancel and purge/cold-worker retrieval ordering need proof; do not allow purge race or a permanently leaked reference on rejected Job.
7. The user can choose persistent Environment instead: call existing Environment Create with `revision_id`, then inspect operation status via API002 and Save/Resume/Checkpoint semantics. A raw unadmitted prebuilt image@digest is **NOT** a substitute for revision_id and remains unsupported.

### 3.2 Proposed UI-server contract boundary (candidate, not public frozen contract)

Prefer a bounded internal handler under existing Admin create workload page, either direct SSR POST or a narrowly scoped JSON endpoint. Inputs: `revision_id` (or build operation ID resolved to a Revision), allowed command, compute, timeout, network class, idempotency token. **Never** accept browser-provided `tenant`, `manifest_digest`, `repository`, `state` or `publication.complete` as authority. Server reads current authorized Revision and constructs `JobSpec`, then submits using privileged CP Client. Output: typed accepted Job identity or denied/conflict/unknown/failure. Avoid introducing a general broker API, a new runtime registry or a new Job model.

Open design choice D-CJ02-A: keep the protected server-side composition within Admin, or move minimal tenant-checked `Revision→JobSpec` binding to CP where the revision store and Job store can coordinate object/reference ownership. Both are viable *candidates* until atomic reference/purge and principal-propagation behavior is proved; choose by evidence, not UI convenience. External public API additions are **not implicitly approved** by this R0.

### 3.3 Failure/negative matrix (actual v0.5.1 tests REQUIRED later)

| Case | Required behavior |
| --- | --- |
| Context upload missing/foreign/traversal/symlink or unsupported build secret | No build side effect or external secret disclosure; typed invalid/forbidden |
| Build request accepted but PUBLISHING/PUBLICATION_AMBIGUOUS | No Job submitted; poll/explain uncertainty; same operation identity |
| Foreign/guessed `revision_id`, `BUILDING` or `FAILED` Revision | No JobSpec submitted, no CP mutation, non-disclosing authorization failure |
| `READY` row without verified manifest/platform/fingerprint or mismatched architecture | Reject, no `JobSpec` emission |
| Browser sends its own digest, tag, tenant or elevated options | Ignore or fail closed; never trust fields to override authenticated/immutable owner facts |
| Job submit transport timeout after server possibly accepted | Do not repeat with new idempotency identity; resolve by existing owner/lookup and preserve ambiguous state |
| Job accepted then Revision reference persistence fails | Either prove atomic/compensated association or conservatively retain safe reference; NEVER free in-use OCI |
| CP Job terminal state vs UI accepted POST | Only real terminal GET + logs/placement evidence counts as CJ02 PASS |
| Legacy mismatched Job/Lease/Instance ID or underprivileged role | No terminal/probe/details/privileged CP action; ST-SEC01 targeted negatives (historical #242 remains OPEN) |
| Job external side_effects, interruption | Preserve existing Spot auto-retry prohibition and scheduler Job state machine |

## 4. Read/query and resource/Environment projection architecture

**Minimum route matrix and fallback** (UI menu visibility is not endpoint capability proof):

| Page / owner | Existing read/mutation | v0.5.1 L2 candidate | Currentness/deny behavior |
| --- | --- | --- | --- |
| 概览 | Admin `/` Jobs, CP Nodes/Leases, API002 Environments | Scoped disjoint snapshots with timestamps/known flags; no false zero after CP failure; tenant leased inventory policy explicit | Missing CP/Env read = UNAVAILABLE; no unverified mixed-deployment identity aggregate |
| 负载 | `/jobs`, `/jobs/new`, `/jobs/:id`, CP `/v1/jobs` | New workflow facade from already-published Revision to authorized Job, reuse existing logs/details; preserve deep links | Admission distinct from terminal; trusted tenant |
| 资源→计算 | CP `/v1/pool/nodes`, `/v1/leases`, old images/instances | Resource capacity/lease/Worker read projection, with scope + precision + estimated vs actual cost | Unknown placement/price ≠ 0, no unauthorized instance probe |
| 资源→存储 | local FS `/storage`, CP Job ArtifactRef, Environment Checkpoint | Label local FS subtree separately from authoritative artifacts/Checkpoint, no global OSS/cache total unless actually observed | `null` size or missing backend = UNKNOWN |
| 资源→网络 (Gateway) | existing policy/network gate, Admin `/network` | Remove/replace deployment-specific hardcoded claims, repair rejected-fetch liveness; only show live gateway when configured/observed | Probe timeout/rejection = UNREACHABLE, never healthy |
| 环境→运行环境 | API002 Env list/detail/lifecycle + Revision detail-by-ID | Instance and immutable version in internal tabs, no separate lifecycle; optional browse/list API subject to safe scope | No unverified arbitrary OCI import |
| 环境→依赖与缓存 | v0.5 composed Reuse OCI/npm/PyPI optional sources | Dependency source/usage plus NOT_CONFIGURED; live hit/origin/bytes only with existing authorized read API | Maven/Gradle disabled future label |
| 集成→接入 | cli Provider registry (Aliyun/Tencent/fixed) | Code-vs-configured-vs-verified separate, typed inbound categories; no new adapter engines | WSL/SSH-host/Termux NOT_SUPPORTED |
| 集成→接出 | existing Woodpecker lease/scaler | Read-only CI caller/lease mapping; admin-only configuration where already allowed | CI workflow owner remains Woodpecker |
| 设置 | Auth/roles/credentials/audit | Preserve restricted controls and audit, diagnostics moved here | No secret echoes |

**Projection shape, conceptual only:** `{object_id, owner_domain, deployment_scope, owner_state, observed_at?, assurance?, value?, status:'known|unknown|unavailable|denied'}`. This is **not** a new canonical DTO or persisted state model. Avoid deriving “global status” as a conjunction across multiple non-atomic calls.

## 5. Single-tenant deployment identity, legacy data and privileged actions — successor Product scope

**Normative Product authority:** original PRD blob `bb7edb90...` **plus** frozen amendment `docs/product/AMENDMENT-v0.5.1-single-tenant-r0.md` blob `59ecd1a8...`; successor checkpoint `version/v0.5.1@eecb1d7229d7be6308ca165f1468ec8adebbb48c`, freeze record blob `8e3404e20950bd4eddd11e365feb8cab5d663320`. #248 fresh Product/Security Review `PASS_FOR_OWNER_FREEZE_DECISION`, P2×3 transferred here. No longer design a multi-customer tenant control plane or tenant selector. **ST-SEC01 remains mandatory and NOT_RUN.**

### 5.1 One effective tenant across ingress, identity, persistence and Job admission

- Current source `packages/admin/src/server.ts:122–147` has Admin CP credential and API002 assertion secret, **not** a dedicated canonical effective-deployment-tenant configuration; `users.ts:122–128,247–269` persists user/token tenant fields; `application-api.ts:119–151` signs identities derived from these stored fields. Simply deleting the UI tenant selector cannot enforce the Product invariant. The L2 owner must choose a stable, trusted effective tenant source, and admission behavior that rejects principal/config mismatch rather than auto-retagging old data. Decision U03-A remains **UNRESOLVED_FOR_FREEZE** until exact config/persistence source and all ingress surfaces are named.
- Existing `server.ts:935–985` accepts raw JSON JobSpec from the browser; form mode for Admin may accept `body.tenant` and **emits placeholder digest**. Both paths must be governed by the same one-effective-tenant guard, with JobSpec fields verified and bound server-side for CJ02. Raw JSON is a legacy capability compatibility issue, not authority to forge a Revision's published OCI provenance.
- API002 signed user/token principal and CP privileged transport are distinct trust boundaries. The CP admin token is a **service** credential, never an inherited browser admin role. A server-side Admin facade must enforce authorization before privileged CP side effects. No second Job/Environment authority; CP remains Job and Lease owner and API002 remains Environment/Revision owner.
- User-entered tenant in a POST/query/header, persisted foreign tenant user/token or a mismatched historical Job/Lease/Environment/Revision must not redefine deployment identity. On upgrade, deny/quarantine or authorized explicit migration; identify default policy and tests **before L2 Freeze** (U03-B). Do not invent a canonical Lease owner field; prove ownership via actual CP DTO/authoritative lookup.

### 5.2 Existing Admin attack/negative surface and required ST-SEC01 coverage

| Real source and route | Authority / risk | Required architecture/test behavior |
| --- | --- | --- |
| `server.ts:500–533` `authFrom/requireRole/tenantFilter` | session/API-token role and CSRF but no deployment-effective tenant gate; admin `tenantFilter=undefined` | Derive trusted effective tenant once, deny mismatched authenticated principal, enforce role on actions |
| `server.ts:935–985` POST `/jobs` JSON/form | caller-controlled JobSpec and/or tenant; placeholder image digest in form | reject forged tenant/digest and guarantee CJ02 trusted Revision READY+publication before Job submit; keep old deep links where safe |
| `server.ts:1056–1068` POST Job cancel | CP privileged cancellation without current target-state/identity guard | zero CP action for unauthorized, stale, unknown/mismatched target; authorized same-deployment positive |
| `server.ts:1139–1166` POST WebSSH open/close | CP global Lease list, outage caught as empty, terminal open before proved identity | resolve deployment-scoped Lease state/role before open/close; unavailable is not empty; no arbitrary URL/host mutation |
| `server.ts:1283–1295` POST Lease release | privileged CP mutation on route ID | deny malformed/unknown/legacy-mismatched IDs and disallowed states before CP action; idempotency preserved |
| `server.ts:1171–1220` Instance details and provider probe | potential sensitive probe before object-identity admission | verify allowed target/deployment identity before provider probe; otherwise no side effect |
| `server.ts:1770–1815` Network | hardcoded old IPs and proxy `fetch().catch(undefined)` then elapsed-time success | source-backed deployment topology/probe; rejected probe -> UNREACHABLE; avoid false online |
| `server.ts:1818–1870` Storage | fixed local `/var/lib/ecf/storage` walk | show explicit local-only inventory, never claim global OSS/reuse durable totals |

The actual L2 decision must assign the check to a concrete existing API/server boundary and address direct API calls, role, CSRF, API tokens, history/migration and unavailable target identity. **This table is source inspection only**, no executed ST-SEC01 result. #242 remains OPEN but full two-tenant feature campaign is not v0.5.1 release scope.

### 5.3 Additional trust-boundary conflicts found in R1 preflight (critical before L2 Freeze)

**U10 — Direct legacy CP ingress is not an Admin user-authenticated API.** Existing `packages/control-plane/src/api.ts:112–171` protects `POST /v1/jobs` and `POST /v1/jobs/:id/cancel` via `requireAdmin` **only if** `config.adminToken` is configured. `GET /v1/jobs`, `GET /v1/jobs/:id`, `GET /v1/jobs/:id/logs`, `GET /v1/leases` (and associated evidence/artifacts) are not subject to this Admin login check in that source; CP is a distinct legacy trust boundary. `packages/cli/src/config.ts:60–63` defaults CP listener to loopback, but that default is **not proof** all deployments are inaccessible externally. Required L2 resolution: declare whether CP is private/trusted-network only in the supported v0.5.1 deployment and prove ingress containment, or add narrowly scoped compatible security admission for sensitive CP reads/mutations; v0.5.1 Console RBAC cannot claim it protects a directly exposed CP API. Non-production dev-mode can be handled separately if explicit and documented. Do not silently break frozen v0.4/v0.5 wire formats or mistake `adminToken` optionality for secure production defaults.

**U11 — API002 has a legacy admin cross-tenant override.** `packages/admin/src/application-api.ts:377–455` `requestedCrossTenant` reads `?tenant=` and `audit_reason`; `authorizeAndPrepare` calls `deriveApplicationTenant` and permits an audited admin selection under original v0.4 Product semantics. For single-tenant v0.5.1 **the Console ingress must reject an override that differs from the configured effective deployment identity, even for admin**, while maintaining existing signed assertion shape and historic stored tenant fields. Merely removing tenant UI controls is insufficient. Decide whether to retain historic API002 mechanics behind a new one-deployment enforcement guard or to narrow permitted selection without changing wire contracts; test direct query, API-token and session variants.

**Candidate minimal authority design (architecture planning, not an implementation patch):** have `packages/cli` composition choose a stable `effectiveTenant` for the installation (fresh default can match historical `default`, older single-value installs require explicit safe selection); inject the same value into Admin and CP through existing configuration wiring. Reject any mismatched user/token identity before signing or invoking, any Admin/API002 tenant-switch request, and any caller-provided JobSpec tenant that differs from the deployment identity. Keep normal CP Job/Lease, API002 Build/Environment/Revision and Admin SSR owners as they are. Migration of mixed historical rows is explicit and fail-closed. The **exact config fields, security profile (dev vs deployed), CP direct endpoint policy and compatibility impact require L2 independent review**; no new generalized identity subsystem or second lifecycle is approved.

## 6. Integration, compatibility and validation strategy

- **UI:** progressive SSR, contextual links and modest JS, keyboard navigation, 390px/desktop responsive, old URL redirects/backward-compatible deep links; no required new frontend framework. Verify no invented sample production status.
- **Backend:** existing API002 and CP action owners, authenticated Admin facade only for missing bounded joins; no route reuse that bypasses canonical authorization or audit.
- **Failure truth:** current and stale state, operation accepted vs complete, unavailable vs empty, insufficient rights vs unknown, estimated vs measured cost/savings; never show proxy “online” on swallowed failed fetch.
- **Checks at Task and Version Closure:** typecheck/unit/integration, real hosted Dockerfile+Context → RuntimeRevision → Job terminal, persistent Environment lifecycle including save/retention/resume, ST-SEC01 single-deployment security negative/positive, Woodpecker/fixed-pool, OSS/FS and network real tuples where required, SSR browser desktop/mobile. Do not claim these were executed by creating this document.

## 7. Material Architecture UNKNOWN ledger (Stage 2.1)

| ID / material unknown | Disposition R0 | L2 evidence needed / freeze effect |
| --- | --- | --- |
| **U01 — RuntimeRevision→JobSpec authorization + consumer reference safety across legacy Job/Revision stores** | **EXECUTABLE_DEMO_REQUIRED** unless proven exact equivalent tests exist | Real Revision service/persistence and actual Job submission semantics; negative READY/publication/tenant/ref-race/idempotent retry evidence. Can change safe contract and purge semantics. Blocks L2 Freeze on adopted CJ02 architecture until disposed. Falsifiable demo; no extra feature implementation |
| **U02 — where to bind identity, Admin facade vs CP service** | BLOCKED on U01 safety evidence + source threat model | Choose one trusted owner and bounded interface; must preserve signed principal and not introduce dual Job authority |
| **U03 — single effective deployment identity and legacy mismatched data / Admin privileged target admission** | **L2_CONTRACT_DECISION_REQUIRED**; ST-SEC01 mandatory real validation later; no new multitenant research lane | Choose canonical deployment identity, reject persisted user/token or CP object mismatches before read/probe/mutation, specify deterministic upgrade handling and audit; no security PASS before actual ST-SEC01 |
| **U04 — RuntimeRevision list/discovery** | STATIC_EVIDENCE_SUFFICIENT | API002 only read-by-ID; acceptable initial UI requires known ID/build-operation contextual links. Whether to add tenant-scoped list is conditional, not silent API promise |
| **U05 — entire Reuse live telemetry / Storage totals / gateway live topology** | STATIC_EVIDENCE_SUFFICIENT for **truthful UNKNOWN UI**; HOST_NOT_PROVEN for enabling metrics | Product marks optional, not L2 blocking if UI remains disabled/unknown; real host/service path later needed before claiming data |
| **U06 — cloud/provider/WSL/Termux/Maven/Ingress scope** | STATIC_EVIDENCE_SUFFICIENT | Code and frozen scope show new executor/relay/Ingress not in v0.5.1; user interface must mark unsupported |
| **U07 — SSR navigation/deep-link migration and role behavior** | STATIC_EVIDENCE_SUFFICIENT for design; executable browser regression later | No mandatory architecture research spike for ordinary SSR nav; implementation validation required |
| **U08 — full actual deployment wiring and per-field currentness** | BOUNDED_PRODUCT_UNKNOWN→L2 contract owner resolution | source matrix in frozen Product evidence lists fields; L2 should allocate exact read contracts, no fake deployment validation. If material new public scope occurs, escalate for review |
| **U09 — legacy `shared` RuntimeRevision cross-tenant projection vs single-tenant Product** | **OUT_OF_V051_NEW_FEATURE_SCOPE**; compatibility remains | No cross-tenant marketplace/sharing UI. Keep old fields and read behavior; only display revisions actually admitted for the single effective deployment tenant. Foreign old records fail closed or approved explicit migration; no silent schema alteration |

| **U10 — legacy direct CP ingress/read visibility & optional admin-token gate** | **L2_TRUST_BOUNDARY_DECISION_REQUIRED** (static source proof, real deployment tuple later) | Choose and document private CP exposure vs version-compatible scoped enforcement; raw GET routes not protected by Admin session; forbid security PASS from SSR-only tests |
| **U11 — API002 audited admin `?tenant` switching** | **L2_CONTRACT_DECISION_REQUIRED** (static source proof, ST-SEC01 real negatives later) | Reject effective-deployment-tenant changes at trusted Admin/API002 ingress even for admin; preserve signed principal and old data fields |

**Research selection rule:** do not create blanket spikes for 9 unknowns; U01 is the **single primary executable architecture falsification**, while U03 follows the mandatory ST-SEC01 release security validation under this Product successor. If U01 static evidence demonstrates an existing adequate exact-SHA integration test, record that evidence and retire the demo requirement; otherwise isolate one experiment, with positive+negative and exact-run provenance.

## 8. Proposed L2 decision & review gate checklist

- D-L2-01 Adopt one trusted `RuntimeRevision→RuntimeRef→JobSpec` binding service and identify the exact operation whose tenant and READY/publication validation is authoritative.
- D-L2-02 Prove reference lifecycle and accepted-versus-committed semantics for Job submission, cancellation and deletion, including ambiguous CP transport retry.
- D-L2-03 Define 6-menu route owners and explicit authoritative read fields; label which data are `P0_REQUIRED_TRUTH`, `OPTIONAL_GATED` and `NOT_SUPPORTED` without accidental promoted API.
- D-L2-04 Define single-deployment effective tenant source, mismatch handling, RBAC/CSRF/target checks before live probes/side effects, and reuse existing signed API002; keep #242 OPEN for historical security disposition.
- D-L2-05 Resolve direct CP/API002 U10/U11 ingress policy and decide local/real-host ST-SEC01 (including legacy mismatched-row fixture) and CJ02 Validation Tuples; do not start full two-tenant SaaS campaign.
- D-L2-06 Independent architecture review on pinned R0/R1 blob; freeze L2 ONLY with every material UNKNOWN disposition and required experiment evidence. **Task DAG follows L2 Freeze, never before.**

This R1 updates Product currentness and improves U02/U03 source evidence; U01/#246 still prevents final trusted Job binding selection and L2 Freeze. It does not claim U01/U02/U03 resolved, create implementation tasks or authorize changes to `packages/**`.

## 9. R1-B focused disposition — no additional research lane

The following are **source-backed architecture decisions/counterexamples**. They prepare a bounded R2/final adjudication and do not promote U01 to evidence PASS or authorize implementation.

### D-ST-01 — Deployment identity and data admission (selected candidate, review required)

The lowest-impact architecture is a **single stable configured effective tenant** at the existing `packages/cli` composition root, passed to Admin and CP. Preserve existing `user.tenant`, token, Job/Lease, BuildSource, Revision, Environment and assertion fields as compatibility/lineage values, but disallow changing effective deployment identity from any browser/API request. Fresh single-tenant installation may use the historical `default`; an already populated installation must either explicitly pin its previously accepted tenant or fail closed rather than guessing from arbitrary first rows. Admin `createUser`, `createApiToken`, session resolution and principal signing must verify this value. CP JobSpec tenant and owning object must agree; CP service-token does **not** grant a browser caller global object ownership. Audit failures/sensitive positive operations using existing audit transport. The new semantic boundary is a configuration+admission guard, **not** a new Tenant service or IAM database.

Upgrade default: do not silently migrate or coalesce old foreign/mixed-tenant rows. When the persisted active identity cannot be proven unique and consistent, **fail closed for the unsafe operation**, return actionable diagnostics to admin, preserve raw records, and require an explicit supported migration/recovery procedure before treating another tenant's record as local. L2 review must check whether fail-closed at startup or on affected operation is the narrowest safe strategy and avoid blocking legitimate unrelated reads. No automatic cross-tenant rebinding. ST-SEC01 must exercise user/token/role, forged tenant query/body/header, legacy mismatched Job/Lease/Env/Revision, object probes, and authorized positive controls.

Source: `packages/cli/src/config.ts:168–202` contains deployment id but no tenant authority; `packages/cli/src/commands/admin.ts:145–179` explicitly injects Admin config separately, so merely declaring a CP field is insufficient. `packages/admin/src/server.ts:500–533` requires role/CSRF but not deployment tenant, `users.ts:122–128,247–269` persists principal tenants, and `application-api.ts:377–445` currently allows audited admin `?tenant` switching. UI tenant controls must be removed and the server-side selection denied when different from the effective deployment tenant.

### D-CP-01 — CP legacy API exposure as a deployment/permission gate

`packages/control-plane/src/api.ts:112–171` conditions privileged mutation authorization on the optional `config.adminToken`, while legacy Job/Lease detail/list/log/evidence reads do not use Admin session/RBAC. `packages/cli/src/config.ts:53–63` defaults the CP listener to loopback and `packages/cli/src/commands/admin.ts:90–115` embeds CP on 127.0.0.1 only in dev mode. In standalone installations, the CP URL comes from configuration and can be external. Therefore **single-tenant does not imply browser-authenticated CP reads**.

L2 candidate decision: treat legacy CP as an **explicit trusted/private service plane**, not a directly public user Console. The supported production profile must require real CP ingress isolation and appropriate service-credential protection; if that cannot be enforced and verified by deployment tests, a narrowly scoped compatible CP authorization hardening task is necessary and remains a ST-SEC01 blocker. Routing browser requests through Admin+verified role while leaving direct CP publicly reachable is explicitly insufficient. No new public API or universal reverse proxy is presumed. Any effect on frozen v0.3–v0.5 public API clients must be called out in independent L2 review. Proof of network ingress policy remains **NOT_RUN**.

### D-CJ02-NEG-01 — Replayed JobSpec mismatch is a concrete U01/H3 counterexample

`packages/control-plane/src/jobs.ts:33–57`: `JobService.submit` returns the existing Job for a matching `(tenant, idempotency_key)` **without comparing the new `JobSpec`**. `JobSpecSchema` contains `runtime.image`, `runtime.digest`, command, compute and network values (`packages/contracts/src/job.ts:20–48`). Thus an existing accepted Job may be returned for a *different* desired Revision/digest/spec using a reused key. This is valid at-most-one-Job replay under the legacy implementation, but not proof that the request was admitted with the caller's new immutable RuntimeRevision.

**Required architecture invariant:** the trusted bridge must bind one idempotency identity to a stable full canonical requested spec + Revision identity; on replay it must confirm authoritative existing JobSpec and Revision/consumer-reference agreement before claiming success or repairing references. A changed spec must produce typed conflict/identity mismatch rather than silently succeed or attach the wrong Revision reference. On ambiguous ACK, query by the original stable key and compare actual stored spec; do not re-key and double-submit. Whether to enforce in a narrow CP service seam versus Admin facade is still U01/U02 pending the Local E2 experiment. **No fix or executable H3 PASS is claimed.**

Source: `packages/control-plane/src/runtime-revisions.ts:636–681` provides projections and consumer reference calls but no demonstrated atomic Job association; `getPurgeEligibility` rejects `uncertain` references. The claimed #246 real-component experiment should cover this H3 variant where possible without changing its authorized scope, or explicitly leave it a blocker for the final contract.

### Freeze disposition

```ini
U01=EXECUTABLE_EVIDENCE_PENDING (#246, claimed Local Agent)
U02=BLOCKED_BY_U01_OWNER_SEAM
U03=D_ST_01_CANDIDATE_NOT_FROZEN
U10=D_CP_01_CANDIDATE_NOT_DEPLOYMENT_PROVEN
U11=D_ST_01_API002_OVERRIDE_DENIAL_CANDIDATE_NOT_TESTED
CJ02_SPEC_REPLAY_MISMATCH=REQUIRES_U01_H3_AND_L2_REVIEW
ST_SEC01=NOT_RUN
INDEPENDENT_L2_REVIEW=NOT_RUN
L2_FREEZE=NO
TASK_DAG=NOT_AUTHORIZED
```

## 10. R1-C — Six-menu executable route/owner matrix (source-first, no new state owner)

**Source pin:** `main@d0e4dc6aa364b75a2ca9c87c5ec1b204a07fe2d6`; `packages/admin/src/pages.ts:29–57` currently defines old nav groups, while `packages/admin/src/server.ts`, `ui/environment-pages.ts`, `ui/execution-pages.ts`, and `application-api.ts` already own most visible routes. These are **proposed SSR route organization choices**, not an authority change and not proof that new URLs or functionalities are implemented.

| Required Console destination | Existing routes and authoritative underlying owner | v0.5.1 UI route strategy / gap | Truth/failure and gate |
| --- | --- | --- | --- |
| **概览 → 平台总览** | `GET /` Admin SSR; `GET /api/v1/summary` Admin CP Job counts; `GET /api/v1/environments` API002; `GET /v1/pool/nodes`, `GET /v1/leases` CP | Keep `/` canonical, owner-scoped Job and Environment projections; disjoint observation times, never synthetic atomic global graph | `/api/v1/summary` currently catches CP errors into `[]` (`server.ts:2517–2540`); MUST distinguish unavailable from genuine zero |
| **负载 → 负载列表** | `GET /jobs`, `GET /jobs/:id`, `GET /environments`, `GET /environments/:envId` | One workload projection with Job/Environment type and current source; preserve all existing deep links; do not implement new Workload state owner | Single effective deployment identity; list read failure explicit; full Job placement/evidence on authoritative detail only |
| **负载 → 创建负载** | `GET /jobs/new`, `POST /jobs`; `GET/POST /environments/new`; `POST /api/v1/builds/context`, `/api/v1/builds`, `GET /api/v1/builds/:operationId`, `GET /api/v1/runtime-revisions/:revisionId`; `POST /api/v1/environments` | Reuse real Context→Build→Revision readiness UI from Environment. Branch once after verified revision: Job through **U01/U02 approved minimal owner binding**, Environment through existing API002. Legacy Job form with fabricated digest is NOT acceptable CJ02 | Only authoritative READY/verified publication permits Job; rejected/ambiguous status never fake successful, no user-authored digest/tenant |
| **负载 → 执行记录** | `GET /executions`, `/environments/:envId/executions`, `/environments/:envId/executions/:executionId`; `/jobs/:id` with Job log/artifact/evidence via CP | Job runs/attempts and Environment Executions are separate owner-backed projections; links may be grouped but avoid inventing a unified persistent execution DTO | Poll actual owner terminal; attempt and Env Execution identities never conflated |
| **资源 → 计算** | `/nodes`, `/leases`, `/instances/:id`, `/images`, `/market`; CP `/v1/pool/nodes`, `/v1/leases`, `/v1/node-images` | Compute view composed from fixed pool, lease, node-image and provider. Keep provider credential/settings separate from capacity/inventory | NodeImageRevision ≠ RuntimeRevision; cost estimate vs measured; unavailable provider/probe not zero |
| **资源 → 存储** | `GET /storage` scans local `/var/lib/ecf/storage`; Environment Checkpoint reads via API002 | Show local Fs only when present; link authoritative ArtifactRef/Checkpoint where available; no invented cross-backend totals | No reliable global OSS+cache bytes supported by existing single local walk; explicit UNKNOWN/NOT_CONFIGURED |
| **资源 → 网络** | `GET /network`, `GET /topo`; CP network policy and lease worker projections | Gateway is tab/subview of Network; replace deployment-specific hardcoded IP/host/proxy statements with inspected config/live owner sources | Current proxy fetch rejection swallowed then elapsed-time interpreted as success (`server.ts:1771–1819`); timeouts/invalid response `UNREACHABLE` |
| **环境 → 运行环境** | `/environments`, `/environments/:envId`, `/environments/:envId/executions`, Build→Revision detail (API002) | Environment instances and RuntimeRevision immutable versions as tabs of one destination; revision discovery is **by known ID/context link only** until a real authorized list API is approved | `application-api.ts:616–632` exposes Build/Revision detail, **no list revisions route**; do not promise all revisions inventory |
| **环境 → 依赖与缓存** | v0.5 optional Reuse OCI/npm/PyPI composition; no proven general authenticated Admin live-cache telemetry route in surveyed routes | Render sources/capability distinctions and *only* proven data. Read-only optional description where configured; native/shared/origin shown only when real observation exists | Unmounted reuse = NOT_CONFIGURED; cache hit/save/physical bytes = UNKNOWN absent scoped owner telemetry; Maven/Gradle NOT_SUPPORTED |
| **集成 → 接入** | provider registry/composition, `/nodes`, `/market`, fixed pool admin actions | Present code installed, configured, live verified as different fields; cloud providers & fixed pool; SSH transport not same kind as provider | WSL/Termux/SSH host attachment future candidates, not active interfaces; no fabricated connection-test operation |
| **集成 → 接出** | `/woodpecker`, `/woodpecker/scaler/start|stop`; CP `/v1/woodpecker/leases`; existing token/API integration pages | Keep Woodpecker/CI integration under consumer/outbound relationship; preserve roles/secret masking and existing API clients | runx is not CI workflow owner; API service credentials never browser-exposed |
| **设置 → 系统配置、用户与权限、审计与诊断** | `/settings`, `/users`, `/tokens`, `/account`, `/audit`, `/reports`, `/selftest` | Reorganize original destinations under three submenus without exposing tenant switch/tenant creation; reuse existing local user/RBAC/audit/CSRF | Verify admin-only mutations, token privileges, session CSRF, direct endpoint aliasing, disabled capability; no secret echo |

### Compatibility and navigation

- `packages/admin/src/pages.ts:29–57` existing NAV is a single array derived from historical groups, plus `extraNav` in `server.ts`; `server.ts:2541–2585` uses `createUiRouter()` with existing UX001/UX002 modules. Implement six top-level menu groups by changing **shared SSR presentation** and deriving active menu from route mapping, **not** by relocating API or copying domain logic into a new app. Existing `/environments/*` and `/jobs/*` SSR routes remain served; safe GET aliases/redirects may be introduced only with explicit browser regression.
- Old **POST** endpoints remain owned by the same server routes and must not be redirected in ways that bypass CSRF or duplicate side effects. Sensitive legacy forms require explicit role, effective-tenant, object-state and idempotency admission despite any relocated UI button.
- Mobile menu/drawer, keyboard focus, active breadcrumb/tab consistency and narrow 390px layout are SSR/browser validation requirements; server-side HTML remains usable without client JS. `pages.ts` progressive refresh is presentation enhancement, not a second source of truth.
- **Read status vocabulary is UI projection only**, e.g. `KNOWN` (real owner data), `EMPTY` (successful complete authorized empty response), `UNAVAILABLE` (transport/deployment off), `UNKNOWN` (no supported evidence), `DENIED` (authentication/authorization), `STALE` (known but no longer current). Do not introduce these as mandatory persistent or wire DTO enum changes. Accepted operation and real terminal completion are separate states.

### R1-C L2 disposition

```ini
U04_RUNTIME_REVISION_LIST=STATIC_PROVEN_NO_PUBLIC_LIST; LINK_BY_KNOWN_ID
U05_REUSE_TELEMETRY=OPTIONAL_GATED; UNKNOWN_ABSENT_AUTHENTICATED_OWNER
U06_FUTURE_ADAPTERS=NOT_SUPPORTED_NO_NEW_BACKEND
U07_NAV_DEEPLINK=STATIC_DESIGN_DISPOSED_BROWSER_TEST_REQUIRED_LATER
U08_ROUTE_OWNERS=SOURCE_MAPPED; EXECUTABLE_HOST_EVIDENCE_NOT_RUN
CJ02_U01_U02=E2_PENDING
L2_FREEZE=NO
TASK_DAG=NOT_AUTHORIZED
```

## 11. R1-D — CJ02 owner seam disposition after source/SQLite falsification (conditional, not E2)

**Input evidence:** #246 [Web source/SQLite partial report](https://github.com/kaicreator-mm/runx/issues/246#issuecomment-6093685425), `RESEARCH_EVIDENCE_PARTIAL`, explicitly `BELOW_E2`. Its SQL experiment reproduced source-matched DDL and control flow but **did not import real runx services**. It cannot close #246, H1–H5, the Material Unknown or L2 Review.

### One source-supported minimal owner hypothesis

**Candidate B: CP/SQLite-owned Revision-to-Job admission**, subject to #246 Local E2 confirmation and independent architecture review. The invariants below are a falsifiable contract rather than a preauthorized implementation choice:

1. **Boundary:** Admin handles current session/API token, role/CSRF, operator input and UI. The existing signed API002 principal transport authenticates caller identity/deployment tenant to CP (or one narrowly equivalent trusted principal delegation). A privileged legacy CP bearer token alone cannot assert the end-user role/tenant. User body has no `tenant`, `image`, `digest`, `publication`, `isAdmin` authority.
2. **Data source:** CP rereads current immutable Revision from `RuntimeRevisionService` and SQLite; require deployment-effective tenant match, caller/role scope, `state=READY`, `publication.complete=true`, `publication.platform_verified=true`, valid source kind, allowed OCI media type/platform and immutable repository+digest. Reuse `isPublicationReady` and `projectRuntimeRevision` but **do not treat either alone as the complete admission guard**. Existing historical cross-tenant `visibility=shared` field is not a v0.5.1 authorization override.
3. **Commit:** Under a *single SQLite ownership/transaction seam* (not a chain of independent Admin HTTP calls), resolve `(effective tenant, idempotency key)`, check a stable canonical desired request identity (including `revision_id`, complete runtime/spec/platform), create-or-return the Job and bind/repair its `consumer_kind=job` reference to the **same Revision and authoritative stored Job**. Reuse `JobService` state/scheduling semantics; no second Job orchestrator. Store currently wraps `insertJob` and `addConsumerReference` separately (`store/sqlite.ts:1879–1910,3263–3322`), so existing methods alone do **not** constitute this transaction. The specific scoped Store operation/API signature requires E2 and L2 final review.
4. **Replay:** Identical accepted request returns exactly the same Job+reference. Same key with different Revision/digest/command/compute/network/side-effect declaration is a typed **idempotency conflict**, not successful replay. Compare the authoritative persisted `JobSpec` and Revision association before claiming acceptance. This closes the observed source counterexample rather than hiding it in a new UI.
5. **Uncertain failure:** No side effect before caller admission. If SQL transaction rolls back, no Job/reference survives. If network ACK is lost after commit, retry/recovery by the **original** key must read the persisted Job and its link and never generate a second key. Any unproven or crash-interrupted reference state stays conservative `uncertain` (purge ineligible) until a deterministic reconciliation can prove safe release; no fabricated success or lossy retries. No external provider or registry call inside short SQLite write transactions.
6. **Lifecycle:** Purge cannot race with a live accepted Job. Cancellation, failure and terminal status do not automatically prove the image is no longer needed for retry/forensics; release reference only at the proven safe lifecycle boundary and retain `uncertain` when durable certainty is lost. Rebuild/import/prebuilt paths must not bypass the trusted Revision identity requirement for CJ02.

### Focused verification / decision table

| Case | Mandatory expected result | Evidence posture |
| --- | --- | --- |
| READY verified owned Dockerfile Revision → valid Job | Job runtime equals **stored** repository+manifest digest, one authoritative Job/consumer ref | H1 real services **PENDING** |
| Non-READY, incomplete, ambiguous publication, invalid platform/media type | Reject with zero Job/ref side effect | H2 **PENDING** |
| Same key+identical spec vs changed spec/digest/Revision | First is idempotent; second is typed conflict without foreign ref | H3 **source counterexample only; E2 PENDING** |
| Lost ACK, same-key retry, partial failure/crash, reference purge | Conservative reference and exactly-one Job; deterministic reconciliation | H3 **PENDING** |
| Missing/guessed Revision or bare caller OCI digest | Reject; no raw JobSpec bypass via new Console contract | H4 **PENDING** |
| Legacy foreign tenant row, viewer mutation, forged Admin/API002 identity | Deny without cross-object disclosure or CP side effect | H5 / ST-SEC01 **PENDING** |
| Dockerfile→build→published Revision→real worker Job terminal | Actual lifecycle, digest, logs, metrics and artifact ownership | CJ02 real-host **NOT_RUN; release gate** |

**Alternative A (Admin-only `getRevision/projectForJob → jobs.submit → addConsumerReference` over separate APIs) is NOT APPROVED:** there is no demonstrated atomicity under purge, same-key changed-spec replay, or ambiguous ACK. If #246 E2 proves a strictly smaller existing-owner reconciliation seam adequate, record that explicit proof and adjust B; do not force a new public platform API for aesthetics.

```ini
U01_LOCAL_H1_H5_E2=NOT_REPORTED
WEB_SQL_EVIDENCE=PARTIAL_BELOW_E2
CJ02_OWNER_SEAM=CP_ATOMIC_BINDING_CANDIDATE_ONLY
D_ST_01_D_CP_01=SOURCE_REVIEW_CANDIDATES
L2_PR_BASE_RECONCILED=YES_PRODUCT_SUCCESSOR
INDEPENDENT_L2_REVIEW=NOT_RUN
L2_FREEZE=NO
TASK_DAG=NOT_AUTHORIZED
```

## 12. R1-E — independent #249/#250 advisory disposition (source-only, review required)

**Independent inputs, exact subject:** [#249@6094114090](https://github.com/kaicreator-mm/runx/issues/249#issuecomment-6094114090) (`L2_SOURCE_PREFLIGHT=CHANGES_REQUIRED`, 6 source-level P1 candidates) and [#250@6094111347](https://github.com/kaicreator-mm/runx/issues/250#issuecomment-6094111347) (`UX_SOURCE_PREFLIGHT=CHANGES_REQUIRED`, P1×4/P2×4). Both examined PR #245 HEAD `94473633182ba96817fb4eb56359c3d31599ee7e`, R1 blob `21198877cf39ce080deedcdeead0c3b98fc1e4ce`, Product successor `eecb1d7229d7be6308ca165f1468ec8adebbb48c`. They are genuinely separate source-only reviewers, **not final L2 approvers**, and ran no real host/browser security tests. Their recommendations are resolved below into bounded **design contracts**, not alleged code fixes.

### ST-SEC01: owner and effective-deployment policy choices

**D-ST-01R (refines §9 candidate):**
- **Authoritative configuration**: keep exactly one effective deployment tenant value under the already existing **CLI composition-root operator configuration**, then pass it explicitly to AdminServer and the CP-side admission owner as a stable startup context. Existing `CliConfigSchema` (`packages/cli/src/config.ts:168–202`) lacks this field today and `ecf admin` (`commands/admin.ts:152–169`) builds AdminServerConfig (`server.ts:119–130`) independently, so both **must** be explicitly wired. This is a narrow additive deployment/configuration value, *not* a new tenant model, database or browser control. Existing `deployment` string is a deployment ID, **not** automatically an authorized tenant.
- **Bootstrap**: fresh empty installation may explicitly select compatible `default`. An existing installation must pin the operator-approved effective identity before privileged service launch; if history contains different active user/token/Job/Lease/Revision/Environment tenants or identity is not provable, **block the affected admission/side-effectful action and all projections that can disclose mismatched rows**. Safe unrelated diagnostics and migration assessment can remain available; never select the first row, silently retag/migrate, merge identities, or drop historical records. If it is impossible to safely scope startup, fail startup with an actionable diagnostic. The **release installer** must document its selected bootstrap and backup/migration procedure.
- **Ingress**: resolve session/bearer principal, compare its persisted tenant to the immutable deployment-effective tenant **before** SSR/JSON/API002 assertion signing or privileged CP calls; reject mismatched stored legacy session/token/user. Pin `createUser`, `createApiToken`, legacy raw JobSpec and API002 Build/Revision/Environment admission to the same context; a caller's JSON, `?tenant`, header or operator/admin role cannot override it. Preserve old wire/storage `tenant` fields for lineage and compatibility, never let them become second authorization authorities.
- **Target owner**: a successful login/role/CSRF is not sufficient for `Job/Lease/Instance/Environment` target access. Admin facade must verify current authoritative target kind/state/tenant before Job cancel, Lease release, WebSSH/SSH **open and close**, instance provider probe, token revoke, and detail/log/artifact access. Query/bearer guesses, historical foreign object, stale state, CP read outage and uncertain mapping fail closed with **zero downstream privileged calls**; permission-preserving own-target positives and any safe idempotent repeat still work. Domain owner keeps Job/Lease/Environment state authority.
- **API002 U11**: preserve existing signed envelope and `deriveApplicationTenant` implementation compatibility while adding a deployment policy check **before** `authorizeAndPrepare` / signing: no override or exact same-value self-selection may proceed; foreign audited admin `?tenant=x` and foreign persisted principal must be rejected even if syntactically auditable and HMAC-signable. A valid signature proves signer integrity, not that an override is product-authorized.
- **Token RBAC and secrets**: do not let operator revoke a stronger admin-role credential by ID. Keep explicit operator-scoped token lifecycle only where already permitted; admin-role credential issuance/revocation requires admin. Replace one-time token delivery via redirect `/tokens?new=<secret>` with a one-time authenticated, non-URL response/flash view that has no cache or referrer leakage; never log or persist plaintext token beyond the one-time issuance surface. Logout POST without normal session CSRF must be explicitly justified and tested or fenced; no-JS logout must be a genuine POST form, not a GET-only anchor.

**D-CP-01R (refines §9 candidate):**
- **v0.5.1 chosen deployment profile:** CP Job/Lease/Node read and privileged mutation ports are a **private service plane**, reachable only through authenticated trusted Admin/service networking, not directly as a public user-facing URL. Do **not** rely on Admin's own RBAC to protect separately reachable CP `GET /v1/jobs[/:id]`, Lease, logs, artifacts, evidence or pool reads; those legacy paths presently have no end-user authorization. CP writes use optional `adminToken`; absence of token is only acceptable under a *provably private/dev* profile. Externally reachable/public CP with absent token or unauthenticated sensitive reads is **not a v0.5.1 approved deployment** without a separate, compatibility-reviewed CP read/mutation guard.
- **Deploy admission and verification contract**: the CLI/deployment manifest must state CP listen interface, routed address, exposed ports/reverse-proxy paths, firewall/network ACL and service-token delivery; capture actual effective bind and deny external direct GET and POST/side-effectful requests. Host/service-to-CP authenticated positive controls and separately guarded agent-token calls must succeed. Default CP loopback and Admin `--dev` 127.0.0.1 are **not proof** about standalone/external installations. If private ingress cannot be measured/enforced, the Release gate is BLOCKED (or L2 reopens the narrow CP authorization choice); no silent waiver or fabricated production hardening.
- **Responsibility**: Admin owns per-user/session/API-token/CSRF and target checks; CLI deployment owns private service reachability/config; CP owns Job/Lease state and privileged service-token admission; signed API002/domain owner continues to own Env/Revision authorization. No shared admin bearer or browser session may be treated as an end-user CP principal.

### Six-menu source-truth and secret-handling decisions

| Independent finding | Minimal bounded L2 action | Required positive/negative executable acceptance (deferred until authorized) |
| --- | --- | --- |
| #250 F01 P1 `/woodpecker` persisted `apiToken` and `preProvisionedTokens` are rendered to Admin HTML (`server.ts:2158–2168`) | **No secret echo** to any rendered HTML/JSON, even admin; show configured/unconfigured + explicit replace/rotate path; blank unchanged when editing, separate explicit clear, no persisted secret in autofill | Seed canary secrets, assert absent from HTML, audit and browser URL; save unrelated field without clearing secret; admin-rotated credential used once; non-admin denied |
| #249 P1-06 `/tokens` operator can revoke unknown admin token; one-time token in query | Apply D-ST-01R token role/target guard and no-query one-time delivery | Operator guessed admin token revoke = 0 writes; admin authorized revoke succeeds; URL/history/referrer never holds plaintext token |
| #250 F03 P1 & #249 P2-01 broad failure-to-empty/healthy | Maintain owner-backed response status/observation scope: `EMPTY` only after success, `UNAVAILABLE` on transport/read errors, `PARTIAL/UNKNOWN` for incomplete storage/local or no telemetry; `UNREACHABLE` if proxy probe failed, not low latency. Include Woodpecker lease `.catch(()=>[])`, Job summary `.catch(()=>[])`, topology untrusted hardcode, Storage unreadable subtree, and swallowed cancel/release errors | CP 503/error versus valid empty; refused proxy versus verified healthy; disk permission error not 0B platform; failed side-effect no success toast; healthy owner positive |
| #250 F04 P1 legacy Admin selector, API002 tenant override, privileged raw Job path | D-ST-01R + trusted Revision→Job seam from §11 only **after #246 E2**. Keep old routes but do not describe raw `JobSpec` / dummy digest as CJ02 acceptance | Forged tenant/Revision/image/digest and denied role never reach CP; legitimate authorized old compatibility positive where policy permits |
| #250 F02 P1 CP sensitive GET | D-CP-01R private service plane, or L2-reopened narrowly compatible per-route protection if network-proof fails | External direct anonymous GET/POST denied; authorized trusted Admin/service read/submit and valid agent protocol succeed |
| #250 F05/F06 P2 legacy navigation/JS | Six-menu anchors and active map must preserve old GET deep links and the legacy `/jobs` notification selector; no-JS logout must submit a real guarded POST. No POST redirect rewrite that repeats side effects | Desktop/390px/keyboard/no-JS/correct menu state; logout without JS; legacy GET exact URLs and csrf-form POST behavior |
| #250 F07/F08 P2 API002 SSR errors & PUBLISHED missing Revision | Explicit typed error/status for SSR read failure, no success HTTP/body on unavailable; PUBLISHED alone **does not** authorize Environment/Job creation without an actual verified ready Revision; gate mutating form when `revision=null` | API002 403/503/ambiguous returns correct deny/unavailable and no mutator; valid READY Env creation, execution CAS poll and Job accepted-vs-terminal truth remain distinct |
| #250 Compute/Reuse/Storage gaps | `NodeImageRevision` not RuntimeRevision; UI-only available by real injected capability, else `NOT_CONFIGURED`; known-ID-only RuntimeRevision details; optional cache/OSS/global metrics `UNKNOWN`, never synthetic global bytes/hit rate | Unmounted provider/cache not shown online/0B; real known source count labeled owner/scope; old deep link remains |

**No new platform API is justified from source alone.** The only Material Unknown still requiring isolated real-component architecture evidence remains **U01 #246**; the other findings have source-backed L2 owner dispositions and later test requirements, not a reason to create independent research branches.

### Source-review disposition and gates

```ini
ADVISORY_SECURITY_249=CHANGES_REQUIRED_RECONCILED_IN_L2_CANDIDATE
ADVISORY_UX_250=CHANGES_REQUIRED_RECONCILED_IN_L2_CANDIDATE
SECURITY_ISSUE_242=OPEN_LEGACY_SOURCE_ONLY_NOT_FIXED
ST_SEC01=REAL_NEGATIVE_AND_POSITIVE_TESTS_NOT_RUN
CP_DEPLOYMENT_INGRESS_PROOF=NOT_RUN
SECRET_ECHO_FIX=NOT_IMPLEMENTED
U01_E2_REAL_COMPONENTS=LOCAL_CLAIMED_NO_TERMINAL
CJ02_REAL_DOCKERFILE_TO_JOB=NOT_RUN
FORMAL_FRESH_L2_REVIEW=NOT_RUN
L2_FREEZE=NO
TASK_DAG=NOT_AUTHORIZED
PRODUCTION_IMPLEMENTATION=NOT_AUTHORIZED
```

A later independent reviewer must assess whether these proposed dispositions, especially explicit CP service-plane isolation and deployment-effective-tenant bootstrap, are sufficiently precise **after** the #246 E2 evidence is integrated. Until then this R1-E remains a source-only L2 design candidate.
