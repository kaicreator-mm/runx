# runx v0.5.1 — Console UI L2 Architecture Evidence R0

> **STATUS: L2_REVIEW_CANDIDATE / NOT_FROZEN.** This is source-backed architecture proposal, **not** Product amendment, approved public API contract, Task DAG, implementation authority or real-host evidence. Owned by [#244](https://github.com/kaicreator-mm/runx/issues/244). All component and public API changes marked **PROPOSED** require architecture decisions and appropriate independent review before L2 Freeze.
>
> **Pinned scope:** exact Frozen Product checkpoint `version/v0.5.1@9c5208f86fbd5ebc3eec80daa7377253c0c3295b`, tree `b874a201b5a7eac265cf1d413c9f7b1e6718bc11`, PRD blob `bb7edb90a00d89c9e3302475ce16cbf1873e362b`; Freeze record `docs/implementation/v0.5.1/PRODUCT-FREEZE-v0.5.1.md` blob `6696c43e26ead5a517da654f1e89ca3c662178f8`; ADS `4.0.0@88aa35a6ac6ceec859c7c1d9114828873842c0c5`. Initial source readings are on this commit. Recheck exact refs before any freeze.
>
> **Review roots:** [#239](https://github.com/kaicreator-mm/runx/issues/239) Frozen L1; [#241](https://github.com/kaicreator-mm/runx/issues/241) independent product review; [#242](https://github.com/kaicreator-mm/runx/issues/242) independent legacy Admin tenant security blocker. Real execution for v0.5.1 CJ01–CJ09 = NOT_RUN.

## 1. Architecture drivers and adopted invariants

A1. **Reuse-first, SSR-first.** The existing Fastify Admin server and API002 application gateway are the human Console projection and existing security/authentication entrypoints. Do not introduce SPA/React dependency, a separate permanent Console controller or duplicate Job/Environment state owner merely for navigation.

A2. **Exactly six primary menus:** 概览 / 负载 / 资源 / 环境 / 集成 / 设置. Resources second level 计算 / 存储 / 网络 (网关 under 网络), Environment second level 运行环境 / 依赖与缓存, Integration second level 接入 / 接出. Subpages, internal tabs and deep links may coexist with old routes; navigation does not rename or change wire contracts.

A3. **One owning state per object.** CP Job API owns JobSpec, Job state, retries, placement, logs, artifacts. Application/API002 + Environment domain owns persistent Environment/Build/RuntimeRevision/Checkpoint/Operation. Storage owns durable physical artifacts; Network owns policy and measured traffic; v0.5 immutable reuse is optional acceleration, not correctness. UI is a task-oriented projection, not a new Scheduler, artifact repository, package resolver, runtime control authority or lifecycle.

A4. **Server-side signed principal & target-object scope.** The Admin user session/token tenant and role must be verified before any privileged CP call, before listing a foreign object, terminal/probe, mutation or cross-domain join. CP `CpClient` uses a shared admin service token, NOT an end-user tenant assertion. API002 has separately signed tenant/subject assertions; no claim can bypass this through UI links, user-submitted tenant, mutable revision detail or JSON form.

A5. **Truth and currentness.** Every displayed sensitive datum has owner, tenant/policy scope, observation timestamp, actual host composition/capability, `known|unavailable|unauthorized|unknown` and source. No implicit global totals; null/failed probes cannot be measured zero/healthy. P2-01/P2-02 Product acceptance did not authorize fake runtime data.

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
| Non-admin foreign Job ID, Lease ID or Instance ID | No terminal/probe/details/privileged CP action; #242 independent security tests |
| Job external side_effects, interruption | Preserve existing Spot auto-retry prohibition and scheduler Job state machine |

## 4. Read/query and resource/Environment projection architecture

**Minimum route matrix and fallback** (UI menu visibility is not endpoint capability proof):

| Page / owner | Existing read/mutation | v0.5.1 L2 candidate | Currentness/deny behavior |
| --- | --- | --- | --- |
| 概览 | Admin `/` Jobs, CP Nodes/Leases, API002 Environments | Scoped disjoint snapshots with timestamps/known flags; no false zero after CP failure; tenant leased inventory policy explicit | Missing CP/Env read = UNAVAILABLE; no private cross-tenant aggregate |
| 负载 | `/jobs`, `/jobs/new`, `/jobs/:id`, CP `/v1/jobs` | New workflow facade from already-published Revision to authorized Job, reuse existing logs/details; preserve deep links | Admission distinct from terminal; trusted tenant |
| 资源→计算 | CP `/v1/pool/nodes`, `/v1/leases`, old images/instances | Resource capacity/lease/Worker read projection, with scope + precision + estimated vs actual cost | Unknown placement/price ≠ 0, no unauthorized instance probe |
| 资源→存储 | local FS `/storage`, CP Job ArtifactRef, Environment Checkpoint | Label local FS subtree separately from authoritative artifacts/Checkpoint, no global OSS/cache total unless actually observed | `null` size or missing backend = UNKNOWN |
| 资源→网络 (Gateway) | existing policy/network gate, Admin `/network` | Remove/replace deployment-specific hardcoded claims, repair rejected-fetch liveness; only show live gateway when configured/observed | Probe timeout/rejection = UNREACHABLE, never healthy |
| 环境→运行环境 | API002 Env list/detail/lifecycle + Revision detail-by-ID | Instance and immutable version in internal tabs, no separate lifecycle; optional browse/list API subject to safe scope | No unverified arbitrary OCI import |
| 环境→依赖与缓存 | v0.5 composed Reuse OCI/npm/PyPI optional sources | Dependency source/usage plus NOT_CONFIGURED; live hit/origin/bytes only with existing authorized read API | Maven/Gradle disabled future label |
| 集成→接入 | cli Provider registry (Aliyun/Tencent/fixed) | Code-vs-configured-vs-verified separate, typed inbound categories; no new adapter engines | WSL/SSH-host/Termux NOT_SUPPORTED |
| 集成→接出 | existing Woodpecker lease/scaler | Read-only CI caller/lease mapping; admin-only configuration where already allowed | CI workflow owner remains Woodpecker |
| 设置 | Auth/roles/credentials/audit | Preserve restricted controls and audit, diagnostics moved here | No secret echoes |

**Projection shape, conceptual only:** `{object_id, owner_domain, tenant_visibility, owner_state, observed_at?, assurance?, value?, status:'known|unknown|unavailable|denied'}`. This is **not** a new canonical DTO or persisted state model. Avoid deriving “global status” as a conjunction across multiple non-atomic calls.

## 5. Tenancy/authorization architecture boundary — #242

Existing Admin `requireRole` handles role and session CSRF (`server.ts:500–527`) but not per-target object tenant. `tenantFilter` only affects list projections; privileged `CpClient` carries a CP service token (`cp-client.ts:20–56`) without user tenant. Therefore **pre-CP-call target ownership is required at Admin server side**; UI hiding is insufficient.

- **Read object:** load authorized metadata or query a tenant-filtered owning service; do not probe provider/private IP/read artifacts before authorization. Foreign/not-found non-disclosing failure as policy allows.
- **Mutate object:** operator role + CSRF (for session) + resolved ownership of target + idempotency/expected currentness, **then** send CP side effect. If CP unavailable, do not act.
- **Aggregate:** distinguish explicitly global infrastructure health from tenant-private Lease/Job/Cost. Admin audit role may see global if project policy grants; otherwise tenant-safe filter.
- **Legacy #242 independent repair scope:** GET `/`, `/search`, `/jobs/:id`, `/instances/:id`, `/topo`, `/network`, possibly `/woodpecker` and mutations cancel/release/WebSSH/SSH. See #242 task pack comment for two-tenant positive+negative test plan. Security repair is a separate concern and does not weaken API002 signed/tenant scope.

Any unknown canonical Lease owner field/Job relation stays UNKNOWN; do not invent a `tenant` attribute on a schema to appease UI. Choose owning source and objective negative tests before L2 Freeze.

## 6. Integration, compatibility and validation strategy

- **UI:** progressive SSR, contextual links and modest JS, keyboard navigation, 390px/desktop responsive, old URL redirects/backward-compatible deep links; no required new frontend framework. Verify no invented sample production status.
- **Backend:** existing API002 and CP action owners, authenticated Admin facade only for missing bounded joins; no route reuse that bypasses canonical authorization or audit.
- **Failure truth:** current and stale state, operation accepted vs complete, unavailable vs empty, insufficient rights vs unknown, estimated vs measured cost/savings; never show proxy “online” on swallowed failed fetch.
- **Checks at Task and Version Closure:** typecheck/unit/integration, real hosted Dockerfile+Context → RuntimeRevision → Job terminal, persistent Environment lifecycle including save/retention/resume, two-tenant adversarial negative/positive, Woodpecker/fixed-pool, OSS/FS and network real tuples where required, SSR browser desktop/mobile. Do not claim these were executed by creating this document.

## 7. Material Architecture UNKNOWN ledger (Stage 2.1)

| ID / material unknown | Disposition R0 | L2 evidence needed / freeze effect |
| --- | --- | --- |
| **U01 — RuntimeRevision→JobSpec authorization + consumer reference safety across legacy Job/Revision stores** | **EXECUTABLE_DEMO_REQUIRED** unless proven exact equivalent tests exist | Real Revision service/persistence and actual Job submission semantics; negative READY/publication/tenant/ref-race/idempotent retry evidence. Can change safe contract and purge semantics. Blocks L2 Freeze on adopted CJ02 architecture until disposed. Falsifiable demo; no extra feature implementation |
| **U02 — where to bind identity, Admin facade vs CP service** | BLOCKED on U01 safety evidence + source threat model | Choose one trusted owner and bounded interface; must preserve signed principal and not introduce dual Job authority |
| **U03 — #242 old Admin tenant authorization, canonical Lease owner / foreign-ID probes** | EXECUTABLE_DEMO_REQUIRED (existing #242 real two-tenant test lane; no duplicate research issue) | Local Agent negative tests and narrow repair independent of Console; L2 must document owner/projection and not claim multitenant release |
| **U04 — RuntimeRevision list/discovery** | STATIC_EVIDENCE_SUFFICIENT | API002 only read-by-ID; acceptable initial UI requires known ID/build-operation contextual links. Whether to add tenant-scoped list is conditional, not silent API promise |
| **U05 — entire Reuse live telemetry / Storage totals / gateway live topology** | STATIC_EVIDENCE_SUFFICIENT for **truthful UNKNOWN UI**; HOST_NOT_PROVEN for enabling metrics | Product marks optional, not L2 blocking if UI remains disabled/unknown; real host/service path later needed before claiming data |
| **U06 — cloud/provider/WSL/Termux/Maven/Ingress scope** | STATIC_EVIDENCE_SUFFICIENT | Code and frozen scope show new executor/relay/Ingress not in v0.5.1; user interface must mark unsupported |
| **U07 — SSR navigation/deep-link migration and role behavior** | STATIC_EVIDENCE_SUFFICIENT for design; executable browser regression later | No mandatory architecture research spike for ordinary SSR nav; implementation validation required |
| **U08 — full actual deployment wiring and per-field currentness** | BOUNDED_PRODUCT_UNKNOWN→L2 contract owner resolution | source matrix in frozen Product evidence lists fields; L2 should allocate exact read contracts, no fake deployment validation. If material new public scope occurs, escalate for review |
| **U09 — shared/public RuntimeRevision visibility vs existing getRevision tenant filter** | BLOCKED pending policy/contract clarity | `canConsumeRuntimeRevision` permits `visibility=shared`, but `RuntimeRevisionService.getRevision` filters `revision.tenant!==principal.tenant` absent admin; do NOT promise cross-tenant share UI in v0.5.1 without owner approval |

**Research selection rule:** do not create blanket spikes for 9 unknowns; U01 is the **single primary executable architecture falsification**, while U03 is already the real security task #242. If U01 static evidence demonstrates an existing adequate exact-SHA integration test, record that evidence and retire the demo requirement; otherwise isolate one experiment, with positive+negative and exact-run provenance.

## 8. Proposed L2 decision & review gate checklist

- D-L2-01 Adopt one trusted `RuntimeRevision→RuntimeRef→JobSpec` binding service and identify the exact operation whose tenant and READY/publication validation is authoritative.
- D-L2-02 Prove reference lifecycle and accepted-versus-committed semantics for Job submission, cancellation and deletion, including ambiguous CP transport retry.
- D-L2-03 Define 6-menu route owners and explicit authoritative read fields; label which data are `P0_REQUIRED_TRUTH`, `OPTIONAL_GATED` and `NOT_SUPPORTED` without accidental promoted API.
- D-L2-04 Define #242 owner check before live probes/side effects and reuse currently frozen authenticated API002.
- D-L2-05 Decide minimum local/real-host and cross-tenant validation tuple for new CJ02+legacy regressions.
- D-L2-06 Independent architecture review on pinned R0/R1 blob; freeze L2 ONLY with every material UNKNOWN disposition and required experiment evidence. **Task DAG follows L2 Freeze, never before.**

This document establishes an initial architecture evidence candidate and unknown ledger. It does not claim U01/U02/U03 resolved, create implementation tasks or authorize changes to `packages/**`.
