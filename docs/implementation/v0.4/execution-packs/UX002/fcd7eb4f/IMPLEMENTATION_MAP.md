# UX002 implementation map — DRAFT / NOT BOUND (analysis base 701efa06)

> **DRAFT / NOT BOUND.** All anchors below were read at the analysis base
> `version/v0.4.0@701efa06d81124924005af9ff71b1672d4f7f204` (tree `d98d05b9f29c4783ae4ff7c06a2cc4d0718f78ef`).
> The Controller re-verifies every anchor at bind against the live integration tree (AFTER the UX001
> merge); symbol-level identity is the anchor of record, never line numbers alone. **[P]** marks
> UX001-pending surfaces (branch `origin/task/v0.4-UX001-environment-ui`, head `cd4e72f` = its pack-bind
> commit ONLY; verified `git diff --name-only 701efa0..cd4e72f` = 7 pack files, **zero implementation
> code**): the entire `packages/admin/src/ui/` tree, the menu-registry/nav seam in `pages.ts`, and the
> playwright devDependency in `packages/admin/package.json` all land with UX001's implementation merge.
> This map is preparation analysis, not Builder authorization.

## 1. UI serving model at base (the finding — unchanged from UX001's, verified at 701efa06)

- `packages/admin/src/pages.ts:1-5` — header: "Server-rendered HTML ... **No build step, no framework**".
  Helpers: `esc`/`escAttr` **:7-18 (the mandatory HTML-escape boundary for ALL API-derived output —
  UX002-K2's escape half lives here)**, `pill`, `table`, `card`, `flash`, `pager`, `refreshButton`,
  `layout` :269-385.
- Nav: `NAV_GROUPS` const :29-57 (概览 / 计算 / 网络 / 存储 / 应用 / 配置), flattened `NAV`, rendered in
  `layout()` with `opts.extraNav` appended AFTER all groups (`PageOptions.extraNav` :20-27). The only
  runtime `extraNav` array is built in `createAdminServer` (server.ts:452-454: audit + selftest entries;
  comment: "pages.ts 的 NAV 为只读共享层，经 extraNav 追加到末尾"). **[P]** UX001's adjudicated Q2 seam
  (menu registry with grouped placement + page-registration entry in `packages/admin/src/ui/`) extends
  this additively — UX002 consumes it, never edits `NAV_GROUPS`.
- Client layer: `CLIENT_JS` :90-267 — partial auto-refresh re-fetching `location.href` and swapping
  `<main>` innerHTML (:112-133, same-origin re-renders only), log-follow (:139-164), `data-refresh`/
  `data-copy` handlers. UX002 polling composes with or parallels these; nothing here infers truth.
- Routing: every page registers inline inside `createAdminServer` via `app.get/app.post`; **no router
  object at base**; the API002 S4 first-holder block sits at server.ts:2520-2543 immediately before
  `return { app, store, config }` :2545. `main()` :2548-2559 maps env → config (incl.
  `ECF_APPLICATION_ASSERTION_SECRET` :2555). **[P]** UX001 inserts the shared seam registration between
  the API002 block and the return.
- Auth for pages: `authFrom` :472-490 (cookie `ecf_session` or Bearer); `requireRole(min)` :492-517 —
  HTML pages redirect to `/login?next=` when unauthenticated, `/api/*` gets JSON 401; rank gate 403;
  per-session CSRF for POST reads `body._csrf` :507-513 (works for JSON and form bodies). `page()` :527-532,
  `csrfField` :539. `/api/v1/me` :2503-2507 returns `{username, role, tenant}`.
- Tests: vitest + fastify `app.inject`; the API002 suite composes a full in-process admin+CP stack
  (`application-api.test.ts:282-296` buildStack; `injectJson` :397-421 forwarding cookie + `_csrf`) and
  already drives an execution end-to-end (:550-603) — the exact fixture recipe UX002 reuses.
- **Toolchain [P]**: playwright devDependency exists only after UX001's Q3-granted landing in
  `packages/admin/package.json`; at 701efa06 the only UI-adjacent machinery is vitest + inject + string
  containment (zero browser/DOM-engine deps in the tree).

## 2. Proposed owned files (names inside the write set may vary at bind; siblings under the UX001-owned [P] ui/ tree — UX002 never edits UX001 files without a recorded routing agreement)

| Path | Action | Purpose |
|---|---|---|
| `packages/admin/src/ui/execution-pages.ts` (+ optional split `ui/execution-*.ts`) | create | Execution form (argv split, env rows, timeout, side_effects, workdir-with-Workspace-Root-default + relative-only guidance), running/finished execution view (status pill, stdout/stderr with escape+bound+truncation marker, exit/result), execution history with owner/generation/incarnation/op/gate diagnostics + revision-digest source; render-time role omission (viewer: no execute control) |
| `packages/admin/src/ui/client-execution.js.ts` (optional) | create | Progressive-enhancement snippet for execution polling/submit interception per CLIENT_JS conventions; contains NO terminal inference (MN-no-client-inference) |
| `packages/admin/src/server.ts` | S4 slot, additive | **The ONE registration call** through the UX001 seam [P] (+ its dependency wiring) inside `createAdminServer`, after the UX001 block and before `return { app, store, config }` :2545. **Zero deleted legacy lines; API002 block :2520-2543 untouched.** |
| `packages/admin/src/index.ts` | additive export(s) | Export the new ui module(s) |
| `packages/admin/test/ui-execution-*.test.ts` | create | TEST_MATRIX oracles (P1, N1-N4(+N4b), F1, DC-*, MN-*) over the buildStack precedent |
| `packages/admin/test/fixtures/ux002/**` | create | Public-safe crafted stdout/stderr corpora (HTML/script/ANSI/control payloads, over-budget corpora); no credentials/signed URLs |
| `docs/implementation/v0.4/l3/UX002_execution-history-ui.md` | create (optional) | Focused L3 OR the state-mapping note lives in `verify/v0.4-ux002/` — exactly one of the two is REQUIRED |
| `verify/v0.4-ux002/**` | evidence only | Raw `.txt` + SHA256SUMS, browser/DOM evidence + toolchain identity, UI state-mapping note |

Not writable: `packages/contracts/**` (S0), `packages/admin/src/application-api.ts` (API002 owner),
`packages/admin/src/users.ts`, `packages/admin/src/pages.ts` (nav goes through the [P] UX001 seam —
UX002 itself makes NO pages.ts edit), `packages/control-plane/**`, `packages/node-agent/**`,
`packages/cli/**`, root manifests/lockfile (WIR001 S5), UX001-owned ui files, legacy page regions of
`server.ts`.

## 3. Consumed API002 surface — exact anchors (admin side, 701efa06)

`packages/admin/src/application-api.ts` (read-only authority for UX002):
- `:517` GET `/api/v1/environments/:envId` — detail: the CAS source for the execute form
  (`environment.generation` / `environment.state_version`) and the current-owner/generation binding
- `:519-523` **POST `/api/v1/environments/:envId/execute`** — the execution submit route
  (`requireOperator`; `stripS0(ApplicationExecuteRequestSchema)`; operationKey `environment:execute`)
- `:525` GET `.../executions` — history (`execution:read`, requireViewer)
- `:527` GET `.../executions/:executionId` — execution result (`execution:read`)
- `:529` GET `.../executions/:executionId/logs` — output (`log:read`, requireViewer)
- `:555` GET `.../operations/:opId` — nested op poll (env-row-first visibility)
- `:559` GET `.../checkpoint/artifact` — transient evidence (checkpoint scope; Q4)
- `:577` GET `/api/v1/runtime-revisions/:revisionId` + `:579` `.../evidence` — revision-digest
  diagnostics + provenance transient access (Q4)
- `:278-288` ERROR_STATUS map — not_visible→404, forbidden→403, conflict/ambiguous→409, unavailable→503
- `:342-349` `jsonBodyString` strips `_csrf` before forwarding (session CSRF checked admin-side first)
- `:351-395` audited admin cross-tenant selection (`?tenant=&audit_reason=` consumed admin-side)
- `:464-580` `registerApplicationApiRoutes` (S4 first holder — never touched)

DTO truth the UI renders (contracts `packages/contracts/src/application-api.ts` — READ-ONLY):
- `:41` `APPLICATION_API_CONTRACT_VERSION = "0.4.0-api001-r1"` (the `api_version` form/body literal)
- `:538-545` outcome states; `:547-579` `ApplicationOperationOutcome` (**terminal only for
  succeeded/failed**); `:581-603` `applicationOutcomeFromOperation` (op phase → outcome);
  `:605-615` `ambiguousApplicationOutcome` (terminal:false — the F1 truth)
- `:805-815` `ApplicationExecuteRequestSchema` {api_version, env_id, idempotency_key,
  expected_generation, expected_state_version, spec}
- `:817-858` `ApplicationAcceptedOperation` (POST acceptance structurally nonterminal)
- `:860-869` history response; `:871-887` log entry/response (**{at, stream, text}; NO truncation
  field — Q2**); `:889-903` status↔outcome consistency; `:905-930` execution result response
- `:984-1031` `operationEnvironmentProjectionIsTruthful` (EXECUTE → environmentState READY);
  `:1035-1089` poll response
- `:98-116` durable private references + `ApplicationPrivateEvidenceSchema`;
  `:1107-1117` `ApplicationTransientEvidenceAccessSchema` {durable_ref, signed_url, expires_at}
  (**response-only; reachable only via checkpoint-artifact + revision-evidence routes — Q4**)
- `:1121-1129` `admitApplicationEnvironmentOperation` (presentation-only eligibility)

Execution-record truth (`packages/contracts/src/`):
- `job.ts:17-24` `ExecutionSpecSchema` — command (argv, min 1), timeout_seconds (REQUIRED int > 0),
  side_effects (none|idempotent|external, default none), env (string map, default {}),
  workdir (string|null)
- `environment.ts:105-127` `EnvironmentSchema` — `generation` :120, `state_version` :123 (the CAS
  fields); `:237-257` `EnvironmentExecutionSchema` — execution_id, env_id, owner_id, generation,
  agent_incarnation_id, op_id, spec, status (ACCEPTED|STARTED|TERMINAL|AMBIGUOUS — **no REJECTED;
  Q3**), gate_id, stdout_ref/stderr_ref (private refs, never inline bytes), result
- `environment.ts:259-264` `isExecutionTerminal` (TERMINAL or AMBIGUOUS — distinct from outcome.terminal)
- `environment.ts:584-658` `admitEnvironmentOperation` EXECUTE branch :603-616 (READY + live owner +
  idle execution; second-command conflict :614; ambiguous predecessor :610-613)
- `checkpoint.ts:22` `WORKSPACE_ROOT "/workspace"` (workdir default disclosure)

CP far-end truth (`packages/control-plane/src/` — read for shape truth only, never imported):
- `application-gateway.ts:808-829` `handleExecute` (env_id↔route match; canonical input hash;
  `claimOperation EXECUTE`); `:951-987` `executionOutcome` (exitCode≠0 → failed+reason; AMBIGUOUS →
  ambiguous); `:989-996` history (listHistory cap 100, no pagination params); `:998-1007` result
  (not_visible); `:1009-1039` logs (**storage.getBytes, FULL decode, line split; storage null →
  typed unavailable :1013-1015; unreadable → unavailable :1022-1027**); `:1041-1049` op poll
  (env-first visibility)
- `environments.ts:458` "expectedStateVersion is stale" (CAS conflict message)
- `environment-agent-registry.ts:185-222` in-memory evidence ring (`listEvidence`, limit 100) +
  `:300-354` stale/duplicate/conflict/ambiguous dispositions with `recordEvidence("rejected-result",
  ...)` — **the rejected-result journal NO route exposes (Q3)**
- `node-agent/src/runner.ts:108-131` `normalizeRevisionBackedWorkdir` — null/"" → workspace root;
  absolute/traversing → `REFUSED_GATED_OCI_WORKDIR_ESCAPE` typed refusal (the workdir form contract)

Test precedent (`packages/admin/test/application-api.test.ts` — green-unmodified requirement):
- `:519-603` full execution drive: execute POST :551-561 → op token + fence :563-575 →
  `admitExecution`/`recordExecutionOutcome`/`storage.put`/`completeOperation` :576-587 →
  history/result/logs assertions :589-603
- `:852` viewer execute denial row

## 4. UX001 pending surfaces [P] — re-anchor at bind after its merge

- `packages/admin/src/ui/**` [P] — the ENTIRE seam tree lands with UX001 (zero code on its branch at
  analysis time). Anchor of record: the **exported registration symbol UX001 actually lands** (pack
  sketch: `registerUiPages(app, deps)`-style + menu registry; F2 may rename). UX002 adds one module +
  ONE registration call + one nav entry via the registry.
- `packages/admin/src/pages.ts` [P] — UX001's additive menu-seam extension; UX002 consumes, never edits.
- `packages/admin/src/server.ts` [P] — UX001 inserts its registration between the API002 block
  (:2520-2543) and the return (:2545); UX002's single call goes AFTER the UX001 block.
- `packages/admin/package.json` [P] — the Q3-granted playwright devDependency (UX002 inherits per Q6;
  adds nothing).
- `packages/admin/test/ui-*.test.ts` [P] — UX001's test files; UX002's names must not collide.
- UX001 adjudications UX002 builds on (controller record #110 comment 6006863158): Q1-A consumption via
  app.inject with forwarded session cookie + `_csrf`; Q2 seam; Q3 dual toolchain; Q4 render-time role
  omission from the session principal.

## 5. Registration sketch (S4 THIRD holder; exact shape re-anchored on the landed [P] seam)

```
createAdminServer (server.ts)
  ...legacy routes.................................. untouched
  /api/v1/me | /api/v1/summary (:2503-2518).......... untouched
  API002 S4 block (:2520-2543)...................... untouched (first holder)
  UX001 S4 block [P] (second holder — seam owner)... untouched by UX002
  // UX002 S4 block (THIRD holder) — the ONLY new region:
  registerExecutionUiPages(app, { /* deps via the UX001 seam's registration signature */ })
  return { app, store, config } (:2545)
```

The dependency bundle (fetch-via-inject helper, requireRole, page, csrfField, nav registry handle) is
whatever the landed UX001 seam signature prescribes [P]; symbol mismatch with the "one additive call"
expectation => STOP TASK_PACK_DEFECT (binding Q5).

## 6. Anchors the bind MUST re-verify (drift tripwires)

1. The landed UX001 seam: exported registration symbol + menu-registry mechanism + the server.ts
   insertion point AFTER the UX001 block; API002 block :2520-2543 still verbatim.
2. `pages.ts` `esc`/`escAttr` :7-18 still the shared escape path consumed by every UX002 interpolation
   (a rewritten layout/escape helper invalidates the K2 escape map).
3. Contracts blob-era DTO fields the UI renders (`entries[].stream/text`, no truncation field;
   `EnvironmentExecution.status` enum without REJECTED; `ApplicationTransientEvidenceAccess`
   checkpoint/revision-only reachability; outcome terminal semantics) — any S0 change re-opens
   Q2/Q3/Q4 and the state-mapping note.
4. `application-api.test.ts` execution-drive precedent (:519-603) still present and green (fixture
   recipe depends on `admitExecution`/`recordExecutionOutcome` service surface).
5. Route namespace: the executions surface nests under the Environment detail context; re-grep at bind
   that no UX001 [P] or legacy route collides with the UX002 page paths; nav `active` keys don't
   collide with existing keys (`dashboard`, `jobs`, `nodes`, `leases`, `images`, `market`, `topo`,
   `network`, `storage`, `woodpecker`, `settings`, `users`, `tokens`, `reports`, `audit`, `selftest`
   + UX001's [P] keys).
