# UX001 review checklist — PREP draft (recommended review; UI-truth focus)

> **DRAFT / NOT BOUND.** Mechanically check this list only after Controller binding (Q1..Q5 adjudicated,
> `WIR001@PENDING_MERGE` replaced with the exact merge SHA, anchors re-verified at the live integration
> base). Review is RECOMMENDED for UX001 (W2-R1 line 21) — it becomes a completion GATE if and only if a
> security-relevant change is found (section F). Items citing WIR001 surfaces are checked against the
> **merged** tree, never this draft's branch snapshot.

## A. Authority / binding

- [ ] Exact Task Pack ref is `b418ca97edda627557426fefdc7db75162f69424:.../WAVE2-R1.md#ux001--environment-management-ui`, blob `2a55c8fc7c62051f5d8cf5f3348d5475950f9e42`; W1-R1 common rules normative (S0–S5; S4 order API002→UX001→UX002; S5 WIR001-only).
- [ ] `WIR001@PENDING_MERGE` is gone; the exact 40-hex WIR001 merge SHA is bound and matches integration history; API002@eab6c294, RES001@0fd7230a, RES002@35cbb997 still match.
- [ ] Exact `base_sha/base_tree` equal the live integration identity used to cut the task branch; `manifest_sha` filled; readiness no longer DRAFT_NOT_BOUND.
- [ ] Controller explicitly adjudicated Q1 (UI data-path mechanism), Q2 (shared router/menu seam), Q3 (browser toolchain / devDependency carve-out), Q4 (role source for control visibility), Q5 (Create context acquisition / missing-surface routing); EXECUTION_CONTRACT, IMPLEMENTATION_MAP and TEST_MATRIX are mutually consistent with the adjudications.
- [ ] **UI state-mapping note exists** (in `verify/v0.4-ux001/` or the L3 doc): every rendered state → exact authoritative DTO field/route. Required regardless of the L3-optional choice (W2-R1 line 21).

## B. Write-set / edit discipline

- [ ] Diff contains only the bound allowed-write-set paths.
- [ ] `packages/contracts/**` unchanged (S0); `packages/admin/src/application-api.ts` unchanged (API002 owner); `packages/control-plane/**`, `packages/cli/**` unchanged; root manifests/lockfile unchanged UNLESS Q3-A was adjudicated (then exactly the granted devDependency + coordinated lockfile lines, nothing else).
- [ ] `git diff --numstat` proof: `server.ts` shows only the additive UX001 registration region after the API002 block (:2520-2543 untouched); `pages.ts` deltas are additive seam extensions only (no NAV_GROUPS row edits, no helper rewrites).
- [ ] No new IAM/identity surface, no new session/token handling — UI reuses `requireRole`/`authFrom`/`csrfField` as-is.

## C. Kernels (UI truth — the review core)

- [ ] **UX001-K1**: rendered lifecycle state = last polled authoritative state. Verified via the state-mapping note + UX001-DC-K4 paired assertions (DOM value == API field). No code path renders success from POST status, elapsed time, or absent error (UX001-MN-no-client-inference; delayed-terminal probe stays in-progress).
- [ ] **UX001-K2**: viewer sees NO mutation controls — DOM absence across List/Create/Detail and every environment state variant (UX001-DC-K2), not CSS/`disabled`-only hiding; eligibility hints derive only from API state via exported pure helpers (`admitApplicationEnvironmentOperation`, `checkpointStatusPermitsResume`); server denial surfaces truthfully on direct attempts (N1).
- [ ] **UX001-K3**: Workspace Root (`/workspace` from the DTO `workspace.root`) AND the exclusion disclosure render on EVERY Detail and Create response — all states, all roles, including error/purge-pending/mid-operation renders (UX001-DC-K3); the exclusion list is rendered from `workspace.excluded_metadata`, not a page-local hard-coded copy.

## D. Polling-to-terminal discipline

- [ ] Every mutation flow polls `GET /api/v1/environments/:envId/operations/:opId` (or the build status route for creates) until `outcome.terminal === true` before rendering any lifecycle completion (P1/P2).
- [ ] failed / ambiguous / RELEASING render truthfully: F1 (release Save-failure → failure + READY retained), F2 (RELEASING/uncertain → in-progress, never RELEASED), F3 (resume restore failure → non-READY), F4 (purge_pending shown after Delete, never claimed purged).
- [ ] POST acceptance renders nonterminal only (contracts :815-856 acceptance is structurally nonterminal; UX001-DC-K1 asserts no success marker pre-terminal).
- [ ] Transient evidence (signed URL from `.../checkpoint/artifact`) is used response-only: never persisted in page state beyond expiry, never logged, never embedded in durable links (contracts :1100-1115).

## E. API-consumption-only boundary

- [ ] No UI module imports `@ecf/control-plane`, `CpClient`, or any store/service module for Environment data (UX001-MN-no-domain-import import scan).
- [ ] All data/mutations flow through the adjudicated Q1 mechanism over the real API002 route stack (inject with forwarded session cookie, or same-origin client fetch to the API002 routes); the API002 registration block and route semantics are untouched.
- [ ] Missing-API needs (context upload at base — no upload route exists; `BuildSource` carries only a context reference, runtime-revision.ts:98-112) appear as routed open questions, never as client-side workarounds (Q5; FAILURE_MATRIX UX001-MISSING-API-SURFACE).
- [ ] Foreign/guessed IDs render plain not-found with zero foreign facts (MN-purge-and-notvisible-truth).

## F. Security-escalation tripwires (any hit makes review a GATE)

- [ ] All rendered API-derived text (operation errors, build failures, log-adjacent strings) passes through the existing `esc`/`escAttr` HTML escaping at every interpolation — no raw `${}` of API/error text into HTML (XSS tripwire; S0 already sanitizes message content, UI must still escape at the HTML boundary).
- [ ] The per-session CSRF token is embedded only in hidden form fields / data attributes for same-origin submission; never in a URL, never logged, never sent to a non-same-origin target.
- [ ] No role/tenant hint from the client is trusted for control rendering beyond the session principal (Q4); no new identity source.
- [ ] If any tripwire fires: the finding is security-relevant → review becomes required, round per §3d.

## G. Toolchain / evidence

- [ ] Toolchain identity recorded exactly as adjudicated in Q3 (browser engine + version for Q3-A; vitest + fastify inject + structural DOM assertions for Q3-B; or the combination) in `verify/v0.4-ux001/`.
- [ ] Every TEST_MATRIX oracle row has named evidence (screenshot or DOM assertion output) with the oracle ID; raw `.txt` + SHA256SUMS present; code commit C precedes evidence commit E.
- [ ] Five gates green on the exact candidate SHA (`pnpm install --frozen-lockfile`, typecheck, focused admin suite, full typecheck/test).

## H. S4 serialization / UX002 handoff

- [ ] The shared router/menu seam is exported and is the single registration path for later UI packs; UX002's future registration needs exactly one module + one call (no NAV_GROUPS editing by successors if Q2-A bound).
- [ ] No route-name collisions with legacy pages (`/environments*` namespace free at base — re-grep at bind); `active` nav keys don't collide with existing keys (`dashboard`, `jobs`, `nodes`, `leases`, `images`, `market`, `topo`, `network`, `storage`, `woodpecker`, `settings`, `users`, `tokens`, `reports`, `audit`, `selftest`).
- [ ] Legacy suites (`admin.test.ts`, `application-api.test.ts`) green unmodified; legacy page markup unchanged (MN-legacy-regression).

## I. State-mapping note content check

- [ ] Covers at minimum: Environment state pill (per state), allocation yes/no, checkpoint status + descriptor, purge banner, op progress/terminal/ambiguous markers, build progress, Workspace disclosure, eligibility hints — each mapped to its exact source field (`environment.state`, `allocation.allocated`, `checkpoint.status`, `purge_pending`, `outcome.state`/`outcome.terminal`, `environment_state`, `BuildOperation.phase`, `workspace.root`/`excluded_metadata`, helper outputs).
