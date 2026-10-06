# UX001 implementation map — DRAFT / NOT BOUND (analysis base eab6c294)

> **DRAFT / NOT BOUND.** All anchors below were read at the analysis base
> `version/v0.4.0@eab6c294e638961d24fffb3c2bece0e468ab0838` (tree `409de44eaec6018e66ff5aa7c2fe39b702fd78f7`).
> The Controller re-verifies every anchor at bind against the live integration tree (AFTER the WIR001
> merge); symbol-level identity is the anchor of record, never line numbers alone. **[P]** marks
> WIR001-pending surfaces (branch `origin/task/v0.4-WIR001-composition-convergence`, head `6d360a7`,
> bound pack `v0.4-WIR001-eab6c294-E1`): WIR001's diff touches ZERO files under `packages/admin/src`
> (verified `git diff --stat origin/version/v0.4.0..FETCH_HEAD`), so admin anchors are expected stable;
> CLI/root anchors WILL shift. This map is preparation analysis, not Builder authorization.

## 1. UI serving model at base (the finding)

- `packages/admin/src/pages.ts:1-5` — header comment: "Server-rendered HTML ... Plain template literals +
  a tiny layout shell; progressive enhancement via a small vanilla JS refresh snippet. **No build step,
  no framework** (matches the repo's native-TS philosophy)." Helpers: `esc`/`escAttr` :7-18, `pill`
  :387-391 (STATE_LABEL map :60-68), `flash` :393-396, `table` :398-404, `card` :406-408, `pager`
  :414-439, `paginate` :442-447, `refreshButton` :449-452, `layout` :269-385.
- Nav: `NAV_GROUPS` const :29-57 (概览 / 计算 / 网络 / 存储 / 应用 / 配置), flattened `NAV` :57, rendered
  in `layout()` :272-278 with `opts.extraNav` items appended AFTER all groups (`PageOptions.extraNav`
  :26). `createAdminServer` builds the only runtime `extraNav` array (server.ts:452-454; comment:
  "pages.ts 的 NAV 为只读共享层，经 extraNav 追加到末尾").
- Client layer: `CLIENT_JS` :90-267 — partial auto-refresh polling `location.href` and swapping
  `<main>` innerHTML (:112-133), log-follow (:139-164), failure dot via `/api/v1/summary` (:168-191),
  danger-confirm + input memory (:194-206), `data-refresh`/`data-copy` handlers. Any UX001 polling
  composes with or parallels these; nothing here infers lifecycle truth.
- Routing: every page registers inline inside `createAdminServer` via `app.get/app.post`
  (server.ts:548 login through :2499 audit); **no router object / no registration seam exists**; the
  API002 S4 first-holder block sits at :2520-2543 immediately before `return { app, store, config }`
  :2545. `main()` :2548-2559 maps env → config (incl. `ECF_APPLICATION_ASSERTION_SECRET` :2555).
- Auth for pages: `authFrom` :472-490 (Bearer → `resolveApiToken`, else cookie `ecf_session` →
  `getSession`); `requireRole(min)` :492-517 — unauthenticated GET non-`/api/*` redirects to
  `/login?next=` :496-500 (HTML pages), `/api/*` gets JSON 401; rank gate 403 page :503-505; per-session
  CSRF for POST reads `body._csrf` :507-513 (works for JSON and form bodies alike). `page()` :527-532,
  `csrfField` :539, `audit` :542-544. `/api/v1/me` :2503-2507 returns `{username, role, tenant}`.
- Tests: vitest + fastify `app.inject`; HTML assertions are plain `expect(page.body).toContain(...)`
  (`admin.test.ts:291,310,542`); the API002 suite composes a full in-process admin+CP stack
  (`application-api.test.ts:197-296` — `Stack` :197-210, `buildStack` :282+, `injectJson` :397-421
  forwarding cookie + `_csrf`).

**No browser/DOM toolchain exists** (grep playwright|puppeteer|jsdom|happy-dom|linkedom = 0 hits across
root + package manifests + vitest configs) — binding Q3.

## 2. Proposed owned files (names inside the write set may vary at bind)

| Path | Action | Purpose |
|---|---|---|
| `packages/admin/src/ui/menu.ts` (or `ui/router.ts`) | create | The S4 shared router/menu seam UX001 owns: nav-entry registration (grouped placement extending the `extraNav` plumbing, PageOptions pages.ts:20-27) + page-registration entry consumed once by `createAdminServer`; UX002 registers through it later with one call |
| `packages/admin/src/ui/environment-pages.ts` (+ optional split `ui/environment-*.ts`) | create | List / Create / Detail page handlers: render from API002 responses (adjudicated Q1 mechanism — app.inject through the real routes or same-origin client fetch), role-conditional controls, operation-progress section polling to terminal, Workspace disclosure, purge banner, typed-error rendering |
| `packages/admin/src/ui/client-environment.js.ts` (optional) | create | Progressive-enhancement snippet for faster op polling / submit interception, composed with existing CLIENT_JS conventions; contains NO lifecycle inference (MN-no-client-inference) |
| `packages/admin/src/server.ts` | S4 slot, additive | One registration region: build the UX001 deps, invoke the seam's registration immediately after the API002 block (:2533-2543) and before :2545; extend the `extraNav` wiring (:453) only as the seam requires. **Zero deleted legacy lines; API002 block untouched.** |
| `packages/admin/src/pages.ts` | additive only | Shared-layer extension for the menu seam (e.g. grouped extraNav support or an exported registry parameter in `layout`/`PageOptions`); existing `NAV_GROUPS` rows, helpers and CSS untouched |
| `packages/admin/src/index.ts` | additive export(s) | Export the new ui module(s) (file is 5 re-export lines at base) |
| `packages/admin/test/ui-*.test.ts` | create | TEST_MATRIX oracles (P1/P2/N1-N3/F1-F4, DC-*, MN-*) over the buildStack precedent |
| `packages/admin/test/fixtures/ux001/**` | optional | Public-safe fixtures; no credentials/signed URLs |
| `docs/implementation/v0.4/l3/UX001_environment-management-ui.md` | create (optional) | Focused L3 OR the state-mapping note lives in `verify/v0.4-ux001/` — exactly one of the two is REQUIRED |
| `verify/v0.4-ux001/**` | evidence only | Raw `.txt` + SHA256SUMS, browser/DOM evidence + toolchain identity, UI state-mapping note |
| `packages/admin/package.json` (+ lockfile) | conditional | ONLY if binding Q3-A is adjudicated: the granted playwright devDependency, coordinated with the WIR001 owner (S5) |

Not writable: `packages/contracts/**` (S0), `packages/admin/src/application-api.ts` (API002 owner),
`packages/admin/src/users.ts`, `packages/control-plane/**`, `packages/cli/**` and root manifests
(WIR001 S5), legacy page regions of `server.ts`/`pages.ts`.

## 3. Consumed API002 surface — exact anchors (admin side, eab6c294)

`packages/admin/src/application-api.ts` (read-only authority for UX001):
- `:501` GET `/api/v1/environments` — list → `ApplicationEnvironmentListResponse`
- `:503-507` POST `/api/v1/environments` — create (`ApplicationEnvironmentCreateRequestSchema`: api_version,
  idempotency_key, revision_id, workspace, compute, network — contracts :789-801)
- `:509` GET `/api/v1/environments/:envId` — detail view
- `:523-527` POST `.../save` (action `save`); `:529-533` POST `.../release` (action `save_then_release`);
  `:535-539` POST `.../resume` (action `resume_current`); `:541-545` POST `.../delete` (action `delete`) —
  all `ApplicationLifecycleMutationRequest` (contracts :974-982: api_version, action, env_id,
  idempotency_key, expected_generation, expected_state_version) via `lifecycleBody` :568-589
- `:547` GET `.../operations/:opId` — **the nested poll route** (API002 bound Q4-A: environment row
  resolved+authorized FIRST; foreign envId → 404 without touching the op row)
- `:549` GET `.../checkpoint` — `ApplicationCheckpointSummaryResponse`; `:551` GET `.../checkpoint/artifact`
  — transient evidence access (response-only signed URL, contracts :1100-1115 — UI must never persist it)
- `:555-559` POST `/api/v1/builds` (build create); `:561` GET `/api/v1/builds/:operationId` (build status);
  `:563`/`:565` GET `/api/v1/runtime-revisions/:revisionId`(/evidence)
- `:270-280` ERROR_STATUS map — not_visible→404, forbidden→403, conflict/ambiguous→409, unavailable→503
- `:334-341` `jsonBodyString` strips `_csrf` before forwarding (session CSRF is checked admin-side by
  `requireRole` before the handler runs — server.ts:507-513)

DTO truth the UI renders (contracts `packages/contracts/src/application-api.ts` — READ-ONLY):
- `:707-769` `ApplicationEnvironmentView` — {environment, owner?, allocation{allocated, allocation?},
  checkpoint{status, current_checkpoint?}, **purge_pending** :714, **workspace{root:"/workspace",
  excluded_metadata[11]}** :715/:90-96}; list `:771-777`, detail `:779-787`
- `:536-577` operation outcome states + `terminal` only for succeeded/failed; `:603-613` ambiguous;
  `:815-856` POST acceptance NEVER terminal; `:1033-1087` poll response {operation, outcome,
  environment_state} with the lifecycle-truth projection `:984-1031`
- `:651-684` checkpoint statuses (current/absent/missing/corrupt/wrong_environment/wrong_runtime/
  unavailable); `:686-688` `checkpointStatusPermitsResume` (= status==="current")
- `:1121-1127` `admitApplicationEnvironmentOperation` (presentation-only eligibility), `:1136-1146`
  tombstone helpers; `:425-534` safe error vocabulary; `:477-484` pinned not_visible shape
- Create inputs: `BuildRequestSchema`/`BuildSourceSchema` `packages/contracts/src/runtime-revision.ts:98-123`
  (context_ref "tenant-scoped object key, never a client path", context_hash, dockerfile_path, platform,
  args, secrets refs); `admitBuildRequest` :124-135; `WORKSPACE_ROOT "/workspace"`
  `packages/contracts/src/checkpoint.ts:22`; Environment states `environment.ts:95-103`
  (CREATING/READY/SAVING/RELEASING/RESUMING/DELETING/DELETED)

## 4. WIR001 pending surfaces [P] — re-anchor at bind after its merge

- `packages/cli/src/commands/admin.ts:156+` [P] — WIR001 ADDS `applicationAssertionSecret:
  ctx.env.ECF_APPLICATION_ASSERTION_SECRET ?? undefined` (+ KEY_ID) so a CLI-launched admin can serve a
  live API002 channel; at base only `main()` maps the env (server.ts:2555). UX001 browser evidence may
  use `createAdminServer`-constructed stacks (inject or listener) regardless.
- `packages/cli/src/compose.ts:216+` [P] — capability fail-closed config groups (`gate`/`build`/
  `principalChannel`/`environments`) + composition warnings; CP-side `composition.ts`/`config.ts`
  [P] registrations. UX001 consumes none of this directly — it only changes what a fully-assembled
  deployment admits (a disabled capability surfaces to the UI as typed errors on the API002 routes,
  which the UI must render truthfully).
- `docs/implementation/v0.4/execution-packs/WIR001/eab6c294/` [P] — the WIR001 bound pack lands with the
  merge; its MANIFEST line "packages/admin/src/server.ts # S4: API002 owns its registration; UX001/UX002
  own router/menu — WIR001 touches admin only through config/env at the CLI boundary" is the recorded
  handoff UX001 implements against.
- Verified at analysis base via `git diff --stat origin/version/v0.4.0..FETCH_HEAD`: WIR001 touches NO
  `packages/admin/**` file — UX001's admin anchors are stable across the merge; `pnpm-lock.yaml` /
  root config [P] may shift (Q3 carve-out coordination).

## 5. Registration sketch (S4 second holder; exact shape is adjudicated Q2)

```
createAdminServer (server.ts)
  ...legacy routes (:548-2499)...................... untouched
  /api/v1/me | /api/v1/summary (:2503-2518)......... untouched
  API002 S4 block (:2520-2543)...................... untouched (first holder)
  // UX001 S4 block (SECOND holder) — the ONLY new region:
  const ui = createEnvironmentUi({ fetchViaRoute: (m,u,b) => app.inject(...) })  // Q1-A: cookie-forwarded
  registerUiPages(app, { ui, requireRole, page, csrfField, extraNav, config })    // Q2 seam
  return { app, store, config } (:2545)
```

UX002 later adds exactly one module + one `registerXxxUiPages(...)` call through the same seam
(nav entry via the menu registry; never a direct `NAV_GROUPS` edit by UX002 if Q2-A is bound).

## 6. Anchors the bind MUST re-verify (drift tripwires)

1. `registerApplicationApiRoutes` block position/shape (server.ts:2520-2543) — must be found verbatim.
2. `pages.ts` `PageOptions`/`layout` signature (:20-27, :269-385) and `NAV_GROUPS` (:29-57) — additive
   seam must still compose; a rewritten layout invalidates Q2's answer.
3. Contracts blob `2a55c8fc...`-era DTO fields the UI renders (`purge_pending`, `workspace`,
   checkpoint statuses, outcome states) — any S0 change re-opens the state-mapping note.
4. `[P]` WIR001 surfaces above, against the merged tree.
5. Route namespace: no legacy route collides with `/environments*` (nav list verified at base —
   pages.ts:31-56; re-grep at bind).
