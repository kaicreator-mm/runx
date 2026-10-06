# LOCAL_AGENT_PROMPT — UX002 Execution / History UI (executor guidance, subordinate to the bound pack)

> **BOUND — authoritative state.** Bound by zcode-kimi-ctrl-runx-v04 (#195) as pack `v0.4-UX002-fcd7eb4f-E1`
> to `version/v0.4.0@fcd7eb4f9de1246a32b9719be60f94ce9f87e6a0`; `PACK_CURRENT` for dispatch `v0.4-UX002-B1`.
> Q1–Q6 resolved (CONTROLLER_ADJUDICATION #110 comment 6008023363); `UX001@fcd7eb4f` bound (as-built seam
> governs). Any DRAFT/NOT-BOUND wording below describes the pre-binding state and is superseded. The builder
> re-verifies every anchor at fcd7eb4f before editing; symbol mismatch => STOP with TASK_PACK_DEFECT.


> Repository artifact per EXECUTION_PACK_STANDARD §3.1. This is NOT a chat handoff contract and NOT
> user-visible invocation authority. Execute it only against the CONTROLLER-BOUND version of this pack
> (readiness != DRAFT_NOT_BOUND, UX001@PENDING_MERGE replaced, Q1..Q6 adjudicated); the bound
> EXECUTION_CONTRACT/MANIFEST win on any divergence.

## Mission

Build the Environment execution surface for the admin Web UI: an explicit command form (argv/env/
workdir/timeout/side-effects), a truthful running/finished execution view (stdout/stderr escaped and
bounded with a truncation marker, exit/result), and an execution history with owner/generation/
revision-digest diagnostics — as components SEPARATE from UX001, registered through the UX001 ui seam
with exactly ONE additive call. Issue #130; branch slug `execution-history-ui`.

## Non-negotiables (stop conditions)

1. **Nothing executes before the Controller binds this pack** (readiness must not be DRAFT_NOT_BOUND;
   UX001 must be merged). Re-verify every IMPLEMENTATION_MAP anchor at your actual base; symbol
   mismatch => STOP `TASK_PACK_DEFECT`, never a fuzzy re-anchor.
2. **API-consumption-only**: execution data/mutations flow exclusively through the API002 routes
   (inherited UX001 Q1-A: fastify `app.inject` with the forwarded session cookie + `_csrf`). Never
   import `@ecf/control-plane`, `CpClient`, or any service/store module. Never touch
   `packages/admin/src/application-api.ts`, contracts, control-plane, node-agent, CLI, root manifests.
3. **No client-side truth**: render only what the API returned. POST acceptance is never success;
   terminal only via `outcome.terminal === true`; ambiguous renders as ambiguous and is never
   resolved client-side; no timeout-expiry/elapsed-time/absent-error inference.
4. **Escape everything, bound the output**: every API-derived string passes `esc`/`escAttr`
   (pages.ts:7-18) at every interpolation; output rendering is capped by a declared budget with a
   visible truncation marker. Crafted stdout (script tags, ANSI, control chars) must render inert.
5. **Viewer = read-only**: the execute control is omitted from the DOM for viewer (absence, not
   hiding); history stays tenant-scoped; the server's typed denial is surfaced truthfully on direct
   attempts.
6. **One registration call** through the UX001 seam + one nav entry via its menu registry. Do not edit
   UX001 files, `pages.ts`, `NAV_GROUPS`, the API002 block (server.ts:2520-2543 at analysis base), or
   any legacy region. No new dependency (toolchain inherited from UX001's granted playwright
   devDependency).
7. **No platform creep**: form + result view only. No editor, LSP, debugger, interactive PTY terminal.
8. **Missing surface => route, don't fake**: if the adjudicated Q2/Q3/Q4 answers assumed an API field
   that does not exist at your base (truncation signal, rejected-result journal, execution transient
   access), STOP and route to the Controller/API002 owner. Never fabricate data client-side.

## Concrete build recipe (anchors at analysis base 701efa06; re-verify all [P] items after UX001)

1. **Re-read the landed UX001 seam** ([P]): the exported registration symbol + menu-registry mechanism
   under `packages/admin/src/ui/`, and the server.ts insertion point after the UX001 block. Add
   `registerExecutionUiPages(...)` (name free under F2) as the single new region.
2. **Execution form** (operator+ only): argv tokens as an explicit split (one field per token, min 1),
   env key/value rows, `timeout_seconds` (required), `side_effects` select (none/idempotent/external),
   workdir input with the "/workspace (Workspace Root — default)" disclosure and relative-path-only
   guidance (absolute/traversal is a typed refusal agent-side; surface the returned error, never
   pre-execute the path). Hidden `expected_generation`/`expected_state_version` auto-filled from the
   last polled detail (`environment.generation`, `environment.state_version`); `api_version`
   "0.4.0-api001-r1"; fresh `idempotency_key` per user intent. 409 stale => re-read affordance, never
   silent resubmit.
3. **Submit + poll**: POST `/api/v1/environments/:envId/execute` → `ApplicationAcceptedOperation`
   (render accepted/running only). Poll `GET .../executions/:executionId` (execution.status + outcome +
   result.exitCode) and/or `GET .../operations/:opId` until `outcome.terminal === true` OR
   `outcome.state === "ambiguous"` (ambiguous is a stable truth — render it, keep polling at page
   cadence, never resolve).
4. **Output view**: `GET .../executions/:executionId/logs` → entries {at, stream, text}; render
   stream-separated, escaped, capped by your declared budget with a named truncation marker (budget
   value is F2; marker presence when hit is frozen). Typed 503 unavailable (storage unconfigured/
   unreadable) renders truthfully while status/exit still show from the result route.
5. **History + diagnostics**: `GET .../executions` rows with owner_id/generation/
   agent_incarnation_id/op_id/gate_id labels; revision digest via the revision detail route. Per
   adjudicated Q3: "current output" binds ONLY to the execution matching the current owner/generation;
   older rows stay history rows with their own labels; never fabricate a "rejected" state.
6. **Tests** (vitest + fastify inject, `packages/admin/test/ui-execution-*.test.ts`): reuse the
   `application-api.test.ts:519-603` fixture recipe — op token via
   `cpStore.getEnvironmentOperationToken`, fence, `environments.admitExecution`,
   `recordExecutionOutcome` (TERMINAL with `{exitCode}` / AMBIGUOUS without completeOperation),
   `storage.put` for stdout/stderr refs, `completeOperation(..., "COMPLETED", {executionId})`. Drive
   ONLY the admin HTTP surface. Cover every TEST_MATRIX row (P1, N1-N4+N4b, F1, DC-*, MN-*) with the
   oracle ID in the test title. Fixtures under `test/fixtures/ux002/` (public-safe payloads only).
7. **Browser pass** (inherited toolchain): one headless-chromium run over UX002-P1 and UX002-N4 with
   screenshots; binaries install to the user-level cache; install failure => BLOCKED-with-evidence for
   the browser case only, DOM assertions still complete.
8. **Evidence**: state-mapping note (REQUIRED — see REVIEW_CHECKLIST section I), toolchain identity,
   raw `.txt` + SHA256SUMS under `verify/v0.4-ux002/`. Code commit C first, evidence commit E after.
   Five gates green on the candidate SHA: `pnpm install --frozen-lockfile`, `pnpm typecheck`,
   `pnpm --filter @ecf/admin test`, `pnpm test`.

## Vocabulary

Product concepts only (execute, stdout/stderr, exit code, history, Workspace Root). No Lease/provider
internals, no fence/incarnation jargon beyond the diagnostic labels the task pack itself names
(owner/generation/revision digest).
