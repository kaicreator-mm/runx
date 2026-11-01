# runx v0.6.3 — Existing Admin Route / Form Migration Inventory (UX01 R0)

**Source read:** GitHub `version/v0.6.3` source files, 2026-11-01. References: #696 / draft PR #697. **Static route inventory only; no browser or endpoint test executed.** Static file paths and method signatures are proof of registration declarations, not proof that live CP capability is available.

## 1. Target user task vs existing routes

| Domain | GET / page | Existing POST actions | Migration plan |
| --- | --- | --- | --- |
| Workloads | `/` (server facade), `/jobs`, `/jobs/:id`, `/jobs/new`, `/workloads/new` | `/jobs`; `/jobs/:id/cancel` | Keep deep links; list/detail/create with semantic state; conditional form only where validated CP schema exists |
| Leases & remote access | `/leases`, `/instances/:id` | `/leases/:id/release`, `/leases/:id/ssh-open`, `/leases/:id/ssh-close`, `/leases/:id/webssh`, `/leases/:id/webssh-close` | Resource detail + danger dialogs; never expose cloud secrets, and server-side role/tenant binding is mandatory |
| Nodes & pool | `/nodes`, `/pool` | `/pool/register`, `/nodes/start`, `/nodes/:id/stop` | Capacity/worker inventory, typed registration/action form; no conflation of fixed node with cloud Cell worker |
| Images/runtime | `/images`, `/images/:id` | `/images/register`, `/images/build`, `/images/bake-full` | Image discovery/details; dynamic form fields by image/backend/provider capability; do not claim digest verified without source |
| Market | `/market` | `/market/poller/start`, `/market/poller/stop`, `/market/poller/now` | Price evidence freshness and explicit configured/unknown state |
| Network/storage | `/network`, `/storage`, `/topo` (some GETs mounted in facade) | none in read-only routes inventoried | Read-only topology, egress/proxy, artifacts and provenance; future config editor only when authoritative API verified |
| Woodpecker | `/woodpecker` | `/woodpecker/settings`, `/woodpecker/scaler/start`, `/woodpecker/scaler/stop` | Cell-aware worker readiness and scaler state; dynamic settings/constraints; danger confirm for halt |
| System config | `/settings` | `/settings/defaults`, `/settings/keys/add`, `/settings/keys/delete`, `/settings/keys/default` | Typed default/credential form; SSH material never reflected in logs; keep unchanged API values on migration |
| IAM | `/users`, `/account`, `/tokens` | `/users`, `/users/:name/:action`, `/users/:name/password`, `/account/password`, `/tokens`, `/tokens/:id/revoke` | Role-aware forms, explicit impact confirmation, no secret redisplay, server validates target tenant/role |
| Diagnostics | `/selftest`, `/topo`, `/reports`, `/audit` | `/selftest` | Read-only evidence vs explicit test start clearly separate; provenance and freshness visible |
| Environments | `/environments`, `/environments/new`, `/environments/builds/:operationId`, `/environments/:envId` | `/environments/new`, `/environments`, `/environments/:envId/save`, `.../release`, `.../resume`, `.../delete` | Context upload and build wizard, asynchronous operation states, positive evidence for READY; preview and target-specific confirm |
| Executions | `/executions`, `/environments/:envId/executions`, `.../:executionId` | `/environments/:envId/execute` | Search/filter log; verified environment/revision parameters with safe idempotency; post acceptance != terminal |
| v0.6 index | `/v06` | none | evaluate migration/redirect only after assessing existing consumers |
| MCP and Cell management | API-backed UI page route not confirmed in the above `packages/admin` route modules | not confirmed | **Capability gap**: no active UI or backend mutations should be inferred from v0.6.3 Product scope; explicitly inspect MCP/C01/C05 API registration and the CP authority before planning new route |

This table was extracted from `packages/admin/src/routes/{workloads,images,nodes,diagnostics,settings,market,woodpecker,iam,v06}-routes.ts` and `packages/admin/src/ui/{environment-pages,execution-pages}.ts`; exact read view/route source is linked via GitHub.

## 2. Dynamic form adoption ordering

**Priority P0 — safety and workflows**
- Workload create; execution create; environment create/build; provider/Cell configuration when API exists; woodpecker scaling settings; image build/register. Each must have typed dependent field rule, server verification, invalid-combination tests and safe resubmission.
- Lease release, node stop, environment release/delete, token revoke, SSH key delete, user disable/reset: **danger confirmation**, not arbitrary dynamic field proliferation; server reauthorizes target.

**Priority P1 — administration**
- Users/tokens/accounts; environment lifecycle detail actions; image selector, resource filters and settings. Form descriptors are view projections of existing schema/role/capabilities.

**Priority P2 — read-only**
- Dashboard, audit, market diagnostics, topology, logs and verification use standard list/filter/detail components; avoid unneeded edit forms.

## 3. Trust and migration constraints

1. `pages.ts` serves global shell and shared HTML helpers. **Single owner** integrates it after UX03 components are ready. Do not have UX02 and UX03 page lanes concurrently modify `pages.ts` or `server.ts`.
2. `ui/menu.ts` is the existing single module registration seam; new domain page files should reuse/adapt it, not introduce duplicate hooks with independent credentials or CP access.
3. `environment-pages.ts` and `console-workload-create.ts` already contain safety-conscious state handling and verified READY predicates. Preserve these **behaviors**, not current markup. Regressions must be tested with targeted negative fixtures.
4. Previous security concern [#242](https://github.com/kaicreator-mm/runx/issues/242): historical Admin tenant/object ownership enforcement. Before declaring UI COMPLETE, verify the current exact source and ensure wrong-tenant read and mutation attempts still fail at **server/API authority**; visually hidden controls do not pass.
5. Avoid breaking old GET detail URLs and authorized POST routes; migration map is a compatibility obligation, not a requirement to keep old visual pages.
6. Capabilities that are absent, expensive or require privileged real Cloud/CP validation remain **UNAVAILABLE/NOT_VALIDATED** until real evidence exists. No UI demo stub presented as functional behavior.

## 4. Next implementation evidence to generate at Web side

- Complete actual GET route map from server facade + read registrars and API002; test names/fixtures.
- Frozen typed UI `FormViewDefinition` and its dependency/validation negative matrix.
- Shell + overview + form components, then domain screens with narrow exclusive file ownership, each with real PR/head/CI.
- Version-SHA self-hosted Woodpecker runs, web-authorized tests and browser-related negative test fixtures.
- **Only after Web source/CI complete**: single LOCAL final 1440/390 browser + keyboard/no-JS + real deployed CP/Cell/MCP end-to-end check.

**State:** inventoried existing route declarations; UX01 source-truth audit in progress, source implementation not started, no claim of real browser or run-time verification.
