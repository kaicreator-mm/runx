# SEP05 — Exact-base implementation map

Base: `version/v0.6.3@b77ca485408cd010cd5c68473eb7f6f2f73237e5`
Tree: `a5e73be7265c7e606d294340c9b58a1d9a663e13`
Dependency: `SEP04-I #760@c2730c25d5c7f8112a1b15504017f0579d6430e0`
Task Pack: `#725@6569708413#SEP05`

## Current architecture at this base
- `packages/admin/src/server.ts` is the composition root. It still imports and mounts the old SSR `uiRouter`, `environmentUiModule`, `executionUiModule`, and `workloadCreateUiModule`; it also registers legacy SSR route modules.
- Admin-Web standalone browser routes currently include `/`, `/jobs`, `/capabilities`, `/settings`, `/audit`, `/resources`, `/users`, `/environments`, `/executions`, `/tokens`, `/integrations`, `/images`, `/ssh-keys`, `/pool`, `/search`, `/account`.
- Successor JSON inventory is 66 routes; the legacy verb/path inventory remains 98 routes and is the unchanged behavioral/security oracle.
- Existing `POST /api/v1/jobs/from-revision` is the signed API002-backed authority. Existing SSR workload form is not a second authority and must not be copied into a new CP mutation.
- `GET /api/v2/admin/images` and `POST /api/v2/admin/images/register` already provide JSON image inventory/registration. Existing `POST /images/build` and `POST /images/bake-full` still execute the authorized server-side image operations; retain them as bounded compatibility actions with an explicit sunset disposition until a successor JSON contract exists.
- The current `.woodpecker/v063-admin-parity-verify.yaml` is manual and branch-pinned to the SEP04-I branch. SEP05 must bind its manual gate to this JIT branch while preserving exact HEAD==CI_COMMIT_SHA guards. Woodpecker manual trigger co-trigger behavior must be tested; any required change to the separate release-regression workflow is outside this Task write set and must be a separate support scope.

## Implementation sequence
1. Map every entry in the 98-route oracle to one of the four frozen dispositions. Keep all public JSON routes and their auth/security registrars unchanged.
2. Extend Admin-Web routing for root/login and direct legacy deep links; use explicit aliases/query mapping and ensure refresh returns the Admin-Web shell, never SSR.
3. Add Job-from-Revision creation UI in the Admin-Web jobs flow. Reuse the existing verified READY RuntimeRevision read and signed `POST /api/v1/jobs/from-revision`; show only truthful Queued/accepted state and the existing idempotency key.
4. Complete image management UI with existing JSON inventory/register APIs and same-origin compatibility forms for the existing server-authorized build/bake actions; never invoke them in tests.
5. Map resource/node, environment/execution, integration/report/verification, identity and account routes to their existing successor screens. Preserve dev-only selftest/local-node/market behavior or leave the affected cutover blocked; no implicit retirement.
6. Convert the server composition to one static Admin-Web shell on the same origin. Keep login/session and all JSON/API owners; order `/api/**` before the SPA fallback and return JSON 404 for unknown API routes.
7. Remove only legacy SSR presentation mounts after all route dispositions and replacement paths are tested. Do not remove JSON/public API registrations or security owners.
8. Reconcile the exact 98 legacy routes and successor route delta; no orphan nav/deep link; then run all frozen gates, review, Woodpecker and final local browser E3.

## Shared contracts and ownership
- Preserve `AdminStore`, `createAdminAuthPolicy`, session cookie, LoginGuard, RBAC, CSRF, effective tenant, existing CP clients/assertion transport, audit and secret redaction.
- Browser code uses same-origin Admin APIs only; no direct CP/provider credentials.
- Unknown/unavailable/partial feeds remain UNKNOWN, not healthy/zero.
- `packages/admin/src/server.ts` is a single cutover composition writer; no parallel central writer.
- Existing JSON API registrars are preserved. Changes under `packages/admin/src/routes/**` are limited to the frozen SSR presentation-route scope.
- If an API gap requires `packages/admin/src/api-v2/**`, a release workflow, or any other out-of-scope path, stop that gap and record a separate bounded scope request; do not widen this pack.
