# CQ05B required independent exact-HEAD review

- [ ] PR SHA and version base are exact and native predecessor #566 closed
- [ ] Scope: packages/admin/src/server.ts, packages/admin/src/routes/read-overview.ts, packages/admin/src/routes/read-workloads.ts and directly related Admin view/route tests; .agent/execution/CQ05B/**
- [ ] No changed runtime permission/SQL/schema/transaction/tenant/CSRF/escaping semantics
- [ ] No second DB owner, error constructor, circular runtime imports, fake-empty failure result
- [ ] pnpm -r typecheck; admin auth, tenant-scope, job workflow, route table + HTML escaping + 401/403/CSRF negatives; Linux nonroot direct tests; independent required auth/tenant review.
- [ ] P0/P1/P2 and actual test tuple/exits written to Issue and PR; no untested PASS
- [ ] Controller independently checks current version HEAD before merge; CQ11 remains NOT_RUN
