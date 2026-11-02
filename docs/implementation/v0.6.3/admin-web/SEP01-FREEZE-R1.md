# Admin-Web SEP01 Product/L2 Freeze — R1

Status: OWNER_APPROVED / FROZEN (2026-11-02).

## Owner authority

## Owner decision consumed — SEP01 R1 Product/L2 Freeze (2026-11-02)

**Owner approval:** this comment records the Owner's approval in the preceding conversation: `kaicreator-mm/runx v0.6.3 Admin-Web SEP01 R1` is accepted as the Product/L2 frozen baseline.

### Frozen identity and authority
- Parent scope: #696; Product/L2/DAG amendment: #725.
- Frozen SEP01 R1 route/screen matrix and route classification: [#725 R1 matrix](https://github.com/kaicreator-mm/runx/issues/725#issuecomment-6569401168).
- Industry workflow evidence and UX conclusions: [#725 UX research](https://github.com/kaicreator-mm/runx/issues/725#issuecomment-6569412738).
- Effective version-branch baseline read back: `version/v0.6.3@5b451d0b162b58548b37f034f6fcede7a7a5e20a`.
- Effective ADS pin: `4.18.0@2c395c55569fe2edf3f4135f12d3d069e526d0b7`; PR #639 was merged version-only and independently R2-qualified in #641.
- Current staged foundation candidate is still not integrated: PR #727 → #738 → #753, current combined head `9695a340f7083100c8195935dd36e96773567efc`; PR #757 identity candidate head `bb16a33a780ef82a7997be583f181c59bdb261ec`. These are source candidates, not CI/Review/merge PASS.

### Controller authorization now active
1. Materialize the formal SEP02/03 foundation prerequisite and SEP04-A/B/C/D as distinct Task Issues with frozen Task Packs.
2. Materialize one later central-composition Task with a single active writer for shared `server.ts`, `api.ts`, `main.ts`, static deep-link and Woodpecker composition. It must wait until #730's amended sole-writer claim has terminated and its source is integrated.
3. Preserve the #730 Owner-approved PR #757 write set exactly; no parallel Task may write those paths.
4. SEP04-A/B/C/D may execute in parallel after the common SEP02/03 foundation Task is DONE and the current JIT/Claim predicates pass. No sibling dependency is invented.
5. SEP05 #732 is a later single cutover Task, blocked by central integration and all SEP04 feature work.

### Mandatory boundaries
- Native GitHub Issue Dependencies are the live DAG; planning tables/comments do not substitute for actual `blocked_by` readback.
- No Builder source mutation before a current accepted ADS v4.18 `DISPATCH_CLAIMED`, exact-base JIT Execution Pack, native dependency completion and current §29.1 Assurance Plan binding.
- Web owns implementation, tests and self-hosted Woodpecker. Run Node>=24 syntax/AST + backend/frontend typecheck preflight before any CI.
- No GitHub Actions, paid model/API, production/cloud/Host side effects, early SSR deletion, merge to `main`, or deployment.
- This Owner decision authorizes the planning/DAG/Task admission work described above; it does not assert that native dependencies or Claims have already been written.

**Current materialization status:** SEP01 Product/L2 = OWNER_APPROVED/FROZEN; formal Task Pack/DAG materialization = IN_PROGRESS; native dependencies = NOT_YET_READ_BACK; accepted Builder Claims = NOT_YET_ACCEPTED.

## Frozen Product/L2 matrix

# SEP01 Product/L2 route-to-screen parity matrix R1 — OWNER FROZEN (2026-11-02)

This matrix is the Owner-approved SEP01 Product/L2 freeze. The earlier proposal wording in the source discussion is historical and is superseded by Owner decision #725 comment 6569657153. This freeze defines product/architecture scope; it does not itself materialize native Issue Dependencies, current JIT Execution Packs, or accepted Task Claims.

### Frozen source sets and current standalone UI surface

- Legacy exact route oracle: **98 distinct verb+path entries**, immutable at #753 base `9695a340f7083100c8195935dd36e96773567efc`, from `packages/admin/test/route-inventory.test.ts`. Keep the original T09/CQ05A/B behavioral/security assertions; do not refresh counts or hashes to silence a failure.
- Current Admin-Web browser routes at PR #757 HEAD `bb16a33a780ef82a7997be583f181c59bdb261ec`: `/`, `/jobs`, `/capabilities`, `/settings`, `/audit`, `/resources`, `/users`, `/environments`, `/executions`, `/tokens`, `/integrations`, `/images`, `/ssh-keys`, `/pool`, `/search`, `/account`.
- Current documented successor JSON set: **35 exact method+path entries** in `packages/admin/test/admin-web-route-freeze-delta.test.ts`. The local R2 report records runtime delta 133 total = 98 legacy + 35 successor, no legacy missing / no unexpected additions. This is PRECI evidence, not a Woodpecker check; GitHub currently exposes no status check on #757's exact SHA.

The 35 successor routes currently documented are:
```
GET /api/v2/admin/audit
GET /api/v2/admin/bootstrap
GET /api/v2/admin/capabilities
GET /api/v2/admin/images
GET /api/v2/admin/identity/forms
GET /api/v2/admin/jobs
GET /api/v2/admin/leases
GET /api/v2/admin/settings/defaults
GET /api/v2/admin/ssh-keys
GET /api/v2/admin/summary
GET /api/v2/admin/tokens
GET /api/v2/admin/users
GET /api/v2/admin/woodpecker/settings
GET /api/v2/admin/woodpecker/status
GET /api/v2/admin/jobs/:id
GET /api/v2/admin/jobs/:id/logs
GET /api/v2/admin/pool
POST /api/v2/admin/images/register
POST /api/v2/admin/users/:name/status
POST /api/v2/admin/users/:name/password
POST /api/v2/admin/account/password
POST /api/v2/admin/login
POST /api/v2/admin/logout
POST /api/v2/admin/settings/defaults
POST /api/v2/admin/ssh-keys
POST /api/v2/admin/ssh-keys/default
POST /api/v2/admin/ssh-keys/delete
POST /api/v2/admin/tokens
POST /api/v2/admin/tokens/:id/revoke
POST /api/v2/admin/users
POST /api/v2/admin/woodpecker/scaler/start
POST /api/v2/admin/woodpecker/scaler/stop
POST /api/v2/admin/woodpecker/settings
POST /api/v2/admin/jobs/:id/cancel
POST /api/v2/admin/pool/register
```

### Legacy UI journey → current screen → parity decision

| Legacy route/action family | Current Admin-Web equivalent | Status / remaining decision |
|---|---|---|
| `GET /`, `GET /search` | `/`, `/search?q=` | Implemented. Search is deliberately scoped to the current authorized Jobs + Lease feeds, not a global full-text index. |
| `GET /login`, `POST /login`, `POST /logout` | standalone login/logout via JSON session endpoints | Implemented; retain existing LoginGuard, HttpOnly session, CSRF, safe return path and JSON-only 401 behavior. |
| `GET /jobs`, `GET /jobs/:id`, `POST /jobs/:id/cancel` | `/jobs` list/detail/log/cancel | Implemented in candidate; cancellation remains requested/accepted, not claimed completed. |
| `GET /jobs/new`, `GET /workloads/new`, `POST /jobs`, `POST /workloads/new`, `POST /api/v1/jobs/from-revision` | no equivalent new create-job flow yet | **Gap:** schema-driven create flow, READY/revision/tenant/idempotency checks, pre-submit summary and safe replay. |
| `GET /leases`, `GET /instances/:id` | `/resources` Lease inventory | Read-only partial. Need resource/instance detail and object relation context. |
| `POST /leases/:id/release`, `ssh-open`, `ssh-close`, `webssh`, `webssh-close` | none | **Gap:** role/tenant recheck, explicit confirmation, time-bounded access, audit, no credential reflection. |
| `GET /pool`, `POST /pool/register` | `/pool` | Inventory + guarded registration implemented; Agent online stays UNKNOWN until heartbeat. |
| `GET /nodes`, `POST /nodes/start`, `POST /nodes/:id/stop` | no equivalent lifecycle flow | **Gap:** distinguish fixed nodes from cloud Cell workers; guarded start/stop and truthful readiness. |
| `GET /images`, `GET /images/:id`, `POST /images/register` | `/images` | List/register implemented. |
| `POST /images/build`, `POST /images/bake-full` | none | **Gap:** image build/bake workflow, operation progress and evidence; no cloud side effect until server-side admission and explicit confirmation. |
| `GET /environments`, `GET /environments/:envId`, `GET /environments/new`, `GET /environments/builds/:operationId` | `/environments` | Read-only list projection only. |
| `POST /environments`, `/new`, `/:envId/save`, `release`, `resume`, `delete`; `POST /api/v1/environments` and lifecycle endpoints | none in new UI | **Gap:** schema-driven create/build/save/release/resume/delete, revision/generation fences, idempotency, async operation status and explicit destructive confirmation. Existing API002 remains authority. |
| `GET /executions`, `GET /environments/:envId/executions[/...]`, `GET /api/v1/builds/:operationId`, checkpoint/log/artifact endpoints; `POST /environments/:envId/execute`, `POST /api/v1/builds[/context]` | `/executions` currently only environment picker/read projection | **Gap:** execution detail, logs/artifacts, create/execute form, context upload and true queued/running/terminal operation tracking. |
| `GET /woodpecker`, `POST /woodpecker/settings`, scaler start/stop | `/integrations` | Status/settings/scaler controls implemented; preserve write-only secrets, audit and explicit confirmation. |
| `GET /settings`, `POST /settings/defaults`, key add/default/delete | `/settings` + `/ssh-keys` | Defaults + public SSH key lifecycle implemented; confirm every old setting key has a real new destination and never expose private material. |
| `GET /users`, `POST /users`, `POST /users/:name/:action`, `POST /users/:name/password`, `GET /account`, `POST /account/password` | `/users` + `/account` | Identity actions implemented at #757 candidate; P2 username bounds mismatch must be fixed before parity closure. |
| `GET /tokens`, `POST /tokens`, `POST /tokens/:id/revoke` | `/tokens` | Implemented; token shown once only, role and revoke authority remain server-side. |
| `GET /audit` | `/audit` | Read-only audit view implemented; retain pagination/redaction/tenant/role contract. |
| `GET /reports`, `GET /reports/:file`, `GET /selftest`, `POST /selftest` | no equivalent report/diagnostic screen | **Gap:** safe report listing/download, path traversal/XSS defense, provenance/freshness, and explicit separation between viewing evidence and starting a diagnostic. |
| `GET /network`, `GET /storage`, `GET /market`, `GET /topo` and `POST /market/poller/*` | none | **Gap:** migrate authoritative read views and poller controls or explicitly retire only after product decision; do not invent network/storage/market data. |
| `GET /v06`, `GET /api/v1/me`, `/api/v1/summary`, environment/runtime-revision APIs and all other existing `/api/v1/**` endpoints | capability page / same existing APIs | Preserve existing public/API contracts; explicitly classify API routes separately from SSR pages. No second CP authority. |

### Frozen implementation partition

- **SEP04-A / #728 — resources:** lease/instance detail + guarded release/SSH/WebSSH, node lifecycle, network/storage/topology and image build/bake. Existing #738/#753/#757 resource screens are candidate foundations; avoid rewriting them. Use disjoint backend API module and screen subdirectories; central route/nav composition gets one later integration writer.
- **SEP04-B / #729 — environments/executions:** create/build/save/release/resume/delete/execute, revision/generation/idempotency and async status/log/artifact screens. Reuse API002 authority; no direct CP calls.
- **SEP04-C / #730 — identity:** current #757 sole writer for its exact Owner-amended paths; first repair username validation to canonical `[A-Za-z0-9_.-]{2,48}` and add a two-character user status/reset regression.
- **SEP04-D / #731 — integrations/diagnostics:** Woodpecker/MCP authoritative capability status, audit/report/verification/selftest. Existing Woodpecker/SSH/audit screens are candidate foundations; do not duplicate them.
- **One integration writer only** for `server.ts`, `main.ts`, shared `api.ts`, shell/nav and CI composition. Feature lanes may not overlap these shared files or each other's exclusive screen/API paths.
- **SEP05 / #732:** only after all route/action rows are implemented or explicitly retired, replace browser roots/deep links atomically, remove SSR presentation code, retain required JSON/public APIs and all security/behavioral tests with new-browser equivalents.

### Frozen constraints and mandatory implementation acceptance

1. At the SEP05 cutover, classify every one of the 98 exact legacy verb+path entries as `NEW_UI_SCREEN`, `PRESERVED_PUBLIC_JSON_API`, `COMPATIBILITY_API_WITH_SUNSET`, or `OWNER_APPROVED_RETIREMENT`. The current family-level matrix is the frozen planning map; #732 must publish the exact per-route reconciliation. No route is retired without explicit Owner-approved disposition.
2. The 35 existing successor JSON method+path entries are frozen. Additional endpoints for #728/#729/#731 must remain within their frozen Task Pack scope and preserve role/session/CSRF, tenant/object ownership, revision/idempotency where relevant, audit, typed errors/status and zero-side-effect negative tests.
3. The current browser route set and direct-link behavior are frozen as the starting map. #760 owns the single final router/navigation composition; every navigation item must resolve to a real screen or a disabled item with a truthful reason.
4. Preserve all 98 legacy route and behavioral oracles until SEP05 explicitly substitutes the final new-UI route and security matrix. The historical T09 failure must be reconciled by set-level evidence, not weakened assertions.
5. The Task Pack set and planned DAG are frozen in #725 comments 6569708413 and 6569718591. #730 retains its exact Owner-approved exclusive write set; central integration files have one later writer. Native Issue Dependency edges, current JIT packs, §29.1 Assurance Plan currentness and accepted single-writer Claims must be materialized and read back before any SEP04 source mutation.

**Current decision:** `OWNER_APPROVED / FROZEN` by Owner decision #725 comment 6569657153. This Product/L2 freeze authorizes the Controller to materialize the Task DAG and lawful admission; it is not itself a Builder Claim. #728–#732 remain non-dispatchable until native dependencies, current JIT/§29.1 assurance and accepted Claims are read back. No early SSR deletion, `main` merge, production deployment or Host effect is authorized.

## UX evidence and design principles

## UX01 industry workflow evidence — three official product families (2026-11-02)

This supplements the existing candidate Product/L2 document's stated research hypotheses. It is a workflow-pattern review from official documentation, not a claim of measured usability or pixel-level visual audit.

| Reference family | Observed documented workflow | Runx design implication |
|---|---|---|
| Rancher cluster management | Cluster inventory → select cluster / Explore → cluster dashboard showing nodes, memory, events and resources. The cluster context is retained while navigating into its resources. | Keep effective deployment/tenant context explicit; inventory rows should open a real object detail page, and related Worker/Job/Lease/network evidence should be navigable from that detail. Do not invent a scope selector if the server does not expose an authoritative selector. |
| GitLab CI/CD | Filter pipeline lists by branch/status/source; open a pipeline to see its jobs graph; select a job to inspect its log; cancel running work or retry failed work from the relevant detail view. | Preserve the Jobs list → Job detail → bounded logs/action hierarchy. Place cancel/retry beside the object and state that determines eligibility, show confirmation, and distinguish accepted/requested from terminal completion. |
| AWS CloudFormation / EC2 console | Resource creation is wizard-driven with defaults and sectioned settings; review page summarizes configuration before launch; validation errors stop provisioning; operation/event views expose progress. EC2 launch has a summary panel that links back to configuration sections. | Use backend-described dynamic forms, sensible validated defaults, conditional fields, a final summary/diff and explicit confirmation for resource-creating actions. After submit, show operation ID and authoritative progress rather than optimistic success. |

Official sources:
- Rancher: https://ranchermanager.docs.rancher.com/how-to-guides/new-user-guides/manage-clusters/access-clusters
- Rancher UI Extensions / Cluster Explorer forms: https://extensions.rancher.io/internal/getting-started/ui-walkthrough
- GitLab pipelines: https://docs.gitlab.com/ci/pipelines/
- GitLab job logs: https://docs.gitlab.com/ci/jobs/job_logs/
- AWS CloudFormation console wizard / review and create: https://docs.aws.amazon.com/AWSCloudFormation/latest/UserGuide/cfn-console-create-stack.html
- AWS EC2 launch wizard / summary: https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/ec2-launch-instance-wizard.html

### Product conclusions for SEP01

1. **Navigation is object- and task-oriented:** stable left navigation by domain; global scope and identity stay visible; list → detail → related objects → allowed actions is the default path.
2. **Dynamic forms should be progressive, not one giant JSON editor:** show only fields supported by the backend schema/capability; preserve entered values on validation failure; separate advanced settings; show a review/impact step before mutations.
3. **Async work is a first-class object:** submitted/accepted, queued/running, succeeded/failed/cancelled are distinct. A successful HTTP response is not proof of operation completion.
4. **Actions are state/role-aware:** cancel/retry/release/reset appear only when current authoritative state and role permit; server rechecks all conditions and audits every mutation.
5. **Responsive behavior:** keep search and primary navigation reachable at narrow widths, but do not collapse the task hierarchy into hidden-only controls.

These are common workflow patterns to adapt to Runx's actual domain contracts; do not copy unrelated features or create new authority. This evidence is part of the Owner-frozen SEP01 baseline; it is not measured usability or a pixel-level visual audit.

## Durable planning artifacts

- Task Pack set: https://github.com/kaicreator-mm/runx/issues/725#issuecomment-6569708413
- Formal DAG: https://github.com/kaicreator-mm/runx/issues/725#issuecomment-6569718591
- Version baseline: version/v0.6.3@5b451d0b162b58548b37f034f6fcede7a7a5e20a
- ADS pin: 4.18.0@2c395c55569fe2edf3f4135f12d3d069e526d0b7

This document records the frozen product/architecture scope only. Native GitHub Issue Dependencies, currentness-bound JIT Execution Packs and accepted Claims remain separate required execution facts. It does not authorize early SSR deletion, main merge, production deployment or Host effects.
