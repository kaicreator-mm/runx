# CQ03A — pinned source reconnaissance and future implementation map

**Preparation source: `60c442f9cf4e897e16965ba867303ea2f1cae42c` (tree `5652f96bb818b8c36281856d7da48fbc2b1f5a28`), NOT_ADMITTED, no implementation.** Frozen Task Pack [CQ03A](https://github.com/kaicreator-mm/runx/blob/08d23d732db490fb3e9dd5682059803237be20ca/docs/implementation/v0.6.1/TASK-PACKS.md?plain=1#L60-L65) and [#563](https://github.com/kaicreator-mm/runx/issues/563) are authoritative. Blob identities below are the *read* anchors; at implementation re-read the full current source.

| Exact source at preparation base | Obligation / boundary |
|---|---|
| `packages/control-plane/src/store/sqlite.ts (blob 03fec50ade7c7f4d5ddf243f2de5f43b1ba92ce3)` | Move only type-only records and interface to records.ts/store-contract.ts; errors.ts owns each runtime error class once; sqlite.ts remains the legacy re-export boundary. |
| `packages/control-plane/src/index.ts (blob a993e9e14cd6bb829879fd899941e2513c4def62)` | Preserve direct sqlite.ts imports and package index public exports, including Store, JobRecord/LeaseRecord and SqliteStore / SqliteSingleActiveError / IncompatibleStoreSchemaError class identity. |
| `packages/control-plane/src/store/schema.ts (blob 88be9228f44b4f3d475ff9ad85b838cd0f6703e6)` | Keep SqliteStore constructor, DatabaseSync lifetime, exclusive file lock, migration head, SCHEMA_SQL execution, BEGIN/COMMIT/ROLLBACK, CAS SQL and SQL parameter sequencing byte-/semantic-equivalent. |
| `packages/control-plane/src/store/migrations.ts (blob f6e140d2454d12d440cc8df04d97c6b75f316122)` | Forbid a second DB owner, generic repository abstraction, new cyclic runtime import and CQ03B/04 row-codec or lookup optimizations. |

## Owner/read/write direction
- Keep `packages/control-plane/src/store/sqlite.ts` as only runtime `DatabaseSync` / `SqliteStore` owner. Its current public declarations start around 107–533; implementation class at 2011; single-active lock at 1613–1670; migration at 1893–1927. Source `index.ts` exports named Store/row types from sqlite and `SqliteStore`/lock/schema errors; re-export compatibility is mandatory.
- Future `records.ts` imports **types** from `@ecf/contracts`; `store-contract.ts` consumes record types via `import type` only; `errors.ts` defines each runtime class exactly once. `sqlite.ts` imports/re-exports these definitions; `index.ts` retains identical public symbol names. Import graph: contracts -> records -> store-contract (type); errors independent; sqlite -> these modules; consumer -> sqlite facade. No reverse runtime path from declarations into sqlite.
- Current `SqliteStore` constructor (`new DatabaseSync`, single-active lock, `prepareCompatibleSchema`, `SCHEMA_SQL`) remains unchanged. No movement of `run/get/all`, row conversion, SQL, transaction, optimistic checks or `SCHEMA_SQL`. A direct imported class and its package-index re-export must be referentially equal.
- Enumerate public records (JobRecord, LeaseRecord, AllocationRecord, AgentRecord, ArtifactRecord, NetworkUsageRecord, CatalogRecord, AssignmentRecord, WoodpeckerLeaseRow, NodeImageRegistrySnapshot, EvidencePatch, JobFilter, LeaseFilter), RT003/ENV002 and reuse-catalog types; confirm *each* import path including non-index direct consumers before moving.


## Bounded negative obligations
- **T01 / public-types:** Compile package index and direct sqlite.ts imports after extraction. Oracle: All original named value exports still refer to exactly one constructor; type exports remain visible.
- **T02 / error-identity:** Create each RuntimeRevisionStoreError, EnvironmentStoreError, ReuseCatalogStoreError, SqliteSingleActiveError, IncompatibleStoreSchemaError through every public import route. Oracle: Same constructor reference / instanceof / error fields / name / message.
- **T03 / store:** Run packages/control-plane/test/store.test.ts and affected Store negative paths. Oracle: Record/CAS/transaction/rollback semantics and error shape unchanged.
- **T04 / single-active:** Run packages/control-plane/test/store-single-active.test.ts under actual eligible nonroot environment. Oracle: Second file-backed owner denied; no leaked lock; root and Windows READONLY posture honestly disclosed.
- **T05 / environment:** Run environment-store and environment-lifecycle tests. Oracle: No alternative DB/transaction owner, same migration and fencing.
- **T06 / revision:** Run runtime-revisions and conflict/ambiguity tests. Oracle: Reference claim / revision state / malformed row denial unchanged.
- **T07 / structure:** Diff old/new sqlite owner slices and import graph; assert no sqlite/records/errors runtime cycle. Oracle: No SQL, schema-head, constructor, begin/rollback, CAS or migration edits.
- **T08 / typecheck:** pnpm --filter @ecf/control-plane typecheck, pnpm typecheck where available. Oracle: Existing source and package consumer imports compile without suppressions.

There is no implementation branch, local test execution, or validation evidence from this preparation artifact. Paths added here belong only to `.agent/execution/CQ03A/` until the controller admits a later work item.
