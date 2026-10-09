# runx Console v0.5.1 — Six-Menu UI PRD R1

> **Status:** R1_REVIEW_CANDIDATE / NOT_FROZEN; R0 Fresh Review #241@6083452037 returned CHANGES_REQUIRED (P1×3/P2×3); this R1 was independently reviewed at #241@6084880494 with PASS_FOR_OWNER_FREEZE_DECISION on PRD blob 2998f11a9abd752e4a4e131f4bb268f8a0839f3d; this evidence-currentness update requires bounded confirmation before Freeze. This file is a Product/Scope candidate following user acceptance of an **offline interactive HTML Demo** on 2026-10-09. Acceptance of a prototype IA is NOT Product Freeze, L2 approval, executable implementation validation, or approval of unimplemented connector features.
>
> **Authority and baseline:** Live source `main@d0e4dc6aa364b75a2ca9c87c5ec1b204a07fe2d6` (tree `34361a9d45540412fbd4e57a5b04baa01ea3acd3`), L1 Issue [#239](https://github.com/kaicreator-mm/runx/issues/239) successor comments E4–E7; Fresh R1 Review [#241](https://github.com/kaicreator-mm/runx/issues/241#issuecomment-6084880494) passed for owner freeze decision (no automatic freeze); legacy Admin tenant security [#242](https://github.com/kaicreator-mm/runx/issues/242) independent. Demo SHA-256 `230efdda858e9b4033a9903f5b974c61e7ced86e9651d43545250b39442d6429`, original conversation artifact `runx-console-ui-demo.html`; now archived byte-identically at `docs/product/prototypes/runx-console-v0.5.1-demo.html`, plus `docs/product/evidence/v0.5.1-demo-replay.md` (bounded desktop/mobile DOM smoke, not real API validation).
>
> **Product owner decision (explicit):** Continue development planning based on the validated Demo: 6 primary menus, second-level groups and bounded UX behavior below. **Release target:** **runx v0.5.1 (PRODUCT_OWNER_SELECTED / SCOPE_REVIEW_PENDING)**. The version integration branch is `version/v0.5.1`, created from `main@d0e4dc6aa364b75a2ca9c87c5ec1b204a07fe2d6`. This is a v0.5.x Console productization release. Existing v0.6 [#152](https://github.com/kaicreator-mm/runx/issues/152) separately researches Service Exposure & Ingress and is NOT commandeered here.
>
> **Evidence types:** USER_DIRECTED = IA and demo acceptance; SOURCE_CONFIRMED = current code; DOCUMENTED_RELEASE = frozen release limitations; PRODUCT_PROPOSAL = not yet independently reviewed; UNKNOWN = must not be reported as shipped.

## 1. Product intent / why now

runx has released an ephemeral Job/compute/network/storage substrate (v0.3), a Dockerfile→immutable OCI RuntimeRevision→persistent execution Environment/Workspace/Checkpoint lifecycle (v0.4), and bounded immutable OCI/npm/PyPI cold-worker reuse (v0.5). Existing human Admin navigation is still dominated by historical Jobs/Nodes/Leases/Images/Market with Environment/Execution as additive modules and local/deployment-specific Network/Storage pages. Users need to navigate **what runs**, **where it runs**, **which runtime/dependencies it uses**, **the exact owned resources and network policy**, **what has actually completed**, and **what action is safe**.

**Promise candidate:** A user can manage workloads, runtime/dependency environments and compute/storage/network resource usage through one coherent, lightweight Console; the Console presents existing owner-backed data and explicit absence/unavailable states and does not create alternative lifecycle or security authority.

**Non-goals:** full IDE/code editor; Kubernetes/Nomad clone; generalized cloud administration; OCI builder or package resolver replacement; new compute/storage/network provider engine; second Job/Environment/Reuse state machine; an all-purpose Internet mirror; LLM autonomous repair; mandatory SPA/React rewrite; speculative prefetch; treating the UI demo's fake data as runtime evidence.

## 2. The exactly six first-level menus (binding UX input)

| Primary | Second-level | Meaning / canonical user location |
| --- | --- | --- |
| **概览** | Direct home, no required second-level menu | Deployment/tenant-scoped Workloads, capacity, exceptions, capability/assurance states and recent activity |
| **负载** | **负载列表** / **创建负载** / **执行记录** | What work is requested or running, how to launch it, how it performed and what it consumed |
| **资源** | **计算** / **存储** / **网络** | Three peer **second-level** resource domains, not top-level |
| **环境** | **运行环境** / **依赖与缓存** | Immutable runtime definitions plus persistent execution environments, and ecosystem dependency sources/reuse |
| **集成** | **接入** / **接出** | How runx acquires external resource/execution capability versus how external systems consume runx |
| **设置** | **系统配置** / **用户与权限** / **审计与诊断** | Operating/configuration settings, identity/security, audit and troubleshooting |

Navigation MUST present exactly these six top-level labels. Within the second-level destinations, tabs and object details should expose extra modes instead of endlessly adding sidebar entries. For narrow-screen/mobile the same IA appears behind a responsive drawer without breaking keyboard or deep-link navigation.

### 2.1 Overview

At minimum show current authorized Job status counts, Environment summary, supported Compute inventory and operational exceptions with timestamp/tenant/deployment scope. Distinguish unknown/unreachable from actual zero or empty datasets. A feature's package being compiled does NOT mean that adapter is configured or running. No global aggregate may silently mix users' private information.

### 2.2 Workloads (负载)

Three second-level destinations: lists, creation, execution/history. Job and persistent Environment are distinct execution consumers. Environment appears in the workload view as a consumer, but its **management identity and lifecycle** are owned by the same existing Environment domain used by `环境→运行环境`; these are **two projections of one object**, never duplicate editable state machines.

**Create from Dockerfile** (high-value demo flow): choose an authorized Dockerfile **with its build context**, OR reference a previously admitted, published and tenant-authorized `RuntimeRevision` by revision_id → use the real build backend for the Dockerfile path → bind the resulting immutable OCI digest from that authoritative Revision → select **one-off Job** or **persistent Environment** → supply command/runtime compute/memory/network/tenant and any operation idempotency facts → submit through owning API → show accepted/running/terminal outcomes by polling authority. A Dockerfile alone is **not** a complete workload manifest or JobSpec. Never convert an accepted command into a fake Completed status or assume a publication-ambiguous build succeeded. An arbitrary external OCI image@digest is **not directly admissible** into Environment Create. Prebuilt choice in v0.5.1 is valid only when its image was already verified and registered as a visible RuntimeRevision; future direct import requires separately authorized admission.

User intent to import and generate a '负载' is captured; do not assume a single Job-from-newly-built-revision public API or UI orchestration exists already. Source audit `packages/admin/src/application-api.ts:616–632` and `ui/environment-pages.ts:575–715` confirms build and Environment creation routes; Job implementation requires a scoped L2 data/contract verification, not a new runx workload DSL.

**Execution history:** original run id / attempt or Environment Execution id, owning tenant, status, start/end/update, current owner, logs/outputs/artifacts and authorized actions. Retry/cancel and repeat-on-side-effects remain governed by existing service policy.

### 2.3 Resources (资源)

- **计算:** Worker/Node/fixed pool, cloud instances, Lease, current usage versus capacity, placement reasons, provider offers and measured/estimated cost labeled separately. A **NodeImageRevision** is an infrastructure boot image, different from `RuntimeRevision` generated by user Dockerfile. Provider account configuration, **when a real management contract exists**, links to Integrations/Inbound rather than duplicating an API here; provider code existence is not proof of configured credentials.
- **存储:** source/artifact/checkpoint authoritative durable data, Object Storage/Fs backends where known, evictable shared cache's physical size and reclaim/retention **only when real scoped metrics exist**; otherwise mark such observations unavailable. Cache eviction MUST NOT delete referenced RuntimeRevision or authoritative Checkpoint/Artifact. Current legacy Admin `/storage` scans a fixed local directory: it must be labeled as a limited local inventory and MUST NOT masquerade as full OSS+reuse capacity.
- **网络:** Egress policy and per-workload network gate where available; live gateway/proxy/routes/topology/traffic/byte observations **only when current deployment facts and owner-backed APIs support them**, otherwise UNKNOWN/UNAVAILABLE. **网关** is a subview of `资源→网络`, never a top-level menu. Network page must use owner/configuration-backed endpoint/status observations; old hardcoded specific public/VPC IPs are not runx defaults and a rejected probe cannot be displayed online. Service exposure/Ingress is separately governed by v0.6 candidate #152 and not silently implemented by this UI.

### 2.4 Environment (环境) — EXACTLY two second-level destinations

**运行环境** contains two internal tab families:
- **Environment 实例**: durable identity, runtime owner/worker, Workspace Root, Execute, current Checkpoint, Save, safe Save-then-Release, Resume and Delete with typed current state/operation outcomes.
- **RuntimeRevision / 运行时版本**: existing immutable OCI digest/build source/provenance, version state, authorized consuming Job/Environment references. `RuntimeRevision` is reusable definition; `Environment` is a mutable durable execution identity. A Revision may be shared by more than one authorized consumer; deleting an Environment must not delete a Revision still referenced elsewhere.

**依赖与缓存** contains internal tabs for **依赖仓库**, **缓存管理**, **策略与统计**:
- npm/pnpm/yarn and PyPI/pip/uv source and compatible verified immutable artifact reuse belong here; resolver and package-manager semantics remain external tool authority, and native same-worker caches take precedence when sufficient.
- Maven/Gradle (and Go/Cargo) appear only as explicit **future/NOT_SUPPORTED** capability candidates until new scope/adapters/integrity validation exist. Frozen v0.5 P0 covers only OCI/npm/PyPI.
- Dependency-source configuration and **usage** of cached artifacts are here; authoritative physical bytes/storage budget/eviction in `资源→存储`, actual origin/download traffic in `资源→网络`. Views may link but may not each invent cache counters or expand shared-tenant visibility.
- Classify `local/native`, `shared`, `origin`, `unavailable`, `policy_denied`; integrity and tenant isolation are never relaxed by a UI selection. Existing v0.5 `composeReuseStack` is composable but normal `ecf serve` wiring/telemetry API may be missing; cannot display live cache hit rates when unmounted.

### 2.5 Integrations (集成)

**接入:** typed sources by capability:
- **云 Provider:** Alibaba ECS and Tencent CVM have existing adapters; account/auth configuration and connection proof belong here **only if currently implemented through verified management APIs**; otherwise provide informational status without enabled management or probe actions. Resource inventory and leases remain in Resources/Compute.
- **执行宿主:** local/fixed-pool, WSL, Termux/Android are distinct host and runtime families; WSL and Termux are NOT established production adapters merely because the demo displays cards.
- **连接方式:** SSH is a transport/access mechanism, **not the same abstraction as cloud Provider or Termux**. A potential SSH host-attachment adapter needs separate identity, provisioning, authorization, capability and heartbeat/host-liveness evidence before claiming production support.
All configuration/credentials must remain protected; connection tests only when real authorized transport exists.

**接出:** Woodpecker adapter/external caller connections, API/Agent use and future bounded integrations. Woodpecker owns CI Workflows; runx owns placements, leases, workers, costs. The label `接出` represents a consumer relationship, not a blanket packet-direction or open-ingress guarantee.

### 2.6 Settings (设置)

System configuration, tenant and roles, credentials/secrets/SSH keys/API tokens, audit/diagnostic evidence. High-risk mutations require server-side role+object tenant authority+CSRF/CAS, idempotency and recorded audit. Never echo secrets into UI, logs or review artifacts. Former stand-alone 'Operations' category is merged into settings/diagnosis and contextual object failures.

## 3. Actor, authority and lifecycle invariants

1. Existing source-of-truth CP, Job, Lease, Environment, RuntimeRevision, Checkpoint, network policy, StorageBackend and Reuse Catalog own their respective states. The UI is a projection and adapter, **not** a new orchestrator.
2. Every object-linked screen carries authorized tenant/deployment scope, owner API, identity, observation time/currentness, and verification coverage where materially relevant. Cross-domain joins must not upgrade mixed-time observations to a coherent truth.
3. Operational status and assurance are different axes. E.g. `NOT_CONFIGURED/AVAILABLE/DEGRADED/UNREACHABLE/UNKNOWN` and `VERIFIED/NOT_PROVEN/UNKNOWN`; exact wire vocabulary is L2 work, but distinction is Product invariant.
4. Save/Release/Resume are subject to current operation, current runtime incarnation, Checkpoint integrity and server admission; `Released` continuity covers a defined Workspace Root, **not process memory, VM state or any arbitrary filesystem**.
5. Tenant isolation applies to old Admin Jobs/Lease/Instance/Search/Network/Storage routes and new API002 routes; visibility and mutations must be checked before sensitive reads, probes, terminals or release. Legacy #242 SOURCE_P1 hypothesis requires executed negative checks and bounded repair; cannot be waived by UI hiding buttons.
6. Errors `not_found/not_visible`, `conflict`, `ambiguous`, `unavailable` and permission failures must not be combined into a fake successful operation or mistaken for an empty dataset.
7. Efficiency claims require provenance, unit, time window, tenant scope and separate `origin metadata bytes`, `origin body bytes`, `shared/native bytes` and `retained physical bytes`; no invented 'saved %' or zero for missing counters.
8. Existing SSR/Fastify/light JS may be reused; full visual rewrite is a **L2 implementation option**, not a Product requirement.

## 4. Critical Journeys / measurable acceptance (P0 candidate)

| ID | Scenario | Required observable outcome |
| --- | --- | --- |
| CJ01 | First visit/overview | The 6 menus and intended level-2 choices are reachable on desktop/mobile/keyboard; current Job+Environment + resource summaries distinguish zero, unknown, unauthorized and unreachable |
| CJ02 | Dockerfile→one-off Job | Import authorized context+Dockerfile, verify real OCI published digest, specify Job, submit through the authoritative Job API, then track real Job state/logs/placement. **Full end-to-end success is required for CJ02 PASS; absence of a route/contract is BLOCKED, not an acceptable substitute.** |
| CJ03 | Dockerfile/OCI→persistent Environment | Create from an authorized, already-published RuntimeRevision ID; execute, Save, Save-then-Release and Resume with actual Workspace/Checkpoint/operation proof. A raw arbitrary image@digest is NOT accepted as an Environment create argument unless first admitted as a RuntimeRevision. |
| CJ04 | Workload→resources→back | Authorized Job or Env links to known Lease/Worker/Runtime/Network/Storage facts, scoped and time-labelled; no guessed cross-tenant join or unsupported complete graph |
| CJ05 | Storage and gateway | Show authorized storage backend/scope and available network policy, distinguishing absent/unavailable/probe-failed from zero or healthy. Live gateway health and cross-backend totals are optional when source-proven; never invent measurements. |
| CJ06 | Dependencies/reuse | Accurately identify OCI/npm/PyPI shipped ecosystem scope versus actual deployed/reachable reuse; disabled/absent telemetry displays NOT_CONFIGURED/UNKNOWN. Maven is NOT_SUPPORTED; physical cache bytes and origin traffic are shown only when owner APIs prove them. |
| CJ07 | Inbound/outbound | Distinguish cloud provider code inventory from actually configured accounts; link existing nodes/leases and Woodpecker evidence with correct authority. New credential CRUD/connectivity tests and WSL/SSH/Termux host attachment are NOT_SUPPORTED unless a separate approved contract exists. |
| CJ08 | Security/degraded | Two tenant fixtures: viewer/operator/admin with permitted and foreign IDs, attempted terminal/open/release/cancel, CP down, partial data, stale CAS, ambiguous publication; no cross-tenant leak, false success or side-effect retries |
| CJ09 | Compatibility | Old Admin deep links and existing CLI/API behavior continue; SSR remains functional on supported browsers and narrow displays with no fabricated back-end calls |

**P0 correctness zero tolerance:** false terminal success 0, unauthorized cross-tenant content/action 0, destructive action without server admission 0, showing unknown bytes/capacity as measured zero 0. User task-time/effort targets **not defined before observed baseline**; synthetic demo usability exercises remain explicitly synthetic.

## 5. Scope cut and data-source feasibility

**v0.5.1 P0 with existing adapters where code-proven:** menu IA; Overview authorized Jobs+Environments; Job details/log/evidence, Environment list/execute/save/release/resume/delete, RuntimeRevision detail by known ID, fixed-pool/lease views, Woodpecker relationship, scoped Settings. Improve UI truth, errors, tenant and responsive presentation without new semantic engines.

**Conditional Product/L2 data gaps, never fake P0 completions:** discover/list RuntimeRevisions (active API currently detail-by-ID); full workload relation graph and live deployment capability inventory; accurate OSS+Checkpoint+cache physical totals; persistent and authorized Reuse Telemetry HTTP/read API and host adapter composition; **Job-from-newly-built-digest integrated path (MANDATORY v0.5.1 P0 RELEASE BLOCKER; real API binding and executed proof required)**; dynamic gateway/topology; WSL/SSH/Termux host attachment; Maven/Gradle resolver-compatible reuse. For each approved gap, L2 must define owning read/mutation contract, tenant/role, failure/currentness, and real-host evidence. If absent and not approved, UI must honestly show NOT_SUPPORTED/UNAVAILABLE or omit operational controls.

**v0.5.1 explicitly excludes implementing new Maven/Gradle reuse adapters, WSL/SSH/Termux attachment runtime backends, new cloud provider families or Service/Ingress lifecycle.** UI may show unsupported candidates with clear NOT_SUPPORTED status but must not claim their availability or create inert enabled controls. The Dockerfile→Job journey is an accepted Product target requiring real end-to-end validation; not mere UI mock data.

**Explicit future scope:** long-running Service/exposure and Cloudflare Tunnel (§ v0.6 research #152), additional package ecosystems, predictive prefetch, broad enterprise cost center analytics, arbitrary full VM snapshot and HA multi-active. Product version assigned only by owner.

## 6. UI prototype reconciliation

User-accepted, source-reverified offline artifact: [v0.5.1 Demo](prototypes/runx-console-v0.5.1-demo.html) (SHA-256 above; byte-identical to original conversation artifact). The bounded Chromium/Node replay in [Demo evidence](evidence/v0.5.1-demo-replay.md) is synthetic and not independent usability/performance or backend proof. Its interactive fixture includes:
- exact 6-level primary + secondary navigation (13 child destinations plus direct Overview);
- desktop/mobile sidebar and drawer;
- 3-step Dockerfile/OCI→Job/Environment wizard, browser-only simulated object creation;
- Overview, workload list/history and side inspector;
- Resources/Compute/Storage/Network and Gateway subview;
- Environment/Runtime tabs and Dependencies/Cache tabs;
- Inbound cloud/WSL/SSH/Termux and Outbound Woodpecker.
HTML mock names/statuses/counters and API placeholders are illustration only. They are not backend contracts, integration availability, user test outcomes or performance baselines. PRD requirements control implementation; if demo and API/contract truth conflict, the API/contract/security authority wins and PRD is amended by proper owner decision.

## 7. Pre-freeze review and evidence gates

- **L1 adversarial review #241:** fresh reviewer must evaluate owner-approved six-menu version (not superseded five-menu draft), critical journeys, duplicated '负载 Environment' versus '环境 Environment', Dockerfile semantic boundary, dependency ecosystem support and Integration in/out distinctions.
- **Security #242:** independently validate and fix legacy Admin tenant authorization (if reproduced); a new multi-tenant console release must not advertise safe isolation if target-object ownership on legacy routes is missing.
- **Current source confidence:** #237 is CLOSED with exact-main local validation PASS (and bounded blocked DinD journey #240); #238 remains an independent P2 suspected cache bitrot recovery; neither is an automatic Product Freeze gate, and #238 cannot be called a proven leak.
- **Data ownership E3:** [field-level source matrix](evidence/v0.5.1-console-field-source-matrix.md) now documents known routes/fields, role/tenant/currentness/host-UNKNOWN. It is a source audit, not deployed host proof; assign live integration verification to L2/Version Closure before enabling actual metrics.
- **Usability E1/E4:** compare real or clearly labeled synthetic operator journeys on old Admin versus approved offline Demo; no fabricated percentage/latency improvement.
- **Deployment E2:** confirm which provider, credential, proxy, adapter and telemetry is actually composed and reachable. No green status from code alone.
- **Review terminal:** `UI_PRODUCT_REVIEW=PASS_FOR_FREEZE|CHANGES_REQUIRED|BLOCKED` from a genuinely independent actor on exact PRD blob/SHA. Only Product owner can issue final Product Freeze and approve version target/L2.

## 8. Required owner decisions

D01 **RESOLVED_BY_USER_DIRECTION:** UI refresh targets **v0.5.1**; no changes to frozen v0.4.0/v0.5.0 release scope and no import of v0.6 #152. The version number is fixed as planning identity; Product Freeze, approved issue/Task DAG, release readiness and tag are NOT implied.
D02 Dockerfile→Job newly-built Revision is a **mandatory v0.5.1 P0 release-critical path** accepted by the owner Demo direction, not an optional implementation item. Only an explicit subsequent Product-owner scope change can exclude it. Current integrated source/API evidence is insufficient to claim CJ02 PASS; L2 must bind OCI published digest to existing JobSpec and prove submit/admission/terminal (or identify the minimal additive contract), with independent real tests.
D03 R1 disposition: Maven/Gradle executable shared reuse is OUT_OF_SCOPE v0.5.1; disclose NOT_SUPPORTED, no enabled operational controls.
D04 R1 disposition: WSL/Termux execution adapters and generic SSH-host attachment are OUT_OF_SCOPE v0.5.1; display candidates as NOT_SUPPORTED, distinct from existing role-gated SSH break-glass access.
D05 Full Cache analytics and cross-backend totals: data gaps; don't block the menu architecture, but never display fabricated data.
D06 Multi-tenant release security posture: resolve #242 risk with source+runtime evidence before release; no waiver from the UI alone.

## 4A. Mandatory/conditional/unsupported matrix — P1-01/P1-03 resolution

**Authority vocabulary:** `P0_REQUIRED_TRUTH` means current supported data/function must be correct or accurately unavailable; `P0_RELEASE_BLOCKED_API` is an accepted user journey that cannot pass until contract/implementation/real tests exist; `OPTIONAL_GATED` shows only when an authorized runtime API and real deployment proof exist (NOT a release metric); `NOT_SUPPORTED` has no enabled control. The table below overrides any overbroad phrasing in CJ05–CJ07 and section 5.

| Journey/fact | Class | Owner/required PASS vs failure |
| --- | --- | --- |
| CJ01, six menus / Job and Environment | P0_REQUIRED_TRUTH | Scoped/current data; unknown/unreachable distinct from empty/zero; existing Admin and API002 |
| **CJ02 Dockerfile → published immutable RuntimeRevision → one-off Job** | **P0_RELEASE_BLOCKED_API** | Real authorized runtime image/digest binding into JobSpec, Job admission, execution and terminal/log proof on actual host. A missing route/dummy digest never passes |
| CJ03 Create/Execute/Save/Release/Resume | P0_REQUIRED_TRUTH | Authenticated `revision_id` bound to a previously admitted published RuntimeRevision; CAS + exact operation/Checkpoint/Workspace proof |
| CJ03 arbitrary raw OCI digest imported directly into Create | NOT_SUPPORTED | `ApplicationEnvironmentCreateRequestSchema` only accepts `revision_id`; internal `registerPrebuilt` is not public admission |
| CJ04 known Job/Lease/Worker, Environment/Revision/Checkpoint link | P0_REQUIRED_TRUTH | Link only owner-backed identity, scope and freshness; no inferred cross-source atomicity |
| CJ04 complete multi-resource dependency graph | OPTIONAL_GATED | Only when read contract exists; otherwise no fabricated graph |
| CJ05 local artifacts/storage inventory | P0_REQUIRED_TRUTH | Label actual FS backend, scope and date; do not advertise as global OSS/cache total |
| CJ05 gateway policy/status display | P0_REQUIRED_TRUTH | Fix/avoid hardcoded universal endpoints and false-positive rejected probe; unknown if not observed |
| CJ05 dynamic topology, live gateway and all-provider totals | OPTIONAL_GATED | Requires deployment-backed, authorized read API and currentness proof |
| CJ06 OCI/npm/PyPI released ecosystem labels, inactive cache | P0_REQUIRED_TRUTH | Code presence != mounted or reachable. No fake hit/saving when telemetry disconnected |
| CJ06 actual shared/native/origin hits, retained physical bytes | OPTIONAL_GATED | Requires composed host, tenant-safe reader, units/window/provenance; otherwise NOT_AVAILABLE |
| CJ06 Maven/Gradle cache | NOT_SUPPORTED | Never show working configuration/metrics in v0.5.1 |
| CJ07 existing provider/Worker/Lease | P0_REQUIRED_TRUTH | Show only current configured/observed identity, not guaranteed account health |
| CJ07 cloud account credential CRUD / connection test | OPTIONAL_GATED | Disabled/omitted without actual safe authorization and provider contract |
| CJ07 WSL/Termux/SSH-host attachment | NOT_SUPPORTED | Future candidate only; do not conflate SSH break-glass |
| CJ07 existing Woodpecker Agent→Lease relation | P0_REQUIRED_TRUTH | Existing CI consumer vs runx lease owner, preserve Woodpecker workflow authority |
| CJ08 tenant/role and safe operations | P0_REQUIRED_TRUTH | Target-object auth (legacy #242), CAS/CSRF/permission/typed errors; multi-tenant release denied if unverified |
| CJ09 compatibility | P0_REQUIRED_TRUTH | Existing routes retained and real browser/SSR regression, not Demo alone |

## 4B. Prebuilt OCI and Job binding decisions — P1-02/P1-03 resolution

1. `Dockerfile + authorized context` builds a published immutable OCI digest represented as a tenant-authorized `RuntimeRevision`. A Dockerfile alone is not a workload manifest; arbitrary prebuilt OCI input cannot bypass admission.
2. Environment Create currently accepts a `revision_id`, not `repository@sha256`. The only source-proven UI path is a published, already-admitted Revision; internal `registerPrebuilt` exists but a public verified registration route is not evidenced. The Demo's direct arbitrary OCI choice must be disabled/clearly NOT_SUPPORTED until explicitly approved and implemented. An existing authorized Revision identified by ID remains usable.
3. JobSpec RuntimeRef is **image + digest**, not Revision ID. A real v0.5.1 P0 flow MUST bind the published Revision's immutable image/digest to an authorized tenant-scoped JobSpec, respecting Job idempotency and actual operation status. L2 must verify the current API path, design the minimal missing bridge if needed, and specify negative tests. **CJ02 failure/absence is a release BLOCK**, not success.
4. Never use a simulated Job/result, unsigned Digest, guessed Revision, ambiguous build publication or another tenant's identity to satisfy a user-visible success claim.

## 4C. Product acceptance is NOT execution evidence — P2-03 resolution

| Required outcome | Product decision | Existing/API gap | Implementation | v0.5.1 executed evidence |
| --- | --- | --- | --- | --- |
| Six-menu UX, two Environment submenus | USER_ACCEPTED_DEMO | SSR routes mostly exist; nav rewrite pending | PENDING | NOT_RUN |
| Dockerfile → real Job | MANDATORY P0 | **BLOCKED: Revision→JobSpec tenant-safe binding** | PENDING | NOT_RUN; release-critical |
| Published Revision → persistent Environment | MANDATORY P0 | Existing `revision_id` API, lifecycle authority | Existing CP + UX adaptation pending | v0.5.1 CJ NOT_RUN |
| Resource truth, storage/network scope | MANDATORY P0 truth | Partial legacy Admin; dynamic totals missing | PENDING | NOT_RUN |
| npm/PyPI policy and cache status truth | P0 disclosure only, metrics gated | Existing v0.5 module, active mounting/read endpoint unproven | PENDING | NOT_RUN |
| Cloud/CI current integrations | P0 available-proven projection | Existing adapter routes; credentials/test not fully proven | PENDING | NOT_RUN |
| WSL/Termux/Maven executable support | NOT_SUPPORTED v0.5.1 | No admitted/safe adapter | OUT_OF_SCOPE | NOT_APPLICABLE |
| Legacy Admin multi-tenant | MANDATORY release safety | #242 source P1 risk awaiting independent runtime negatives | PENDING | NOT_RUN |

Only Product acceptance/approved bounded dependencies may freeze in Stage 1; L2 is authorized **after** Product Freeze. Real build/browser/security and full release qualification are later gates. No proof/status promotion between columns.

## 5A. API/field provenance and material unknowns — P2-01 resolution

| Data or UI claim | Current owner and route/port | Tenant/role | Scope and freshness | Known gap / fail-closed |
| --- | --- | --- | --- | --- |
| Job state/placement/logs | CP `/v1/jobs`, `/:id`, logs/evidence | Admin identity must be scoped before CP admin service token call (#242) | CP response as observed; include timestamp or unknown | CP unreachable != zero; guessed foreign ID denied |
| Env/Execution/Checkpoint | signed Application API002 `/api/v1/environments*` | viewer read / operator mutation, tenant verified; admin cross-tenant audited | operation/epoch/current owner | no guessed external Env identity; ambiguous != success |
| RuntimeRevision detail | API002 `/api/v1/runtime-revisions/:id` | tenant-authorized | published immutable identity | list/search missing on active audited routes; no picker claim |
| Node/Lease | CP `/v1/pool/nodes`, `/v1/leases` | authorized resource scope needed; global pool visibility separate decision | per-request currentness; Lease status may drift | tenant-isolation concern #242 |
| Storage | legacy Admin local FS walker + StorageBackend | global host paths sensitive; scope must be defined | only observed local fs, actual path; OSS totals UNKNOWN | complete all-backend store inventory missing |
| Network/Gateway | runx gate/network policy + Admin `/network` | never show foreign leased node/IP | configured endpoint vs actual probe with last seen; rejected call=UNREACHABLE | static deployment IP and false-positive probe require correction |
| Reuse | `composeReuseStack().startup/telemetry/storageAccounting` | private/tenant scope and integrity; never raw cross-tenant events | bounded in-process event sink only; metric window/units required | default CLI mount/read API not proven; fake metrics prohibited |
| Integrations | provider state, local Agent + Woodpecker scaler | config secrets only admin, public status gated | code/configured/available/proven are separate | WSL/Termux/SSH host and Maven not supported in v0.5.1 |

**Current material UNKNOWN:** production deployment integration/config/probes; real-user timing baseline; whether all intended entity relationships have authorized DTOs; actual live reuse composition and scoped reader; complete OSS/cache resource metering; HTML Demo is now repository-tracked with matching SHA-256 and bounded author-run smoke; **independent reviewer has not yet adjudicated the newly added HTML/field-matrix evidence**, and no actual user timing measurement exists. See [field matrix](evidence/v0.5.1-console-field-source-matrix.md) and [replay](evidence/v0.5.1-demo-replay.md). User's acceptance of Demo is intent evidence, not performance proof. Preserve an inspectable artifact before claiming independent visual interaction validation.

## 9A. Independent R0 review disposition and R1 next gate

Reviewer `#241@6083452037` exact R0 `b3934540554df4012657b6ce3b53c4f0bc638429` found:
- **P1-01:** CJ05–CJ07 mandatory vs optional ambiguity → corrected in §4A.
- **P1-02:** arbitrary prebuilt image not accepted by Env API → corrected in §4B.
- **P1-03:** CJ02 integration required, not 'conditional feature' → corrected in §4A/§4B and owner D02.
- **P2-01:** API/status/source/tenant unknown → documented in §5A.
- **P2-02:** At R1 review, Demo bytes were outside repository; now byte-identical source and bounded synthetic playback are committed and inspectable; independent currentness/review and real user outcomes remain unproven. No claimed measured UX improvement.
- **P2-03:** Product acceptance vs API vs implementation vs release tests conflation → separated in §4C.

**These are author-side attempted remediations, not verified closures.** New Fresh Reviewer must pin R1 exact PR HEAD/tree/blob and independently mark each P1/P2 CLOSED/OPEN/PARTIAL. Product Freeze still requires a separate owner checkpoint; #242 actual security concern remains a potential release blocker.

## 9. Review checklist

This R1 is intentionally **NOT FROZEN**. Fresh R1 reviewer #241@6084880494 passed the earlier R1 blob for Product-owner freeze decision, while current successor differences only correct evidence provenance/reference facts; a bounded independent currentness check of this successor is still required before Freeze. Review must cite exact commit/tree/blob, evaluate all CJ/negative cases, list P0/P1/P2 findings with counterexamples, test if six menus preserve tasks and meaningful authority, and produce accepted scope cuts. Do not treat UI Demo approval as new scope authorization for Maven/Termux or as a real-host pass. After product review PASS and owner disposition, create a freeze record; only then L2 entity/DTO/permission/wiring plan, Task DAG, L3 and code PRs. No implementation or release claims from this document.
