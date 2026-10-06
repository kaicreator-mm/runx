# UX002 execution contract — Execution / History UI

> **BOUND — authoritative state.** Bound by zcode-kimi-ctrl-runx-v04 (#195) as pack `v0.4-UX002-fcd7eb4f-E1`
> to `version/v0.4.0@fcd7eb4f9de1246a32b9719be60f94ce9f87e6a0`; `PACK_CURRENT` for dispatch `v0.4-UX002-B1`.
> Q1–Q6 resolved (CONTROLLER_ADJUDICATION #110 comment 6008023363); `UX001@fcd7eb4f` bound (as-built seam
> governs). Any DRAFT/NOT-BOUND wording below describes the pre-binding state and is superseded. The builder
> re-verifies every anchor at fcd7eb4f before editing; symbol mismatch => STOP with TASK_PACK_DEFECT.


> **DRAFT / NOT BOUND / ADVISORY ONLY.** Prepared from `version/v0.4.0@701efa06d81124924005af9ff71b1672d4f7f204`
> (tree `d98d05b9f29c4783ae4ff7c06a2cc4d0718f78ef`) on prep branch `prep/v0.4-UX002` by
> `zcode-kimi-analyst-ux002`. `readiness=DRAFT_NOT_BOUND`; `UX001@PENDING_MERGE`; Q1..Q6 unadjudicated.
> A Builder executes nothing from this document until the Controller binds the pack (see MANIFEST).

**Issue** `#130`; `RISK=medium`; `REVIEW_POLICY=recommended` (independent review recommended; becomes a
completion gate only if a security-relevant change is found); `L3=optional` **but the UI STATE-MAPPING
NOTE is required in evidence**; `AGENT_FREEDOM=F2_ENGINEERING_DISCRETION for presentation/component
structure ONLY — authorization, lifecycle truth and API semantics remain F1-equivalent FIXED`;
`EXECUTOR=lower-cost LOCAL_BUILDER eligible after JIT pack` (W2-R1 §UX002 header; DISPATCH-PROTOCOL §3b R2).
Branch slug `execution-history-ui` → expected task branch `task/v0.4-UX002-execution-history-ui`.
**S4 THIRD holder — registers only after UX001 merges** (W2-R1 line 22).

---

## 1. Required end state (per kernel)

Frozen semantic kernels (W2-R1 §UX002, copied verbatim — the Builder names every test with its oracle ID):

- **UX002-K1** — displayed execution status = authoritative status; ambiguous shown as ambiguous.
- **UX002-K2** — output rendering is escaped (no HTML/script injection) and bounded.
- **UX002-K3** — viewer: no execute control; history tenant-scoped.

### K1 end state — execution truth is polled, never inferred

Every rendered execution fact derives from an API002 response observed at render/poll time:

- Submit: `POST /api/v1/environments/:envId/execute` (admin `application-api.ts:519-523`) with the
  `ApplicationExecuteRequestSchema` body (contracts `application-api.ts:805-815`; see MANIFEST
  `execution_surface_finding` for the full field truth). The response is `ApplicationAcceptedOperation`
  (`operation` + `outcome`, contracts `:817-858`) — structurally **never terminal**: the acceptance render
  shows only accepted/running (W2-R1 line 23; L2 §9 :210; PRD §6 journey 19 :532).
- Poll to terminal: the UI polls the execution result route `GET .../executions/:executionId` →
  `ApplicationExecutionResultResponse {execution, outcome}` (admin `:527`; contracts `:905-930`;
  `executionStatusMatchesApplicationOutcome` :889-903 pins ACCEPTED↔accepted, STARTED↔running,
  TERMINAL↔succeeded|failed, AMBIGUOUS↔ambiguous) and/or the nested op route
  `GET .../operations/:opId` → `ApplicationOperationPollResponse` (admin `:555`; contracts `:1035-1089`).
  **Poll-stop predicate:** `outcome.terminal === true` (only succeeded/failed, contracts `:556`) OR
  `outcome.state === "ambiguous"` — note `isExecutionTerminal` (environment.ts:259-264) counts AMBIGUOUS
  as execution-settled while the outcome stays `terminal:false` (contracts `:605-615`): ambiguous is a
  stable truth to RENDER, not a hidden success/failure; polling may continue at the page's cadence but
  must never resolve ambiguity client-side (UX002-F1).
- Exit/result: `execution.result` `{exitCode, reason}` (gateway `executionOutcome` :951-987 maps
  `exitCode !== 0` → failed with the safe reason; exit 0 → succeeded). The UI displays exitCode and
  outcome.state exactly as returned; it never re-derives success from log content.
- Running vs idle vs ambiguous: from `execution.status` (ACCEPTED/STARTED/TERMINAL/AMBIGUOUS,
  environment.ts:237) and the environment eligibility projection (`admitApplicationEnvironmentOperation`
  contracts `:1121-1127`; EXECUTE admitted only from READY + live owner + idle execution,
  environment.ts:603-616) — presentation only; the server decides (API002-K3).

### K2 end state — output is escaped AND bounded

- **Escaped**: every API-derived string (log `text`, `stream`, error messages, argv/env echo, diagnostics
  ids) passes through the shared HTML escape (`esc`/`escAttr`, pages.ts:7-18) at EVERY interpolation —
  no raw `${}` of API text into HTML, no `dangerouslySetInnerHTML`-equivalent, no client `innerHTML`
  assignment with API text (CLIENT_JS swaps `<main>` from same-origin re-renders only, pages.ts:112-133).
  Fixture corpora with HTML tags, script payloads, ANSI escapes and C0/C1 control characters must render
  inert (UX002-N4).
- **Bounded**: the rendered output is capped by a declared presentation budget (entries and/or bytes per
  stream) with a **visible truncation marker** naming the budget; the page never claims completeness
  beyond the bound. S0 carries no server-side truncation signal (contracts `:879-887`); ownership of the
  bound is the binding Q2 decision (recommended: presentation-owned).

### K3 end state — viewer read-only, tenant-scoped history

- The execute form/control is **absent from the DOM** for viewer role (omission at render time from the
  session principal via `requireRole` → `AuthCtx.user.role`, server.ts:472-517 — the same discipline UX001
  adjudicated Q4; DOM absence, not CSS/`disabled`-only hiding). History and logs remain readable
  (viewer): the read routes are `requireViewer` (application-api.ts:525-529).
- History is tenant-scoped by construction: every executions-family route resolves the environment row
  under the verified principal first (foreign/guessed envId → 404 not_visible, gateway :989-1012;
  `requireVisibleEnvironment` :781-785). The UI adds NO tenant filter of its own for non-admin;
  admin cross-tenant reads use the existing audited `?tenant=&audit_reason=` selection
  (application-api.ts:351-395) surfaced honestly if used (UX002-N3 covers the non-admin denial).

## 2. F2 freedom boundary (fixed semantics vs free presentation)

FREE (F2 — engineering discretion, recorded in the diff/state-mapping note): component/file structure
under the UX002-owned module tree; server-rendered vs client-fetch data binding (within the inherited
UX001 Q1-A inject mechanism unless re-opened); markup/CSS idioms; how the argv split is displayed;
polling cadence and progress presentation; truncation budget value and marker wording; how env entries
are edited (rows vs textarea) as long as the submitted `spec.env` is a plain string map.

FIXED (F1-equivalent — violation is a boundary stop):
1. **API-consumption-only**: execution data and mutations flow exclusively through the API002 routes;
   importing `@ecf/control-plane`, `CpClient`, or any domain/service/store module into UI code is a
   boundary violation (UX002-MN-no-domain-import).
2. **No client-side truth**: no code path renders execution success/failure from POST status, elapsed
   time, timeout expiry, or absence of error (UX002-MN-no-client-inference). Ambiguity is never
   resolved client-side.
3. **Viewer/role presentation**: controls reflect the session principal's role; the server always
   decides; eligibility hints derive only from API state via the exported pure helpers.
4. **Output discipline**: escaped + bounded rendering per K2; the truncation marker is always shown
   when the budget is hit.
5. **Stale/rejected (per Q3 adjudication)**: "current output" binds only to the execution matching the
   current owner/generation; no older row is promoted as current; no fabricated "rejected" state.
6. **Transient evidence (per Q4)**: any `signed_url` from a transient-access response is used
   response-only — displayed/linked for immediate use, never persisted in durable page state beyond
   `expires_at`, never logged, never embedded in stored markup.
7. **S4 discipline**: exactly one registration call through the UX001 seam (+ one nav entry via the
   menu registry); API002 block (server.ts:2520-2543) untouched; no NAV_GROUPS edit; no S5 edit.
8. **No platform creep**: no editor/LSP/debugger/interactive PTY terminal (W2-R1 §UX002 Forbidden
   scope); the command surface is a form + result view only (PRD §4.3 "A full browser IDE is not
   required" :287).

## 3. Scope

Owned: the execution form (argv/env/workdir/timeout/side-effects inputs with Workspace Root workdir
default disclosure), the running/finished execution view (status, stdout/stderr, exit/result), the
execution history view with owner/generation/revision-digest diagnostics, their router entries through
the UX001 seam, and their UI tests.

Not owned: UX001 components/shared seam files (edits require a recorded routing agreement), the
Environment lifecycle controls (Save/Release/Resume/Delete are UX001's), any API/domain code, the
legacy Job pages, root manifests (S5).

## 4. Evidence obligations

- **UI state-mapping note** (REQUIRED even though L3 is optional): every rendered value → exact
  authoritative DTO field/route — execution status pill (`execution.status` / `outcome.state`),
  terminal/ambiguous markers (`outcome.terminal`, `execution.status === "AMBIGUOUS"`), exit code
  (`execution.result.exitCode`), output entries (`ApplicationExecutionLogResponse.entries[].stream/text`),
  truncation marker (presentation budget constant), history diagnostics (`execution.owner_id`,
  `generation`, `agent_incarnation_id`, `op_id`, `gate_id`), revision digest (from the revision detail
  route), eligibility hints (helper outputs), workdir default (Workspace Root literal).
- Toolchain identity recorded per the inherited UX001 Q3 adjudication (Q6): fastify-inject inner loop +
  one headless-browser pass over P1/N4 with screenshots; BLOCKED-with-evidence for the browser case only
  if binaries cannot install.
- Raw `.txt` + SHA256SUMS under `verify/v0.4-ux002/`; code commit C precedes evidence commit E.
- Five gates green on the exact candidate SHA (`pnpm install --frozen-lockfile`, typecheck, focused
  admin suite, full typecheck/test); `admin.test.ts` + `application-api.test.ts` green **unmodified**.

## 5. Failure routing

W1-R1 common rules verbatim. UI-discovered API/DTO defects (wrong field, untruthful projection, missing
surface — e.g. the Q2 server-side truncation gap or the Q3 rejected-result journal) route to the
API002/API001 owner; seam/composition gaps route to UX001/WIR001 owners respectively; anything needing a
new dependency routes to the Controller. A semantic defect is never fixed silently in another owner's
module; the UI never fabricates data to cover a missing surface.
