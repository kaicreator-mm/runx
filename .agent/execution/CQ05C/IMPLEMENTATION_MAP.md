# CQ05C current route mapping

Seven GET routes source-authored at server.ts exact version `d56bbd59e9b6d3d53c6de9803d388d93929fc7fe`:
- network → viewer, finite CP listLeases / tenantFilter / leaseTenant / leaseCost, existing direct probe and markup
- storage → viewer, current fixed-root sync stat/readdir only, NO algorithm or permission change
- reports / reports/:file → viewer, configured reportsDir, current basename/exists/readFile semantics
- audit → admin, only server-owned listAudit projection
- api/v1/summary → viewer, server tenant + CP listJobs, prior catch-to-[] intentionally kept until later owned change
- api/v1/console/observations → viewer, explicit effectiveTenant currentness 503/403 before CP, projectJobSummary/projectReuseSource

All read route registers stay in server.ts, handler bodies extracted to `routes/read-operations.ts`, no circular value imports. `types` are type-only from `server.ts`. Functions report listAudit etc narrowly typed and bound in server composition root. No authorized POST/SSH effects passed to registrar.
