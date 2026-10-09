# runx Console — Six-Menu UI PRD R0

> **Status:** REVIEW_CANDIDATE / NOT_FROZEN. This file is a Product/Scope candidate following user acceptance of an **offline interactive HTML Demo** on 2026-10-09. Acceptance of a prototype IA is NOT Product Freeze, L2 approval, executable implementation validation, or approval of unimplemented connector features.
>
> **Authority and baseline:** Live source `main@d0e4dc6aa364b75a2ca9c87c5ec1b204a07fe2d6` (tree `34361a9d45540412fbd4e57a5b04baa01ea3acd3`), L1 Issue [#239](https://github.com/kaicreator-mm/runx/issues/239) successor comments E4–E7; Fresh L1 Review [#241](https://github.com/kaicreator-mm/runx/issues/241) pending; legacy Admin tenant security [#242](https://github.com/kaicreator-mm/runx/issues/242) independent. Demo SHA-256 `230efdda858e9b4033a9903f5b974c61e7ced86e9651d43545250b39442d6429`, locally generated conversation artifact `runx-console-ui-demo.html`; **not yet stored in the repository**.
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

**Create from Dockerfile** (high-value demo flow): choose an authorized Dockerfile **with its build context** or existing immutable OCI digest/revision → build with selected backend where necessary → bind final published immutable OCI `RuntimeRevision` → select **one-off Job** or **persistent Environment** → supply command/runtime compute/memory/network/tenant and any operation idempotency facts → submit through owning API → show accepted/running/terminal outcomes by polling authority. A Dockerfile alone is **not** a complete workload manifest or JobSpec. Never convert an accepted command into a fake Completed status or assume a publication-ambiguous build succeeded. Existing prebuilt immutable input is a valid alternative.

User intent to import and generate a '负载' is captured; do not assume a single Job-from-newly-built-revision public API or UI orchestration exists already. Source audit `packages/admin/src/application-api.ts:616–632` and `ui/environment-pages.ts:575–715` confirms build and Environment creation routes; Job implementation requires a scoped L2 data/contract verification, not a new runx workload DSL.

**Execution history:** original run id / attempt or Environment Execution id, owning tenant, status, start/end/update, current owner, logs/outputs/artifacts and authorized actions. Retry/cancel and repeat-on-side-effects remain governed by existing service policy.

### 2.3 Resources (资源)

- **计算:** Worker/Node/fixed pool, cloud instances, Lease, current usage versus capacity, placement reasons, provider offers and measured/estimated cost labeled separately. A **NodeImageRevision** is an infrastructure boot image, different from `RuntimeRevision` generated by user Dockerfile. Provider account configuration links to Integrations/Inbound rather than duplicating an API here.
- **存储:** source/artifact/checkpoint authoritative durable data, Object Storage/Fs backends where known, evictable shared cache's physical size and reclaim/retention. Cache eviction MUST NOT delete referenced RuntimeRevision or authoritative Checkpoint/Artifact. Current legacy Admin `/storage` scans a fixed local directory: it must be labeled as a limited local inventory and MUST NOT masquerade as full OSS+reuse capacity.
- **网络:** Egress policy, per workload network gate, live configured gateways/proxy/routes/topology/traffic and bytes. **网关** is a subview of `资源→网络`, never a top-level menu. Network page must use owner/configuration-backed endpoint/status observations; old hardcoded specific public/VPC IPs are not runx defaults and a rejected probe cannot be displayed online. Service exposure/Ingress is separately governed by v0.6 candidate #152 and not silently implemented by this UI.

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
- **云 Provider:** Alibaba ECS and Tencent CVM have existing adapters; account/auth configuration and connection proof belong here; resource inventory and leases remain in Resources/Compute.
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
| CJ03 | Dockerfile/OCI→persistent Environment | Create from published RuntimeRevision or allowed prebuilt OCI identity, Execute, Save, Save-then-Release, Resume; show correct Workspace Root/Checkpoint and current operation outcomes |
| CJ04 | Workload→resources→back | Authorized Job or Env links to known Lease/Worker/Runtime/Network/Storage facts, scoped and time-labelled; no guessed cross-tenant join or unsupported complete graph |
| CJ05 | Storage and gateway | Show specific backend, actual inventory scope, configured gateway health and network policy; unavailable probes do not display green and local fs is not total storage |
| CJ06 | Dependencies/reuse | npm/PyPI source/native/shared/origin modes are described correctly, disabled telemetry is 'not connected'; Maven is clearly not supported; cache capacity and network bytes link back to resource owner |
| CJ07 | Inbound/outbound | Cloud adapter management separate from Node/Lease usage; WSL/SSH/Termux candidates not presented as shipped; Woodpecker linked to CI Agent lease without replacing CI authority |
| CJ08 | Security/degraded | Two tenant fixtures: viewer/operator/admin with permitted and foreign IDs, attempted terminal/open/release/cancel, CP down, partial data, stale CAS, ambiguous publication; no cross-tenant leak, false success or side-effect retries |
| CJ09 | Compatibility | Old Admin deep links and existing CLI/API behavior continue; SSR remains functional on supported browsers and narrow displays with no fabricated back-end calls |

**P0 correctness zero tolerance:** false terminal success 0, unauthorized cross-tenant content/action 0, destructive action without server admission 0, showing unknown bytes/capacity as measured zero 0. User task-time/effort targets **not defined before observed baseline**; synthetic demo usability exercises remain explicitly synthetic.

## 5. Scope cut and data-source feasibility

**v0.5.1 P0 with existing adapters where code-proven:** menu IA; Overview authorized Jobs+Environments; Job details/log/evidence, Environment list/execute/save/release/resume/delete, RuntimeRevision detail by known ID, fixed-pool/lease views, Woodpecker relationship, scoped Settings. Improve UI truth, errors, tenant and responsive presentation without new semantic engines.

**Conditional Product/L2 data gaps, never fake P0 completions:** discover/list RuntimeRevisions (active API currently detail-by-ID); full workload relation graph and live deployment capability inventory; accurate OSS+Checkpoint+cache physical totals; persistent and authorized Reuse Telemetry HTTP/read API and host adapter composition; **Job-from-newly-built-digest integrated path (P0 target, acceptance BLOCKED until real API proof)**; dynamic gateway/topology; WSL/SSH/Termux host attachment; Maven/Gradle resolver-compatible reuse. For each approved gap, L2 must define owning read/mutation contract, tenant/role, failure/currentness, and real-host evidence. If absent and not approved, UI must honestly show NOT_SUPPORTED/UNAVAILABLE or omit operational controls.

**v0.5.1 explicitly excludes implementing new Maven/Gradle reuse adapters, WSL/SSH/Termux attachment runtime backends, new cloud provider families or Service/Ingress lifecycle.** UI may show unsupported candidates with clear NOT_SUPPORTED status but must not claim their availability or create inert enabled controls. The Dockerfile→Job journey is an accepted Product target requiring real end-to-end validation; not mere UI mock data.

**Explicit future scope:** long-running Service/exposure and Cloudflare Tunnel (§ v0.6 research #152), additional package ecosystems, predictive prefetch, broad enterprise cost center analytics, arbitrary full VM snapshot and HA multi-active. Product version assigned only by owner.

## 6. UI prototype reconciliation

Verified offline artifact: `runx-console-ui-demo.html` (SHA-256 above; *conversation artifact*, not GitHub source). Its interactive fixture includes:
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
- **Data ownership E3:** enumerate route/DTO field ownership for every user-critical fact including runtime id list, source status, shared reuse, network/storage totals and permission boundary.
- **Usability E1/E4:** compare real or clearly labeled synthetic operator journeys on old Admin versus approved offline Demo; no fabricated percentage/latency improvement.
- **Deployment E2:** confirm which provider, credential, proxy, adapter and telemetry is actually composed and reachable. No green status from code alone.
- **Review terminal:** `UI_PRODUCT_REVIEW=PASS_FOR_FREEZE|CHANGES_REQUIRED|BLOCKED` from a genuinely independent actor on exact PRD blob/SHA. Only Product owner can issue final Product Freeze and approve version target/L2.

## 8. Required owner decisions

D01 **RESOLVED_BY_USER_DIRECTION:** UI refresh targets **v0.5.1**; no changes to frozen v0.4.0/v0.5.0 release scope and no import of v0.6 #152. The version number is fixed as planning identity; Product Freeze, approved issue/Task DAG, release readiness and tag are NOT implied.
D02 Dockerfile→Job newly-built Revision: user-approved Demo requires this create-workload journey for Job **and** Environment. Treat it as a P0 target **unless Product owner formally scopes it out**. Current integrated source/API evidence is insufficient to claim CJ02 PASS; L2 must bind OCI published digest to existing JobSpec and prove submit/admission/terminal (or identify the minimal additive contract), with independent real tests.
D03 Is full Maven/Gradle reuse part of this UI release? Not stated as delivery deadline and not shipped; **recommended NO for first release, still visible as NOT_SUPPORTED**.
D04 Inbound WSL/SSH/Termux: navigation and ability to inspect candidates accepted, but executable adapters need independent L1/PRD scope and real-host validation.
D05 Full Cache analytics and cross-backend totals: data gaps; don't block the menu architecture, but never display fabricated data.
D06 Multi-tenant release security posture: resolve #242 risk with source+runtime evidence before release; no waiver from the UI alone.

## 9. Review checklist

This R0 is intentionally **NOT FROZEN**. Review must cite exact commit/tree/blob, evaluate all CJ/negative cases, list P0/P1/P2 findings with counterexamples, test if six menus preserve tasks and meaningful authority, and produce accepted scope cuts. Do not treat UI Demo approval as new scope authorization for Maven/Termux or as a real-host pass. After product review PASS and owner disposition, create a freeze record; only then L2 entity/DTO/permission/wiring plan, Task DAG, L3 and code PRs. No implementation or release claims from this document.
