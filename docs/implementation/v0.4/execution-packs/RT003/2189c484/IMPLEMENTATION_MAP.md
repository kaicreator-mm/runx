# RT003 implementation map — OCI Digest / Provenance Binding

> **BOUND — authoritative state.** Bound by claude-code:runx-v04-controller to `version/v0.4.0@2189c48459ec954fcc11a1aea701fa0d8b20445d`; `PACK_CURRENT` for its builder dispatch. Any wording below describing this pack as a DRAFT, unbound, advisory, non-executable or `PACK_INVALID` describes the pre-binding preparation state and is superseded. Placeholder checks refer only to literal `<BIND_AT_…>` tokens; none remain.

**Draft origin:** `version/v0.4.0@3a1250e65aa8ef8ee1150c105306ffece7517c0e` / tree `373329be74439ea23277bdf613cc51c27a4d5d3b`. **Executable binding:** `2189c48459ec954fcc11a1aea701fa0d8b20445d` only. Branch after binding: `task/v0.4-RT003-revision-binding`.

## Actual seams at the draft base

- **RT001 public contract — read only:** `packages/contracts/src/runtime-revision.ts` is present and exported from `@ecf/contracts`. Relevant frozen surfaces include `BuildSource`, `BuildRequest`, `BuildBackendResultPort`, `RuntimeRevisionRecord`, `RuntimeConsumerReference`, `projectRuntimeRevision`, `projectRuntimeRevisionDescription`, `isReadyMutationAllowed`, `isRuntimeRevisionPurgeEligible`, manifest/config digest distinction, publication/currentness helpers. RT003 consumes; it never edits S0.
- **RT002 adapter — read only after merge:** current bound pack places the adapter in `packages/control-plane/src/build-adapter/`; RT003 binding must re-verify the actual merged module/export shape and use only the RT001 port contract. No RT002 code is edited here.
- **Shared Store DDL/registration:** `packages/control-plane/src/store/schema.ts` contains one additive `SCHEMA_SQL` string and the `TABLES` registry. RT003's S1 work adds its concern tables/indexes here and appends their names to `TABLES`; this is the exact shared schema/migration-registration file at the draft base.
- **Shared Store port/SQLite implementation:** `packages/control-plane/src/store/sqlite.ts` defines the `Store` interface, row mapping and `SqliteStore`. Its constructor executes `SCHEMA_SQL` after single-active admission. RT003 adds typed records/mappers and short transaction methods here; this is the exact second S1 shared file.
- **Legacy runtime lookup composition seam — read only:** `packages/control-plane/src/server.ts` declares optional `ControlPlaneDeps.runtimeRegistry?: (ref: RuntimeRef) => RuntimeRevision | undefined` and forwards it unchanged when constructing `AgentGateway`.
- **Legacy assignment lookup seam — read only:** `packages/control-plane/src/agent-gateway.ts` stores that callback and `buildAssignment()` resolves `job.spec.runtime` with it before returning `JobAssignment.runtime`. This seam is the RT003-P4 compatibility target; RT003 does not change it.
- **Package root — read only:** `packages/control-plane/src/index.ts` remains unchanged. Public production composition/export decisions are WIR001-owned.
- **Tests:** `packages/control-plane/test/` is already included by the package Vitest project. New RT003 tests use `runtime-revisions*.test.ts`; no root test config change is required.

## Proposed cohesive service shape inside the write set

`packages/control-plane/src/runtime-revisions.ts` (single-file default; a cohesive split under `runtime-revisions/**` is allowed without changing semantics):

- trusted principal shape for service-only authorization (`tenant`, deliberate `isAdmin`); no HTTP/auth parsing here;
- RT003-local durable operation status/type for `REQUESTED | BUILDING | VERIFYING | READY | FAILED | PUBLICATION_AMBIGUOUS` without modifying RT001 contracts;
- injected dependencies: `Store`, merged RT002 `BuildBackendResultPort`, backend capability, independent `RuntimeManifestVerifier`, clock/id/token factories as needed for deterministic tests;
- `requestBuild(...)`: normalize/fingerprint input, atomically claim `(tenant, request_key, input_hash)` in Store, persist REQUESTED/BUILDING token before calling RT002 outside a transaction, record safe backend outcome, enter VERIFYING;
- `verifyAndCommitReady(...)`: independently verify repository@digest/platform outside SQLite, then invoke one Store atomic READY method carrying verified facts + token/input/tenant;
- `retryVerification(...)`: only re-verifies an existing ambiguous/current operation; never dispatches a new build;
- `registerPrebuilt(...)`: immutable digest + explicit platform/index resolution + authorization + independent verification, then atomic insert as `source_kind=prebuilt`;
- `getRevision/listRevisions`: principal-derived tenant scope with deliberate admin visibility and not-visible/absent behavior;
- `projectForJob/projectForEnvironment`: both delegate to the same RT001 projection logic and therefore return identical repository/digest identity;
- `addConsumerReference/removeConsumerReference/getPurgeEligibility`: Store-backed reference semantics; uncertainty means retain; no registry deletion;
- `reconstructNonTerminalOperations()`: read-only restart view used by callers/reconciliation; does not auto-dispatch backend effects.

## Store additions and transaction boundaries

Recommended additive tables (names may only be adjusted at binding for an existing naming collision; semantics may not change):

- `runtime_build_sources` — immutable source metadata keyed by source id + tenant;
- `runtime_build_operations` — request key, immutable input hash, operation token, state, backend/publication observation, sanitized refs; unique `(tenant, request_key)` enforces RT003-K3;
- `runtime_revisions` — serialized/columnized RT001 `RuntimeRevisionRecord` facts; READY identity fields immutable by Store methods;
- `runtime_consumer_references` — `(tenant, revision_id, consumer_kind, consumer_id)` identity with uniqueness.

Required Store methods (names are internal F1 choices, behavior is fixed):

1. atomic claim/replay for request key + input hash;
2. guarded operation transition with expected token/input/tenant;
3. **atomic READY commit**: BEGIN IMMEDIATE/short transaction; re-read current operation; reject stale token/input/tenant; insert READY revision and mark operation READY together; COMMIT; no external I/O inside;
4. prebuilt READY insert after verifier success;
5. get/list by tenant + deliberate admin path;
6. immutable READY update guard / no identity mutation path;
7. consumer-reference add/remove/list with exact identity;
8. restart list of non-terminal operations and persisted ambiguous facts.

The service must not assemble K1 from several unguarded Store calls. If the existing `SqliteStore` transaction helper shape cannot express this atomically within `sqlite.ts`, stop for Controller adjudication rather than widening scope.

## S1 serialization

Current order is `RT003 -> ALLOC001 -> ENV002 -> CHK002`. RT003 is expected to be the first S1 holder after RT002 completion. This is **write serialization, not a dependency edge**. Binding must record that `schema.ts` and `sqlite.ts` still match this map and that no other S1 task has merged an overlapping edit. Once RT003 merges, every later S1 pack rebinds to the new Store files; RT003 never pre-edits their tables/helpers.

## Oracle-to-code map

- **RT003-K1:** service verification flow + Store atomic READY commit; `P1/N1/N2/F1`.
- **RT003-K2:** Store READY mutation guard; `N6`.
- **RT003-K3:** unique request-key claim + atomic replay/conflict; `N5`.
- **RT003-K4:** principal-scoped service lookup/private evidence; `N3`.
- **RT003-K5:** shared RT001 projection helper used for both consumer paths; `P3`, plus legacy callback regression `P4`.
- **RT003-K6:** ConsumerReference Store methods + uncertainty-retains service predicate; `F3`.
- **Restart/migration:** file-backed SQLite reopen `F2`, copied v0.3 DB additive startup `F4`.
- **Real tuple:** separate exact-SHA validator `P5` only.

## Minimal Builder order after Controller binding

1. Claim-time staleness/identity check: no BIND placeholders, exact live base/tree, RT001+RT002 completion identities, S1 holder, material paths and pinned standard. Draft placeholders => PACK_INVALID.
2. Write `docs/implementation/v0.4/l3/RT003_revision-binding.md` before product code with exact Store/service/adapter/verifier interfaces and all kernel/oracle ownership.
3. Write tests first: N5/K3 idempotency/concurrency, N2 currentness, K1 atomic READY/crash boundary, N3 auth, N6 immutability, F3 retention, F4 migration, P4 legacy regression.
4. Add additive DDL/TABLES and Store methods in the S1 slot; then implement service orchestration with all external adapter/registry calls outside transactions.
5. Run repo gates and migration/crash suites on exact code SHA C via local validator; commit only evidence under `verify/v0.4-rt003/**` as E if following the evidence-commit convention.
6. Run RT003-P5 only through the separately dispatched local/zcode real-tuple validator on the exact candidate; a new code SHA invalidates prior P5.
7. Open one PR to `version/v0.4.0`; request a fresh independent Strong-capable exact-SHA review. Builder never self-reviews or merges.

## Hard exclusions

No edits to `packages/contracts/**`; no `server.ts`/`agent-gateway.ts` production wiring; no API routes; no CLI/config/root manifests/lockfile; no allocator, Environment state machine, runner/gateway handler, scheduler/lease changes; no legacy NodeImage/config seed auto-promotion; no mutable-tag execution; no registry deletion/GC; no WIR001 composition; no INT001 assembled reuse claim; no VAL001/Release claim.
