# SEP05 — Execution Contract

Task Issue: #732
Frozen Task Pack: kaicreator-mm/runx#725@6569708413#SEP05 (Task Pack set blob 7bab1ad79293d65ed9b82c3023dcced43d3f4d14)
Frozen Task DAG: kaicreator-mm/runx#725@6569718591 (blob 72fbe41dfea00868ac7917426818eb43e87480c3)
Owner freeze: kaicreator-mm/runx#725@6569657153
Dependency completion: SEP04-I #760 CLOSED at merge c2730c25d5c7f8112a1b15504017f0579d6430e0
Exact integration base: version/v0.6.3@b77ca485408cd010cd5c68473eb7f6f2f73237e5
JIT branch: task/v0.6.3-sep05-r1
Execution Pack: .agent/execution/v0.6.3/SEP05/
Assurance Plan: .agent/execution/v0.6.3/SEP05/ASSURANCE_PLAN.json (runx-v063-sep05-assurance-b77ca485-r1; ai-dev-assurance/v2; CURRENT)

## Goal
One controlled cutover so browser routes serve only standalone Admin-Web and old Fastify SSR presentation is removed without deleting required JSON/public APIs or security behavior.

## Exact allowed write set
- packages/admin/src/pages.ts
- packages/admin/src/ui/**
- packages/admin/src/routes/** (SSR presentation routes only; preserve required JSON/API registrars)
- packages/admin-web/**
- packages/admin/test/**
- .woodpecker/v063-admin-parity-verify.yaml
- packages/admin/src/server.ts (cutover composition only)

No path outside this frozen set. Do not edit packages/admin/src/api-v2/**, CP/provider/CLI, lockfile, release workflow, or another Task's source ownership without an explicit new scope/Task amendment.

## Acceptance
1. Every one of the 98 legacy verb/path routes has exactly one disposition: NEW_UI_SCREEN, PRESERVED_PUBLIC_JSON_API, COMPATIBILITY_API_WITH_SUNSET, or OWNER_APPROVED_RETIREMENT. Unclassified routes block cutover.
2. Root/login and all direct deep links serve only the standalone Admin-Web shell. /api/** remains JSON-only and must never fall through to SPA HTML.
3. Remove obsolete SSR page/template/CSS/JS registrations only after their replacement/compatibility disposition and behavioral oracle are proven.
4. Preserve authentication, session, LoginGuard, RBAC, CSRF, tenant pinning, CP authority, audit, secret redaction, idempotency, async-state truth and all negative tests.
5. No two Admin UIs are simultaneously exposed; every nav/deep link maps to a real screen or truthful unavailable/disabled state.
6. Exact successor route inventory and no-orphan-link checks pass; all 98 legacy route/security oracles remain unchanged (do not weaken tests).
7. Node>=24 preflight, focused and full Admin/Admin-Web tests, build, exact-SHA Woodpecker Admin parity SUCCESS, independent exact-SHA Review and final separate local real-browser/host E3 all pass before Task DONE.

## Known route gaps from current-base audit
- Job creation: implement a standalone Admin-Web flow using the existing verified READY RuntimeRevision lookup and signed POST /api/v1/jobs/from-revision. Do not create a second Job authority or accept image/digest/tenant/role from browser input.
- Deep links: explicitly map legacy /jobs/:id, /environments/:envId, execution/build details, /images/:id, /instances/:id, /reports/:file and /login to the SPA route/query model.
- Image build/bake: existing server-side POST /images/build and /images/bake-full invoke real cloud operations. Preserve them as same-origin compatibility actions with the existing auth/CSRF/tenant/audit checks and a sunset disposition; do not silently delete or invoke them during deterministic tests.
- Dev-only selftest/local-node/market controls: map each legacy route and preserve real action authority where the existing runtime supports it. Unknown runtime must be shown as UNKNOWN/unavailable; do not fabricate health or invoke any action during deterministic tests. If a route cannot be replaced or safely retained within the frozen scope, STOP that route's cutover and record the precise scope/authority conflict; do not infer retirement.
- Production static composition: serve the Admin-Web build output from the Admin server on the same origin, keep the existing session/cookie and JSON gateway, and ensure unknown /api paths return JSON 404 rather than index.html.

## Execution authority and ordering
- Native dependency #732 blocked_by #760 is satisfied: #760 is CLOSED and integrated at c2730c25d5c7f8112a1b15504017f0579d6430e0. The 9/9 native Admin-Web DAG edge receipt is #725@6570433642.
- The exact current integration base is b77ca485408cd010cd5c68473eb7f6f2f73237e5. The version branch compares identical to this SHA at pack generation.
- The current version-level Woodpecker Build #331 on this SHA is FAILURE; that fact is bound in the proof inputs and is not converted to PASS. Its log triage remains a separate #778 handoff. SEP05 remains an independent frozen task with its own gates.
- Current Owner instruction and ADS #1359 Delivery-First govern execution continuity/capability routing, not scope expansion. No repeated Owner token is required for ordinary bounded implementation.
- Accepted DISPATCH_CLAIMED is the Start Record. No source write before the claim is accepted and pack currentness is re-read.
- One writer for the SEP05 branch. Web owns source implementation and deterministic tests; Local may act as Builder/Repairer when exact Node24/browser capability is needed. No separate LOCAL_VALIDATION task.
- CI only after syntax/AST + both typechecks, focused/full tests/build and independent exact-SHA Review. Final real-browser E3 is a separate local handoff after CI.

## Forbidden
No main merge, release tag, deployment, production config, GitHub Actions, paid API/model, live cloud/provider/scaler/SSH/Host effects, image bake/build, market poller, selftest or local-node action during deterministic work. No early SSR deletion, no API deletion, no auth/security/test weakening, no inferred Owner retirement, no source edits outside the exact write set.