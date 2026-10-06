# UX002 review checklist — PREP draft (recommended review; execution-truth focus)

> **DRAFT / NOT BOUND.** Mechanically check this list only after Controller binding (Q1..Q6 adjudicated,
> `UX001@PENDING_MERGE` replaced with the exact UX001 merge SHA, anchors re-verified at the live
> integration base). Review is RECOMMENDED for UX002 (W2-R1 line 21) — it becomes a completion GATE if
> and only if a security-relevant change is found (section F). Items citing UX001 surfaces are checked
> against the **merged** tree, never this draft's branch snapshot.

## A. Authority / binding

- [ ] Exact Task Pack ref is `b418ca97edda627557426fefdc7db75162f69424:.../WAVE2-R1.md#ux002--execution--history-ui`, blob `2a55c8fc7c62051f5d8cf5f3348d5475950f9e42`; W1-R1 common rules normative (S0–S5; S4 order API002→UX001→UX002; S5 WIR001-only).
- [ ] `UX001@PENDING_MERGE` is gone; the exact 40-hex UX001 merge SHA is bound and matches integration history; API002@eab6c294, API002-CTX1@701efa06, WIR001@0a308b3e, ENV003@b95c830e29323ba694485b10533413d23b142483 still match.
- [ ] Exact `base_sha/base_tree` equal the live integration identity used to cut the task branch; `manifest_sha` filled; readiness no longer DRAFT_NOT_BOUND.
- [ ] Controller explicitly adjudicated Q1 (execute-form contract details), Q2 (bounding + truncation-marker ownership), Q3 (stale/rejected representation), Q4 (private evidence via transient shape), Q5 (UX001 seam one-call consumption), Q6 (toolchain inheritance); EXECUTION_CONTRACT, IMPLEMENTATION_MAP and TEST_MATRIX are mutually consistent with the adjudications.
- [ ] **UI state-mapping note exists** (in `verify/v0.4-ux002/` or the L3 doc): every rendered value → exact authoritative DTO field/route. Required regardless of the L3-optional choice (W2-R1 line 21).

## B. Write-set / edit discipline

- [ ] Diff contains only the bound allowed-write-set paths; ZERO edits to UX001-owned ui files (no recorded routing agreement exists), `pages.ts`, contracts, `application-api.ts`, control-plane, node-agent, CLI, root manifests/lockfile.
- [ ] `git diff --numstat` proof: `server.ts` shows only the ONE additive UX002 registration call region; the API002 block (:2520-2543 at analysis base) and the UX001 block are untouched.
- [ ] No new dependency anywhere (toolchain inherited from the UX001 Q3 grant — Q6); `pnpm-lock.yaml` unchanged.
- [ ] Legacy suites + UX001 suites green unmodified; no test-file collisions.

## C. Kernels (execution truth — the review core)

- [ ] **K1 displayed status = authoritative status; ambiguous shown as ambiguous**: verified via the state-mapping note + UX002-DC-K1b paired assertions (DOM value == API field: `execution.status`, `outcome.state`, `outcome.terminal`, `execution.result.exitCode`). No code path renders terminality from POST status, elapsed time, `timeout_seconds` expiry, or absent error (UX002-MN-no-client-inference; never-completing probe stays running). Ambiguous renders as ambiguous and is never client-resolved (F1); poll-stop predicate handles `outcome.terminal === true` OR `outcome.state === "ambiguous"` (isExecutionTerminal counts AMBIGUOUS while outcome.terminal stays false).
- [ ] **K2 escaped + bounded output**: every API-derived interpolation passes `esc`/`escAttr` (pages.ts:7-18) — verified by UX002-N4 payloads (HTML/script/ANSI/control chars rendered inert, zero script execution in the browser pass) and the MN-escape-everywhere static scan (no raw `${}` of API text, no innerHTML with API text). Bounded: truncation marker visible exactly when the declared budget is hit, naming the budget; no completeness claim beyond it (N4b). If Q2-B was adjudicated instead, the S0 truncation field exists and the marker derives from it.
- [ ] **K3 viewer read-only, tenant-scoped history**: execute control ABSENT from viewer DOM across every page/state variant (UX002-DC-K3; absence not CSS-hiding); history/logs readable for viewer; foreign-tenant envId renders plain not-found with zero foreign facts (N3); no tenant-widening control for non-admin; admin cross-tenant only via the audited selection surfaced honestly.

## D. Execution-surface discipline

- [ ] Submit is `POST /api/v1/environments/:envId/execute` with the exact `ApplicationExecuteRequestSchema` body (`api_version` "0.4.0-api001-r1", env_id matching the route, idempotency_key, CAS fields auto-filled from the LAST POLLED detail, spec per ExecutionSpecSchema); the acceptance render is nonterminal only.
- [ ] Polling reaches terminal (or stable ambiguous) via the executions detail route and/or the nested op poll route; a stale CAS rejection renders as re-read-and-retry, never silent auto-resubmit (Q1-iv).
- [ ] Second-execution conflict and ambiguous-predecessor denial render as conflict-class/uncertain truths (N1/F1); the server decides; no client queueing.
- [ ] History renders owner/generation/agent_incarnation/op/gate diagnostics per row; revision digest from the revision route; per Q3-A the "current output" region binds exclusively to the execution matching the current owner/generation (UX002-DC-stale-current-binding); NO fabricated "rejected" state (no authoritative field exists).
- [ ] Log storage unconfigured/unreadable render the typed unavailable truth with execution status still shown from the result route (FAILURE_MATRIX rows).
- [ ] Transient evidence (if rendered per Q4): signed_url response-only — never persisted beyond `expires_at`, never logged, never in durable markup (MN-transient-response-only).

## E. API-consumption-only boundary

- [ ] No UI module imports `@ecf/control-plane`, `CpClient`, or any store/service module for execution data (UX002-MN-no-domain-import import scan).
- [ ] All data/mutations flow through the inherited UX001 Q1-A mechanism over the real API002 route stack (inject with forwarded session cookie + `_csrf` in mutation bodies); the API002 registration block and route semantics untouched.
- [ ] Missing-API needs (server-side truncation signal; rejected-result journal exposure) appear as routed open questions per Q2/Q3, never client-side workarounds (FAILURE_MATRIX UX002-MISSING-API-SURFACE).

## F. Security-escalation tripwires (any hit makes review a GATE)

- [ ] Output/error/echo text is escaped at EVERY HTML boundary — a single raw interpolation of API text is a security-relevant finding (XSS via crafted stdout is the UX002-specific attack surface; N4 is the probe set).
- [ ] The per-session CSRF token appears only in hidden form fields / data attributes for same-origin submission; never in a URL, never logged, never sent cross-origin.
- [ ] No role/tenant hint from the client is trusted for control rendering beyond the session principal; no new identity source.
- [ ] No signed URL is persisted or logged (transient evidence handling).
- [ ] If any tripwire fires: the finding is security-relevant → review becomes required, round per §3d.

## G. Toolchain / evidence

- [ ] Toolchain identity recorded per the inherited Q6/Q3 decision (playwright package + version + browser build for the browser pass; vitest + fastify inject + structural DOM assertions for the inner loop) in `verify/v0.4-ux002/`.
- [ ] Every TEST_MATRIX oracle row has named evidence (screenshot or DOM assertion output) with the oracle ID; browser pass covers at minimum UX002-P1 and UX002-N4; raw `.txt` + SHA256SUMS present; code commit C precedes evidence commit E.
- [ ] Five gates green on the exact candidate SHA (`pnpm install --frozen-lockfile`, typecheck, focused admin suite, full typecheck/test).

## H. S4 serialization / seam discipline

- [ ] Exactly ONE registration call through the landed UX001 seam; exactly one UX002 nav entry via the menu registry; no `NAV_GROUPS` direct edit; API002 and UX001 blocks untouched.
- [ ] No route-name collisions with legacy or UX001 pages (re-grepped at bind); nav `active` keys don't collide.
- [ ] UX001-owned files untouched absent a recorded routing agreement (W2-R1 §UX002 Forbidden scope).

## I. State-mapping note content check

- [ ] Covers at minimum: execution status pill (per ACCEPTED/STARTED/TERMINAL/AMBIGUOUS), terminal/ambiguous markers, exit code, output entries + stream labels, truncation marker (budget constant + trigger), argv/env/workdir/timeout/side-effects echo (spec round-trip), history diagnostics (owner_id/generation/agent_incarnation_id/op_id/gate_id), revision-digest source, eligibility hints (admitApplicationEnvironmentOperation outputs), workdir default disclosure (Workspace Root literal) — each mapped to its exact source field/route with zero client-derived values.
