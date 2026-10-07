# RT003 exact-base execution contract — OCI Digest / Provenance Binding

> **BOUND — authoritative state.** Bound by claude-code:runx-v04-controller to `version/v0.4.0@2189c48459ec954fcc11a1aea701fa0d8b20445d`; `PACK_CURRENT` for its builder dispatch. Any wording below describing this pack as a DRAFT, unbound, advisory, non-executable or `PACK_INVALID` describes the pre-binding preparation state and is superseded. Placeholder checks refer only to literal `<BIND_AT_…>` tokens; none remain.

**Draft origin base:** `version/v0.4.0@3a1250e65aa8ef8ee1150c105306ffece7517c0e` (tree `373329be74439ea23277bdf613cc51c27a4d5d3b`). **Executable base:** `2189c48459ec954fcc11a1aea701fa0d8b20445d` only after Controller binding. **Task Pack:** W1-R1 §RT003 at `b418ca97edda627557426fefdc7db75162f69424` (blob `75326dcf0122d5b562929100955a2c6c5771b6af`) plus shared frozen inputs/common rules — normative. This file maps authority onto known seams and narrows implementation freedom; it does not authorize implementation while RT002 is unmerged.

Issue `#120`. Risk high. `AGENT_FREEDOM=F1_BOUNDED_IMPLEMENTATION`. Required completion identities at binding: `RT001@72c404c2964a9c2ca486caaf80948fe81a51cfa4`, `RT002@2189c48459ec954fcc11a1aea701fa0d8b20445d`.

## 1. Required end state

1. A control-plane runtime-revision service in `packages/control-plane/src/runtime-revisions.ts` (or a cohesive split under `runtime-revisions/**` without widening scope) that owns durable BuildSource / RT003 operation state / RuntimeRevisionRecord / ConsumerReference behavior around the merged RT002 `BuildBackendResultPort`.
2. Additive SQLite persistence through the existing Store surfaces only: `packages/control-plane/src/store/schema.ts` (DDL + `TABLES`) and `packages/control-plane/src/store/sqlite.ts` (Store port, row mapping, transaction implementation). No parallel database, migration framework, NodeImage mutation, job/assignment schema rewrite, or production composition.
3. Build lifecycle: `REQUESTED -> BUILDING(op token, immutable input hash persisted before dispatch) -> VERIFYING -> READY | FAILED | PUBLICATION_AMBIGUOUS`. External backend/registry I/O happens outside transactions. The Store exposes a short atomic READY commit primitive that re-checks operation token + input hash + tenant and, in the same transaction, inserts the READY RuntimeRevisionRecord and marks the operation terminal. A stale completion performs zero mutation.
4. Independent verification before READY: the RT003 service itself invokes an injected registry-verification port to retrieve `repository@manifest_digest` for the selected platform after adapter success. Adapter success alone never makes READY. Registry unavailable/unverifiable keeps the op non-READY (`VERIFYING`/`PUBLICATION_AMBIGUOUS`).
5. Request-key idempotency: same key + same immutable input returns the same op; same key + different input is conflict. Restart reconstructs non-terminal ops from Store facts and never auto-dispatches a fresh backend build.
6. READY identity fields are append-only: repository, manifest digest, platform and source identity cannot be changed after READY. Store update paths enforce this; no delete-and-reinsert bypass.
7. Prebuilt registration accepts only a tenant-authorized immutable repository@manifest digest with explicit platform/index resolution and independent verification. Mutable tags, config-image IDs, platform mismatch, and legacy config seed/NodeImage rows are rejected/not auto-promoted.
8. Tenant-scoped service lookup/list derives tenant from a trusted principal object supplied by the caller; non-admin cross-tenant access is returned as not-visible/absent. Private evidence/provenance follows the same visibility rule.
9. Job and Environment consumer projection uses the merged RT001 `projectRuntimeRevision` / `projectRuntimeRevisionDescription` semantics so the materialization identity is the same repository + manifest digest. `ConsumerReference` add/remove and purge-eligibility preserve uncertain references (uncertainty => retain; P0 performs no registry deletion).
10. Preserve the legacy injected runtime-registry seam unchanged: `ControlPlaneDeps.runtimeRegistry` in `server.ts` is forwarded to `AgentGateway`, whose `buildAssignment()` resolves `job.spec.runtime` through the callback. RT003 does not edit those files. Old prebuilt Jobs without revision IDs continue using that injected path; WIR001 owns eventual production composition of the durable registry.
11. Focused L3 at `docs/implementation/v0.4/l3/RT003_revision-binding.md` before product code: interface inventory, RT003-K1..K6 mapped to exact methods/transactions, P/N/F/P5 mapping, S1 ownership, owner attribution to RT001/RT002/RT003/WIR001/INT001/VAL001.
12. Exact-HEAD evidence under `verify/v0.4-rt003/`; RT003-P5 is executed only by the separately dispatched local/zcode real-tuple validator.

## 2. Base-specific binding rules

- **S0 closed.** `packages/contracts/src/runtime-revision.ts` is read-only. Consume `RuntimeRevisionRecord`, `RuntimeConsumerReference`, `projectRuntimeRevision`, `projectRuntimeRevisionDescription`, `isReadyMutationAllowed`, `isRuntimeRevisionPurgeEligible`, manifest/media schemas, currentness helpers and the merged `BuildBackendResultPort`; do not change contracts.
- **RT003 operation status is persistence-internal.** The RT001 `BuildOperationPhase` shape is not edited to add RT003 service phases. RT003 may define a Store/service-local operation record/status for REQUESTED/BUILDING/VERIFYING/READY/FAILED/PUBLICATION_AMBIGUOUS while preserving all RT001 result facts at the adapter boundary. Any need to alter the frozen RT001 public contract is a Task Pack defect, not a local change.
- **RT002 consumed read-only.** Binding must re-verify the merged RT002 adapter module/path and exported factory/port implementation. Tests may inject a fake `BuildBackendResultPort`; production composition is forbidden here.
- **Registry verifier is injected.** RT003 may define a small internal verifier port returning selected-platform descriptor facts for `repository@digest`; it does not add an API route, CLI config, credentials surface or registry GC. WIR001 later wires the real implementation/configuration.
- **S1 holder.** Exact shared files at draft base are `store/schema.ts` and `store/sqlite.ts`. RT003 is expected first holder in merge order `[RT003, ALLOC001, ENV002, CHK002]`. Controller must confirm/record slot ownership at binding. S1 is serialization only, not a new completion edge.
- **Additive schema.** Add concern-owned tables/indexes (recommended names: `runtime_build_sources`, `runtime_build_operations`, `runtime_revisions`, `runtime_consumer_references`) without changing existing `jobs`, `assignments`, `node_image_*`, enforcement or allocation semantics. Add their names to `TABLES`. The current constructor executes `SCHEMA_SQL`; migration-on-v0.3 evidence proves additive startup against a copied v0.3 DB. No auto-promotion/backfill of mutable legacy runtime rows.
- **Atomic methods belong in Store.** Current Store is `store/sqlite.ts`; transaction-sensitive methods (claim/idempotency, state transition with token guards, READY commit, reference mutation) must be implemented there so K1/K3/K6 are not split across service-level multi-call races.
- **Legacy seam stays read-only.** `server.ts` and `agent-gateway.ts` are material/currentness paths but not writable by RT003. Tests prove the old injected callback still produces a JobAssignment runtime for prebuilt refs (RT003-P4) without requiring revision IDs.
- **No package/root change.** No `package.json`, lockfile, workspace, root TypeScript/vitest, CLI/config composition, or `control-plane/src/index.ts` edit. If binding reveals a required new dependency/shared export, stop for Controller slot/adjudication.
- **No API routes.** API002 owns public revision management routes. Service tests call RT003 directly with trusted principal fixtures.

## 3. Required gates and evidence

All final code/evidence must be validated on one exact tested code SHA C, with any evidence-only commit E containing only `verify/v0.4-rt003/**`:

```text
pnpm install --frozen-lockfile
pnpm --filter @ecf/control-plane typecheck
pnpm exec vitest run --project @ecf/control-plane
pnpm typecheck
pnpm test
```

Controller records the binding-time baseline counts. Final counts must be >= that baseline with zero failures. Required service/schema suite includes every oracle in `TEST_MATRIX.yaml` plus migration-on-v0.3 evidence. The Web Builder cannot claim local gate results it did not run.

RT003-P5 is a separate local/zcode validator dispatch after implementation: exact RT002-built revision, durable RT003 record, independent cold retrieval by repository@digest from a host/runtime with no builder image store. Record exact code SHA/tree, registry identity, build/result identity, revision id/digest/platform, retrieval command/result, host/runtime identity and explicit non-claims. It is never inferred from RT002-P4 or unit fakes.

Evidence files are raw `.txt` plus `SHA256SUMS` under `verify/v0.4-rt003/<run-id>/`, with exact code SHA/tree, base, host/toolchain, commands/exits/counts and sanitized outputs. Never commit credentials/private hidden data.

## 4. Stop conditions

Stop and route to Controller (`#110`, copy on `#120`) for:

- any need to edit RT001 contracts/S0, `server.ts`, `agent-gateway.ts`, API routes, CLI/config composition, root manifests/lockfile, allocator/Environment/runner, or registry deletion;
- any S1 conflict/drift in `store/schema.ts` or `store/sqlite.ts`, or if RT003 is no longer current slot holder;
- merged RT002 surface differing materially from this draft mapping;
- need to weaken any RT003-K* predicate or P/N/F oracle;
- claim-time drift into a `material_paths` entry requiring rebind per ADS §7;
- inability to express K1 READY commit or K3 idempotency as atomic Store behavior without widening authority;
- real registry environment unavailable when P5 validation starts: P5 is BLOCKED with command/exit/output, never replaced by unit/fake evidence.

Builder output after binding: one focused PR from `task/v0.4-RT003-revision-binding` to `version/v0.4.0`, implementation + L3 + exact-SHA validation evidence, then fresh independent Strong-capable review. No self-review, merge or Validation-stage claim.
