# CQ05B source map and build plan

Pinned version HEAD: `eaab8464d2179305c556797793f10c44656637d2`. Frozen input `08d23d732db490fb3e9dd5682059803237be20ca`, native predecessor #566 CLOSED. Do not take stale line-number anchors as implementation authority.

Candidate overview GET /, /search; workload GET /jobs, /jobs/new, /jobs/:id and /leases as appropriate. Route-group boundaries require checking nearby POST/mutation co-location. Use server-owned requireRole/tenant/auth/CSRF closures, never hand out raw CP or AdminStore/mutation authority. Maintain 135-route exact printRoutes hash when base unchanged.

Implementation order: (1) inspect each source helper and read-site/import DAG, (2) move only pure code / existing route code with explicit minimum dependencies, (3) implement direct failure/identity negative tests, (4) run true local tests with recorded command/exits, (5) independent review at exact PR head, (6) serial controller version integration. pnpm -r typecheck; admin auth, tenant-scope, job workflow, route table + HTML escaping + 401/403/CSRF negatives; Linux nonroot direct tests; independent required auth/tenant review.
