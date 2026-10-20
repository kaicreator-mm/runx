# R-ARCH-STORE — source-pinned decision proposal (not a freeze)

**PRE-FLIGHT ONLY / INDEPENDENT REVIEW REQUIRED / NO READY.** Authority: #580 preparation; frozen https://github.com/kaicreator-mm/runx/blob/08d23d732db490fb3e9dd5682059803237be20ca/docs/implementation/v0.6.1/TASK-PACKS.md §CQ03A/B/CQ04; #563; version #559. Source integration `60c442f9cf4e897e16965ba867303ea2f1cae42c`, tree `5652f96bb818b8c36281856d7da48fbc2b1f5a28`. Do not extrapolate this proposal to CQ03B codec implementation or CQ04 index/query change.

## Inspection evidence
- `packages/control-plane/src/store/sqlite.ts` blob `03fec50ade7c7f4d5ddf243f2de5f43b1ba92ce3`: record declarations ~107–533, `Store` interface starts ~533, checkpoint/release types ~918–1217, `SqliteSingleActiveError` at 1613, single-active admission ~1630–1670, `ENV002_SCHEMA_VERSION` and `IncompatibleStoreSchemaError` at 1893–1908, `prepareCompatibleSchema` at 1910–1928, v0.6 product types ~1935–1952, `SqliteStore` at 2011. This module is 6,112 lines; these positions are source-specific, NOT currentness-independent contracts.
- `packages/control-plane/src/index.ts` blob `a993e9e14cd6bb829879fd899941e2513c4def62`, around 49–70, re-exports `SqliteStore`, `SqliteSingleActiveError`, `IncompatibleStoreSchemaError`, `ENV002_SCHEMA_VERSION`, `Store` and named record types from `./store/sqlite.ts`.
- `packages/control-plane/src/store/schema.ts` blob `88be9228f44b4f3d475ff9ad85b838cd0f6703e6`; `migrations.ts` blob `f6e140d2454d12d440cc8df04d97c6b75f316122`. Sole schema authority `STORE_SCHEMA_VERSION_HEAD` and migration loop stay in current owner. Constructor opens `node:sqlite DatabaseSync`, performs file-backed exclusive admission before schema, closes on error and preserves same handle lifetime.
- Source `sqlite.ts` defines runtime error classes `RuntimeRevisionStoreError` (~420), `EnvironmentStoreError` (~472), `ReuseCatalogStoreError` (~489), `SqliteSingleActiveError` (~1613), `IncompatibleStoreSchemaError` (~1895). They must remain **one constructor per error**, including consumers importing `sqlite.ts` directly.

## Proposed bounded decision
1. Approve **only mechanical** movement of type-only declarations to `records.ts` / `store-contract.ts`, with `import type` edges; and **one original value definition** of each error moved to `errors.ts`. `sqlite.ts` remains the compatibility re-export facade, `index.ts` preserves legacy exported names. Keep class identity consistent across direct module and package-index import, including `instanceof`, `.code`, field values, `.name` and messages.
2. Explicit direction: `@ecf/contracts` (types) -> `records.ts` -> `store-contract.ts` (type only); `errors.ts` pure runtime error constructors; `sqlite.ts` may import these types/errors and sole-owner schema/migrations; consumers import `sqlite.ts` compatibility or `index.ts`. **No** `records.ts` or `errors.ts` runtime import back into `sqlite.ts`. Validate import graph with TS resolution, not only lexical cycle count.
3. Database owner still **only `SqliteStore`**: do not introduce a repository adapter or second connection. Preserve constructor, `acquireSingleActiveLock` EXCLUSIVE main-schema probe, `PRAGMA user_version` compatible-schema migration, exact DDL, all `BEGIN IMMEDIATE` / `BEGIN` / `ROLLBACK` and CAS predicate/parameter ordering. A read-only declaration extraction does not authorize transaction/fence/coalescing logic edits.
4. Do not shift row codecs, runtime-revision query, dynamic record_json, OCI candidate search or schema index in CQ03A. CQ03B follows CQ03A serially. CQ04, the separate #549 disposition and old-source schema-reopen qualification remain later independent gates; do not bootstrap them via this metadata proposal.

## Hard reject / counterexamples
- New `class EnvironmentStoreError` in both `sqlite.ts` and `errors.ts` => `instanceof` fails after crossing public entrypoint; reject.
- Moving `prepareCompatibleSchema` to a new owner/connection or changing PRAGMA/BEGIN ordering => single-active/upgrade and rollback observable drift; reject.
- Runtime cycle `sqlite -> records -> sqlite` or broad service imports from declarations => initialization drift and module binding risk; reject.
- Modified revision claim CAS, mismatched error code / duplicate runtime class, null/decode behavior change => not mechanical; stop and route new architecture approval.

## Proposed independent R-ARCH-STORE review gate
- Pin exact implementation candidate SHA/tree; compare before/after named exports, type public API, constructor and SQL transaction owners, import DAG; record findings by severity and source line.
- Typecheck control-plane **and consumers**; target `packages/control-plane/test/store.test.ts`, `store-single-active.test.ts`, `environment-store.test.ts`, `environment-lifecycle.test.ts`, `runtime-revisions.test.ts`, relevant direct import/instanceof negatives. Prove errors through sqlite + package index share reference identity. Preserve strict fail closed on malformed/corrupt state.
- Real nonroot Linux SQLite/single-active and file read-only tests belong to independent validator; root or Windows READONLY behavior is not a false PASS. CQ11 later owns full rollback/old source reopen. State all not executed gates **NOT_RUN** now.

**Questions for reviewer:** Does moving the type `Store` introduce runtime imports through public barrels? Are any direct consumers relying on error constructor identity or other extra exports not enumerated? Is every transaction/startup path exactly owned by current sqlite.ts? These are review questions, not allegations of defects.

**Proposed disposition:** bounded extraction is feasible subject to independent R-ARCH-STORE approval. `ARCH_DECISION=PROPOSED`, `READY=NO`, `PRODUCT_CODE_CHANGED=NO`, `CHECKS=NOT_RUN`.
