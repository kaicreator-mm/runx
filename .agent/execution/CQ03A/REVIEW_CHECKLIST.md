# CQ03A — proposed controller / independent review checklist

All boxes unchecked. A preparation PR cannot close a leaf task or satisfy CQ11.

- [ ] Confirm #580 preparation PR only changed three candidate pack directories and preflight docs, no product/tests/lock/CI/AGENTS/overrides/frozen plan.
- [ ] Verify candidate base `60c442f9cf4e897e16965ba867303ea2f1cae42c` and exact frozen TASK-PACKS/DAG/ADS pin; compare against **live** integration HEAD before any admission.
- [ ] Check all six artifacts are unique, nonempty and consistent: manifest task/Issue/base, current material paths, test/failure matrices, source map, review policy.
- [ ] Confirm #560 CQ00 is actually completed/merged and native #563 blocked-by #560 read back; no interpretation of proposed historical DAG as completion.
- [ ] Confirm R-ARCH-STORE independently resolved before leaf READY; this proposal is not the decision.
- [ ] For CQ03A, validate bounded allowed write set: packages/control-plane/src/store/sqlite.ts; packages/control-plane/src/store/records.ts; packages/control-plane/src/store/store-contract.ts; packages/control-plane/src/store/errors.ts; packages/control-plane/src/index.ts; directly necessary type and Store tests.
- [ ] Move only type-only records and interface to records.ts/store-contract.ts; errors.ts owns each runtime error class once; sqlite.ts remains the legacy re-export boundary.
- [ ] Preserve direct sqlite.ts imports and package index public exports, including Store, JobRecord/LeaseRecord and SqliteStore / SqliteSingleActiveError / IncompatibleStoreSchemaError class identity.
- [ ] Keep SqliteStore constructor, DatabaseSync lifetime, exclusive file lock, migration head, SCHEMA_SQL execution, BEGIN/COMMIT/ROLLBACK, CAS SQL and SQL parameter sequencing byte-/semantic-equivalent.
- [ ] Forbid a second DB owner, generic repository abstraction, new cyclic runtime import and CQ03B/04 row-codec or lookup optimizations.
- [ ] Compile direct consumers and run unchanged Store, single-active, environment and runtime revisions suites; independent exact-HEAD review before controller admission/merge.
- [ ] Apply actual concurrency / AGENTS / overrides materiality classification and serial integration strategy; no simultaneous writes to shared version HEAD.
- [ ] After later implementation exists: real source checks and failing negatives run on exact candidate SHA; missing gates NOT_RUN, unavailable tuple BLOCKED.
- [ ] Independent source/code review on actual implementation HEAD required, distinct operator/session.
- [ ] Controller explicitly authorizes integration, no main merge/tag/Release qualification implied.

**Preflight verdict:** NOT_ADMITTED; all tests NOT_RUN; Review NOT_RUN; Ready NOT_ISSUED.
