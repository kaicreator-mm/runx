# UX001 local agent prompt — PREP DRAFT (NOT BOUND / NOT DISPATCHABLE)

> **BOUND — authoritative state.** Bound by zcode-kimi-ctrl-runx-v04 (#195) as pack `v0.4-UX001-701efa06-E1`
> to `version/v0.4.0@701efa06d81124924005af9ff71b1672d4f7f204` (tree `d98d05b9f29c4783ae4ff7c06a2cc4d0718f78ef`);
> `PACK_CURRENT` for dispatch `v0.4-UX001-B1`. Q1–Q5 resolved (CONTROLLER_ADJUDICATION #110 comment 6006863158);
> `WIR001@0a308b3e` and `API002-CTX1@701efa06` bound. Any DRAFT/NOT-BOUND wording below describes the
> pre-binding state and is superseded. The builder re-verifies every anchor at 701efa06 before editing; symbol
> mismatch => STOP with TASK_PACK_DEFECT.


> **ADVISORY ONLY.** Pack `v0.4-UX001-PREP`, base `version/v0.4.0@eab6c294e638961d24fffb3c2bece0e468ab0838`
> (analysis), readiness `DRAFT_NOT_BOUND`, `WIR001@PENDING_MERGE`, Q1..Q5 unadjudicated. A Builder
> executes NOTHING from this prompt until the Controller binds the pack (replaces the WIR001 placeholder
> with the exact merge SHA, adjudicates Q1..Q5, re-verifies every IMPLEMENTATION_MAP anchor, fills
> base/branch/manifest identity) and emits a separate dispatch per DISPATCH-PROTOCOL-v0.4 §3b R2.

## Mission (one paragraph)

Build the Environment Management Web UI inside the existing admin service: List (tenant-visible
Environments, human-readable state, compute allocated, checkpoint summary, authorized actions), Create
(context reference + Dockerfile path + build inputs, build progress, actionable failure) and Detail
(Environment/revision state, Workspace Root disclosure, Save, Save-then-Release, Resume, Delete with
purge-pending truth) — all data and mutations flowing ONLY through the merged API002 routes, with every
lifecycle rendering derived from polled authoritative operation records (never optimistic success), and
establish the shared UI router/menu registration seam (S4 second holder) that UX002 will register
through. Server-rendered HTML per the repo's no-framework model is the default; presentation and
component structure are yours (F2), the semantics are not.

## Non-negotiables

1. **API002-routes-only.** No import of `@ecf/control-plane`, `CpClient`, stores or services for
   Environment data. Data path is exactly the adjudicated Q1 mechanism over the real route stack
   (`app.inject` with the page request's session cookie forwarded, or same-origin client fetch to
   `/api/v1/*`). A missing API capability (e.g. context upload — no such route exists at base) is
   STOP-and-route to the API002/API001 owner, never a client-side workaround.
2. **S0 read-only.** `packages/contracts/**` is frozen authority; consume the DTOs, helpers
   (`checkpointStatusPermitsResume`, `admitApplicationEnvironmentOperation`) and safe errors; never edit.
3. **UI truth (K1).** Rendered state = last polled authoritative state. Poll
   `.../operations/:opId` until `outcome.terminal`; render failed/ambiguous/RELEASING/purge-pending
   truthfully; a POST acceptance is never success; no timer/error-absence inference (journey 19).
4. **Role is presentation (K2).** Viewer gets NO mutation controls in the DOM (render-time omission);
   eligibility hints come from API state via the exported pure helpers; the server always decides;
   surface server denials truthfully.
5. **Disclosure always (K3).** Workspace Root `/workspace` + the not-preserved/exclusions disclosure on
   every Detail and Create render, sourced from the DTO `workspace` field, never a hard-coded copy.
6. **S4 additive, S5 none.** Your registration region is the ONLY server.ts delta (API002 block at
   :2520-2543 untouched); `pages.ts` additive seam only; no root manifests/lockfile/CLI edits — the
   browser devDependency (if adjudicated Q3-A) is exactly the granted one, coordinated with WIR001.
7. **Legacy frozen.** Zero deleted legacy lines; `admin.test.ts` and `application-api.test.ts` green
   unmodified; no route/nav-key collisions.

## Test discipline

- Name every test with its oracle ID from the bound TEST_MATRIX: `UX001-P1`, `P2`, `N1`–`N3`,
  `F1`–`F4`, `UX001-DC-K1..K4`, `UX001-MN-*`.
- Stack: the `buildStack` precedent (`packages/admin/test/application-api.test.ts:282-296`) — in-process
  admin + CP gateway with a real assertion secret; drive the admin HTTP surface (inject or the Q3
  browser listener); script failures through the existing seams (e.g. release capture handler).
- §3c: invariants asserted at the rendered surface; direct-construction adversarial negatives
  (viewer across all states; disclosure across error renders; delayed-terminal probe); coverage table
  in the report.
- Evidence: per-oracle screenshot or DOM-assertion output, toolchain identity, and the **UI
  state-mapping note** (required) under `verify/v0.4-ux001/`; raw `.txt` + SHA256SUMS; code commit C
  first, evidence commit E second (evidence-only paths only).

## Stop conditions (route, never fix)

- Missing API surface for a required display → API002/API001 owner (record; reference-only Create if Q5-A).
- Contracts DTO mismatch with what the UI must show → TASK_PACK_DEFECT to the Controller.
- Anything needing a new dependency, root manifest or CLI change → Controller (Q3/WIR001 owner).
- A defect in the API002 layer you consume → API002 owner; never patch it in UI code.
- Symbol-level anchor mismatch at your base vs IMPLEMENTATION_MAP → STOP TASK_PACK_DEFECT.

## Deliverables

Code + tests in the bound write set; state-mapping note (or focused L3); `verify/v0.4-ux001/**`
evidence; five gates green; report with the §3c coverage table. Review is recommended (fresh reviewer);
treat any security-relevant finding (unescaped interpolation, CSRF exposure) as a gate and fix before
completion.
