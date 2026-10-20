# CQ05B exact-source execution contract

Authority: [frozen Task Pack](https://github.com/kaicreator-mm/runx/blob/08d23d732db490fb3e9dd5682059803237be20ca/docs/implementation/v0.6.1/TASK-PACKS.md), [Issue #567](https://github.com/kaicreator-mm/runx/issues/567), ADS revision `584512e8566408bed479192753c12a036309d277`.
Source JIT `eaab8464d2179305c556797793f10c44656637d2`; predecessor #566 CLOSED in native GitHub dependencies; integration target `version/v0.6.1`. This work is not release qualification.

## Concern and scope
Move existing overview and workload read routes into narrow registrars without changing authorization, tenant, escaping, HTTP statuses or routes.

Allowed: packages/admin/src/server.ts, packages/admin/src/routes/read-overview.ts, packages/admin/src/routes/read-workloads.ts and directly related Admin view/route tests; .agent/execution/CQ05B/**

Candidate overview GET /, /search; workload GET /jobs, /jobs/new, /jobs/:id and /leases as appropriate. Route-group boundaries require checking nearby POST/mutation co-location. Use server-owned requireRole/tenant/auth/CSRF closures, never hand out raw CP or AdminStore/mutation authority. Maintain 135-route exact printRoutes hash when base unchanged.

Forbidden: new auth/tenant authority, schema/SQL/transaction/CAS changes, lockfiles, CI, unrelated code, unreviewed architecture, non-idempotent effects. Failure => stop, preserve typed fail-closed semantics. One writer branch; use exact SHA, no force push. PR only to version and merge after independent exact-head review/tests. Do not merge main.
