# UX001 execution contract — Environment Management UI

> **BOUND — authoritative state.** Bound by zcode-kimi-ctrl-runx-v04 (#195) as pack `v0.4-UX001-701efa06-E1`
> to `version/v0.4.0@701efa06d81124924005af9ff71b1672d4f7f204` (tree `d98d05b9f29c4783ae4ff7c06a2cc4d0718f78ef`);
> `PACK_CURRENT` for dispatch `v0.4-UX001-B1`. Q1–Q5 resolved (CONTROLLER_ADJUDICATION #110 comment 6006863158);
> `WIR001@0a308b3e` and `API002-CTX1@701efa06` bound. Any DRAFT/NOT-BOUND wording below describes the
> pre-binding state and is superseded. The builder re-verifies every anchor at 701efa06 before editing; symbol
> mismatch => STOP with TASK_PACK_DEFECT.


> **DRAFT / NOT BOUND / ADVISORY ONLY.** Prepared from `version/v0.4.0@eab6c294e638961d24fffb3c2bece0e468ab0838`
> (tree `409de44eaec6018e66ff5aa7c2fe39b702fd78f7`) on prep branch `prep/v0.4-UX001` by
> `zcode-kimi-analyst-ux001`. `readiness=DRAFT_NOT_BOUND`; `WIR001@PENDING_MERGE`; Q1..Q5 unadjudicated.
> A Builder executes nothing from this document until the Controller binds the pack (see MANIFEST).

**Issue** `#129`; `RISK=medium`; `REVIEW_POLICY=recommended` (independent review recommended; becomes a
completion gate only if a security-relevant change is found); `L3=optional` **but the UI STATE-MAPPING
NOTE is required in evidence**; `AGENT_FREEDOM=F2_ENGINEERING_DISCRETION for presentation/component
structure ONLY — authorization, lifecycle truth and API semantics remain F1-equivalent FIXED`;
`EXECUTOR=lower-cost LOCAL_BUILDER eligible after JIT pack` (W2-R1 §UX001 header; DISPATCH-PROTOCOL §3b R2).
Branch slug `environment-management-ui` → expected task branch `task/v0.4-UX001-environment-management-ui`.

---

## 1. Required end state (per kernel)

Frozen semantic kernels (W2-R1 §UX001, copied verbatim — the Builder names every test with its oracle ID):

- **UX001-K1** — rendered lifecycle state = last polled authoritative state; no client-side success inference.
- **UX001-K2** — mutation controls absent for viewer; eligibility derived from API state.
- **UX001-K3** — Workspace Root and exclusions are always disclosed on Detail and Create.

### K1 end state — polling-to-terminal discipline, never optimistic success

Every rendered lifecycle fact derives from an API002 response observed at render/poll time: Environment
state from `ApplicationEnvironmentView.environment.state` (list `GET /api/v1/environments`, detail
`GET /api/v1/environments/:envId`), operation progress from the nested poll route
`GET /api/v1/environments/:envId/operations/:opId` → `ApplicationOperationPollResponse {operation, outcome,
environment_state}` (admin `application-api.ts:547`; contracts `application-api.ts:1033-1087`), build
progress from `GET /api/v1/builds/:operationId` → `ApplicationBuildStatusResponse`. After any mutation the
UI polls the operation **until terminal** (`outcome.terminal === true` only for `succeeded`/`failed`,
contracts `:536-577`) and renders `failed`, `ambiguous`, and in-flight `RELEASING` truthfully
(`operationEnvironmentProjectionIsTruthful`, contracts `:984-1031`, is the authoritative mapping the UI
mirrors). A POST acceptance is NEVER shown as lifecycle success (W2-R1 line 23; L2 §9 :210; PRD §6 journey 19
:532). No JS infers success from elapsed time, absence of error, or POST status alone.

### K2 end state — role and eligibility are presentation derived from authoritative facts

Mutation controls (Create, Save, Save-then-Release, Resume, Delete) are **absent from the DOM** for viewer
role — omission at render time from the session principal (`requireRole` → `AuthCtx.user.role`,
`server.ts:472-517`; legacy precedent `server.ts:656`), not CSS/`disabled`-only hiding. Eligibility hints
(e.g. Save admissible only when idle, Resume only when `checkpoint.status === "current"`
via `checkpointStatusPermitsResume`, contracts `:686-688`) derive ONLY from the API state through exported
pure helpers (`admitApplicationEnvironmentOperation`, contracts `:1121-1127`) — they are presentation:
**the server (API002-K3) always decides**. Disabled/omitted controls never weaken or replace server denial;
a direct mutation attempt by any role surfaces the server's typed denial truthfully (UX001-N1).

### K3 end state — Workspace Root disclosure always present

The Detail page AND the Create page disclose the Workspace Root path (`/workspace`, `WORKSPACE_ROOT`,
`checkpoint.ts:22`) and the fixed exclusion projection (`ApplicationWorkspaceSummarySchema {root:
"/workspace", excluded_metadata[11]}`, contracts `:90-96`), stating that content outside the root is not
preserved and special/unpreserved metadata entries are excluded/rejected (PRD §4.4 last paragraph :313:
"UI and API SHALL identify the Workspace Root and state that paths outside it are not preserved by v0.4
continuity"; §4.4 not-guaranteed list :289-312). The disclosure renders from the DTO's `workspace` field —
never a hard-coded page-local copy of the exclusion list that can drift.

## 2. F2 freedom boundary (fixed semantics vs free presentation)

FREE (F2 — engineering discretion, recorded in the diff/L3 note):
component/file structure under `packages/admin/src/ui/**`; server-rendered vs client-fetch data binding
(within adjudicated Q1); CSS/markup idioms; how polling is scheduled (auto-refresh re-render, dedicated
op-status section, or client fetch cadence); menu grouping/labels; how errors are phrased as long as they
are the API's sanitized text.

FIXED (F1-equivalent — violation is a boundary stop):
1. **API-consumption-only**: Environment/build/checkpoint data and mutations flow exclusively through the
   API002 routes. Importing `@ecf/control-plane`, `CpClient`, or any domain service into UI code for
   Environment data is a boundary violation. Missing API surface → routed to the API002/API001 owner
   (binding Q5), never worked around.
2. **Authorization semantics**: viewer read-only; operator in-tenant; admin cross-tenant only through the
   audited selection. UI adds no authorization of its own and removes none.
3. **Lifecycle truth**: rendered state = last polled authoritative state; failed/ambiguous/RELEASING/
   purge-pending truthfulness; no optimistic success; product vocabulary over Lease/provider internals
   (W2-R1 line 206).
4. **S0 read-only**: `packages/contracts/**` untouched; DTO drift is a TASK_PACK_DEFECT route.
5. **S4/S5 boundaries**: additive registration only in `createAdminServer`; the API002 registration block
   (`server.ts:2520-2543`) is untouched; root manifests/lockfile/CLI composition are WIR001-only — any
   devDependency need (browser toolchain, Q3) is routed, not self-granted.
6. **Legacy pages frozen**: existing admin pages/routes/tests keep exact behavior; the shared `pages.ts`
   rendering layer is edited ADDITIVELY ONLY (menu seam, Q2).

## 3. Scope

**Pages** (routes under the seam UX001 registers, exact paths are F2 within these duties):
- **List** — tenant-visible Environments, human-readable state, compute allocated yes/no
  (`allocation.allocated`), current checkpoint summary (`checkpoint.status` + descriptor), authorized
  Open/Resume/Delete affordances (PRD §4.7 List :397-403).
- **Create** — context reference + Dockerfile path + build/compute/network inputs (per binding Q5 at base:
  reference-only), Workspace disclosure (K3), build op progress and actionable sanitized failure.
- **Detail** — Environment + RuntimeRevision state/digest, explicit Workspace Root + exclusions (K3),
  Save, Release labelled **Save-then-Release**, Resume (current checkpoint), Delete with
  logical-delete/purge-pending truth (`purge_pending` in the view, contracts `:714`).

**Shared router/menu registration (S4 second holder)**: the seam per binding Q2; UX002 registers after
UX001 through it (W2-R1 line 22).

**Not owned**: execution form/output/history pages (UX002), any API/domain change, IDE/terminal platform,
public CLI, UI-only authorization enforcement, historical checkpoint browsing.

## 4. Evidence and completion

- **UI state-mapping note (REQUIRED)** — a table mapping every rendered UI state (each state pill,
  eligibility hint, progress marker, purge banner, disclosure) to the exact authoritative DTO field/route
  it derives from. Lives in `verify/v0.4-ux001/` (or the L3 doc if L3 is taken). This is the L3-optional
  clause's mandatory minimum (W2-R1 line 21).
- **Browser/DOM evidence per oracle** — screenshots or DOM assertions for each of P1/P2/N1/N2/N3/F1/F2/F3/F4,
  plus the **toolchain identity** (browser engine + version, or the recorded DOM-assertion toolchain per
  adjudicated Q3).
- Five gates (install/typecheck/focused/full) + `verify/v0.4-ux001/**` raw `.txt` + SHA256SUMS per W1-R1
  common rules; code commit C first, evidence-only commit E second.
- Review: recommended fresh review; a security-relevant finding (e.g. XSS via unsanitized operation error
  text, role leak) escalates review to a gate.

## 5. Success criteria (bind-checkable)

1. All TEST_MATRIX oracles pass with named evidence; kernels K1-K3 verified per REVIEW_CHECKLIST C.
2. `pnpm --filter @ecf/admin test` and the five gates green; legacy suites unchanged-green.
3. Diff confined to the bound allowed-write-set; `pages.ts`/`server.ts` deltas additive-only.
4. The UX002 registration seam exists, is exported, and is the only way a later pack adds nav/pages.
5. No new dependency unless Q3-A was adjudicated (then exactly the granted one, recorded).
