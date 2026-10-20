# CQ05A — proposed controller / independent review checklist

All boxes unchecked. A preparation PR cannot close a leaf task or satisfy CQ11.

- [ ] Confirm #580 preparation PR only changed three candidate pack directories and preflight docs, no product/tests/lock/CI/AGENTS/overrides/frozen plan.
- [ ] Verify candidate base `60c442f9cf4e897e16965ba867303ea2f1cae42c` and exact frozen TASK-PACKS/DAG/ADS pin; compare against **live** integration HEAD before any admission.
- [ ] Check all six artifacts are unique, nonempty and consistent: manifest task/Issue/base, current material paths, test/failure matrices, source map, review policy.
- [ ] Confirm #560 CQ00 is actually completed/merged and native #566 blocked-by #560 read back; no interpretation of proposed historical DAG as completion.
- [ ] Confirm R-ARCH-ADMIN independently resolved before leaf READY; this proposal is not the decision.
- [ ] For CQ05A, validate bounded allowed write set: packages/admin/src/server.ts; packages/admin/src/server-types.ts; packages/admin/src/routes/read-context.ts; directly necessary Admin/type tests.
- [ ] Move named AdminServerConfig/LocalNode/SelfTest/CI/NodeImage/Market/Probe/WebSSH/SSH/AdminRuntime declarations without changing exported public shape; old server.ts and index.ts still re-export.
- [ ] Propose finite, type-safe injected read methods for CQ05B/05C only, with server-issued principal and server-bound tenant; never pass complete AdminStore, CpClient, AdminRuntime or request auth internals.
- [ ] Owner in server.ts keeps login/session/role/tenant/CSRF and mutation route registration; no route, HTTP method, status, JSON or HTML behavior may change in CQ05A.
- [ ] Retain application signing route owner and legacy mutating handlers; injected read context is not a cross-role authorizer or a data-source leak.
- [ ] Compile old public imports and run admin.test.ts/v06-convergence + denial/tenant tests; require independent R-ARCH-ADMIN assessment.
- [ ] Apply actual concurrency / AGENTS / overrides materiality classification and serial integration strategy; no simultaneous writes to shared version HEAD.
- [ ] After later implementation exists: real source checks and failing negatives run on exact candidate SHA; missing gates NOT_RUN, unavailable tuple BLOCKED.
- [ ] Independent source/code review on actual implementation HEAD required, distinct operator/session.
- [ ] Controller explicitly authorizes integration, no main merge/tag/Release qualification implied.

**Preflight verdict:** NOT_ADMITTED; all tests NOT_RUN; Review NOT_RUN; Ready NOT_ISSUED.
