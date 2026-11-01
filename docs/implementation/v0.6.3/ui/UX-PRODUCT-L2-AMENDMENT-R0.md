# runx v0.6.3 — UI Rebuild / Product + Architecture Amendment R0

> **STATUS: CANDIDATE, NOT FROZEN / NOT SOURCE DISPATCH**. New requirement: [#696](https://github.com/kaicreator-mm/runx/issues/696); version: [#631](https://github.com/kaicreator-mm/runx/issues/631). Source survey at `version/v0.6.3@c34592dd018a1cbb20605dd6aad8e57f8fc4e849`. Existing frozen #644 DAG not modified by this document. Existing UI implementation may be replaced; accepted business/security authorities must remain.

## User promise and execution owner

- **Web-first**: ChatGPT Web performs UX evidence review, UI implementation, schema-driven form contracts, components and page replacement, authored automated tests, self-hosted Woodpecker CI diagnosis and exact-SHA remediation. **No routine local coding.**
- **Local Agent**: only final real-environment/browser/CP/Cell/Worker/MCP/deployment E3 qualification after Web source and CI closure. An unresolved host-only blocker must be identified precisely; never call an unexecuted test PASS.
- Existing UI's visual design, markup, IA and presentation code are **not a compatibility contract**. Existing persistence, tenant boundaries, auth, authorization, CSRF, API DTOs and Jobs/Leases/Cell authority **are** contracts.

## 1. Current UI baseline and failure hypotheses

Observed at version ref:
- `packages/admin`: Fastify SSR / HTML template literals; `src/pages.ts` defines six grouped navigation roots and site-wide layout/style/JS; `src/server.ts` is a facade/composition root; route modules implement business pages.
- `src/ui/menu.ts` is the single additional module registration seam; `src/ui/environment-pages.ts` and `src/ui/console-workload-create.ts` preserve server/API truth and cannot be replaced with browser-side business authority.
- `packages/admin/README.md` describes Dashboard, Jobs, Leases, Pool, Woodpecker, Verification, Users, API Tokens and Account. v0.6 routes also include Images, Nodes, Network, Storage, Market, Audit, Environments and Executions.
- Preexisting [#239](https://github.com/kaicreator-mm/runx/issues/239) observed infrastructure-centric navigation and proposed workload-first and resource-first browsing. **This is historical insight, not proven user analytics.** No baseline end-user usability measurement is claimed.
- Risks: competing SSR page styles; configuration-specific forms spread across route files; dynamic backend capability assumptions; different states appearing as healthy, failed or completed; duplicate entry routes.

### Industry pattern references for validation, not copying

1. **Kubernetes/Rancher-class cluster consoles**: inventory → resource detail → related workloads → actions; status and rollout/readiness separated.
2. **GitLab/Woodpecker-class CI systems**: repository/pipeline/run drill-down, reproducible logs, obvious retry/stop authority; provenance and terminal states explicit.
3. **Mainstream cloud management consoles**: scoped region/Cell context, discoverable resource lists, filtered tables, form validation, preview/confirm, audit history.
4. Review actual live products/screens (or documented workflows) during UX01. Above are **research hypotheses**, not assertions that current products have been visually audited.

## 2. Target information architecture

**User orientation:** top bar contains Runx, current Cell/scope (if actually supported), identity/role, and system state. Do not advertise a scope selector without authoritative capability. Global nav is stable, grouped; second-level destinations are visible only for real routes, disabled items have a reason rather than clickable dead links.

| Group | Primary task and page families | Existing route anchors (to verify) |
| --- | --- | --- |
| 概览 Overview | live platform state, workload + resource health, attention queue, actionable diagnostics | `/`, `/reports` |
| 工作负载 Workloads | jobs, execution history, create job via READY runtime, trace artifacts/logs | `/jobs`, `/jobs/new`, `/workloads/new`, `/executions` |
| 资源 Resources | Cell/Worker/Lease/Node, cost/market, images, network/storage; object-centric drilldowns | `/leases`, `/nodes`, `/images`, `/network`, `/storage`, `/topo`, `/market` |
| 环境 Environments | environment and runtime revision creation/build/save/release/recovery | `/environments` + registered UI pages |
| 集成 Integrations | Woodpecker, MCP availability and operations if backed by authoritative API | `/woodpecker`; MCP route only when real |
| 管理 Administration | effective configuration, users/tokens/account, audit & verification | `/settings`, `/users`, `/tokens`, `/account`, `/audit`, `/reports` |

**Mandatory connected journey:** overview → workload → execution → cell/lease/worker → related network/diagnostic evidence. Filter selectors must reflect authoritative scope. Keep old deep links routed/redirected appropriately and never silently reassign unsafe methods.

## 3. User actions and back-end authority contract

| User journey | UI responsibility | Authority and negative case |
| --- | --- | --- |
| View Jobs/Leases | filter, sort, pagination, detail context, status explanation | CP/Store API is truth; tenant role restricts all objects, not just hiding buttons |
| Create Job | select verified READY RuntimeRevision, parameter form, summary/confirmation | API validates ownership, readiness, idempotency and resource constraints on submit; Queued != Completed |
| Configure Cell/Worker | schema-driven dependent fields; preview effective-config and revision | only real C01/C05 typed config API; no UI-only change to provider/SG or fabricated saved config |
| Environment lifecycle | build/poll/preview/save/release/resume; explicit operation ID | API002 operation state controls terminal; unknown/ambiguous are NOT success |
| Woodpecker | workers/capacity/busy/idle; inspect demand | Cell-aware scaler/API reports real state, not global counts passed off as local |
| MCP | list authenticated, actually implemented tools/operations and status | MCP CP ports; no second resource authority; unsupported is visible and disabled |
| Security/admin | role-aware read and operations, secret ref and credential masking | existing server RBAC + CSRF + tenant + object ownership still enforced |
| Health/cost | accurate state and measured costs, freshness and source | unknown/unavailable cannot display zero/healthy as fact |

An UI feature whose backend is unavailable is explicitly `NOT_AVAILABLE` with reason; open a **separate backend Task** with owner and tests before wiring an action. No fake front-end state engine.

## 4. Dynamic form architecture (SSR-first)

Minimal typed UI-form description **is a view projection**, not a new persistence or command model:

```ts
type FormField =
  | { key: string; kind: "text" | "secret-ref" | "integer" | "decimal"; label: string; required?: boolean; help?: string; min?: number; max?: number }
  | { key: string; kind: "choice" | "multi-choice"; label: string; options: readonly { value: string; label: string }[]; required?: boolean }
  | { key: string; kind: "boolean"; label: string; help?: string };
type FormVisibility = {
  field: string;
  when: { field: string; op: "equals" | "not-equals" | "in"; value: string | readonly string[] };
};
interface FormViewDefinition {
  id: string;
  revision: string; // pinned to authoritative DTO/config when relevant
  fields: readonly FormField[];
  rules: readonly FormVisibility[];
}
```

Required library behavior:
- Validate schema itself (duplicate/unknown/circular references, invalid allowed values, secret reflection, option values), then render with encoded attributes/text and stable ids, descriptive labels, help and field errors.
- Resolver computes visibility deterministically for validated scalar values, excludes inactive fields **from presented inputs** and server still rejects stale/forged submissions; do not silently overwrite stored values.
- Dependent options are sourced through existing authenticated admin/CP API; unavailable options fail closed, preserve entered safe values, and clearly identify missing capability.
- Server remains authoritative for validation and resource admission; form errors map to fields or explicit global error, with safe retry/idempotency.
- Mutations maintain existing CSRF and session handling. Destructive operations get danger affordance and a confirmation of target/impact. No secrets in page source, localStorage, logs or preview.
- JS enhances conditional visibility, not authorization. No-JS capability is explicit per form, with POST/roundtrip server-side evaluation when required, never deceptive silent submit.
- Accessible keyboard/focus, WCAG 2.2 AA goal; viewport >=390px does not clip required form fields/actions.

**Technology decision:** preserve SSR + progressive enhancement initially. Moving to SPA/React requires separate measured justification and L2 amendment, not an implicit redesign prerequisite.

## 5. Design system contract

Define tokens/layout primitives only once: page container and spacing scale; type ramp and table density; standard statuses `healthy`, `warning`, `error`, `unavailable`, `unknown` and operation lifecycle labels with distinct semantics; buttons `primary`, `secondary`, `danger`; filter/query, empty/loading/error, list/detail/action, dialogs and multi-step forms. Text and icon meaning must not rely on color alone.

Components must expose testable structural hooks, and users get a stable return path from detail to filtered list. No extra dead menu. Common 1440px/390px and keyboard interaction coverage.

## 6. Amendment and implementation order

Proposed independent write sets. **All are candidates until ADS Product/L2/DAG Amendment is approved and Task Issues/Claims exist.**

| Task | Goal | Proposed exclusive code ownership | Dependencies |
| --- | --- | --- | --- |
| UX01 | Current UI inventory, workflow audit, IA, spec, UX acceptance | `docs/implementation/v0.6.3/ui/**` | #696 |
| UX02 | Typed dynamic-form schema, renderer, validator, tests | new `packages/admin/src/ui-v2/forms/**`, `packages/admin/test/ui-v2/forms/**` | UX01 schema |
| UX03-A | design tokens, shell/navigation, page components | new `packages/admin/src/ui-v2/shell/**`, `packages/admin/test/ui-v2/shell/**` | UX01 |
| UX03-B | workload and environment UI domain pages | new `packages/admin/src/ui-v2/workloads/**`, `.../environments/**`, tests | UX02; APIs |
| UX03-C | Cell/resource/network/CI/management UI domains | new `packages/admin/src/ui-v2/resources/**`, `.../integrations/**`, `.../administration/**`, tests | UX02; APIs |
| UX03-I | single-owner central SSR integration and old UI migration | `packages/admin/src/pages.ts`, `packages/admin/src/ui/menu.ts`, `packages/admin/src/server.ts` and scoped integration tests (exact paths amended after audit) | UX03-A/B/C |
| UX04 | full deterministic regression + browser/permissions/migration + Woodpecker then final E3 | separate test/evidence paths, no production writer overlap | UX03-I |

Backend changes *only if missing* belong to separately owned domain/API Task packs, never UI direct DB/provider access. Keep actual frozen B01/C05/C02/M02 builders as their exclusive owners; no changes to their write sets without coordination.

## 7. Gates and honest progress

Product gate: user flows, page inventory, route/API capability matrix, UI trust boundary, old→new migration and measurable acceptance agreed.
L2 gate: form schema, SSR/no-JS, service authority, CSP/XSS/CSRF/tenant/permissions, design tokens, compatibility and code ownership frozen.
DAG gate: all exclusive source paths and blockers materialized as GitHub native Task relationships; CAS Claim one writer per path; independent exact-SHA reviews.
Code gate: Node>=24 `@ecf/admin` typecheck and Vitest unit/integration, applicable full workspace negative/regression via self-hosted Woodpecker (no GitHub Actions).
Browser/E3 last: real 1440/390 navigation, keyboard, no-JS matrix, tenant cross-access, stale config/rejected combinations, wrong-scoped actions, system unavailable, real state truth, deployment smoke, release exact-SHA qualification.

**No work already completed in another lane is voided or merged without review. UI source completion != local E3 PASS != release PASS.**
