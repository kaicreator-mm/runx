# CHK001 implementation map

> **BOUND — authoritative state (Controller reconciliation, 2026-10-02).** This pack is bound to `version/v0.4.0@2e2720caeb6832b0292382dbb2b94709490afd0c` (pack commit `d23ae3e9b15432daf589eb778290371ea2fc8668`; dependency completion RT001@72c404c2964a9c2ca486caaf80948fe81a51cfa4, ENV001@2e2720caeb6832b0292382dbb2b94709490afd0c) and is `PACK_CURRENT` for its builder dispatch. Any wording below that calls this pack a DRAFT, unbound, advisory, non-executable or `PACK_INVALID` describes the pre-binding preparation state and is superseded by this banner. Placeholder checks refer only to literal `<BIND_AT_…>` tokens; none remain.

**Preparation base:** `version/v0.4.0@3a1250e65aa8ef8ee1150c105306ffece7517c0e`, tree `373329be74439ea23277bdf613cc51c27a4d5d3b`. **Final exact base:** `2e2720caeb6832b0292382dbb2b94709490afd0c` and must be written by the Controller only after ENV001 accepted/merged completion. This file maps the draft against files that actually exist on the preparation base, while clearly separating the non-authoritative ENV001 Phase-A reference.

Target Builder branch after binding: `task/v0.4-CHK001-checkpoint-contract`. This analysis dispatch creates only `prep/v0.4-CHK001`; it does not create or authorize the task branch.

## 1. Actual seams on the preparation base

### `packages/contracts/src/index.ts`

Actual last lines at `3a1250e6` include the existing legacy contract exports followed by:

```ts
export * from "./engine.ts";
export * from "./runtime-revision.ts";
```

RT001 therefore occupies serialized export slot 1 on this base. ENV001 is not yet integrated here. At final CHK001 binding the Controller must re-read this exact file after ENV001 merge and verify slot 2, then CHK001 may add exactly one slot-3 export for its module immediately after ENV001. No reorder, cleanup, comment change or unrelated export is in scope.

### `packages/contracts/src/runtime-revision.ts` — merged RT001, read-only

Actual contract identity is `RUNTIME_REVISION_CONTRACT_VERSION = "0.4.0-rt001-r1"`. Relevant exported facts available to CHK001 include:

- `ManifestDigestSchema` / `ManifestDigest` and `ManifestMediaTypeSchema` / `ManifestMediaType`;
- `RuntimeRevisionRecordSchema` / `RuntimeRevisionRecord` with `revision_id`, tenant/visibility, source kind, platform, immutable repository + manifest digest/media type, created time, publication/currentness facts and state;
- `isPublicationReady`, `isBuildCurrentnessValid`, `isRuntimeRevisionReady`, `isReadyMutationAllowed`;
- `RuntimeConsumerReferenceSchema` / `RuntimeConsumerReference` and consumer-neutral revision projection helpers.

CHK001 uses the merged runtime revision identity/platform compatibility facts and does not edit this module or create an Environment-private runtime schema.

### `packages/contracts/src/environment.ts` — not present on the preparation base

This absence is material and is why the draft remains unbound. The currently accepted Phase-A reference `task/v0.4-ENV001-environment-contract@2ce6dbc8c03484c5a522447c0010de9ce4de524e` is informative only. It currently exports, among other ENV001-owned facts:

- `ENV001_CONTRACT_VERSION`;
- `EnvironmentSchema` / `Environment` with `env_id`, tenant, opaque `revision_id`, `workspace_contract`, state, generation/state_version, `current_owner_id`, `current_checkpoint_id`, `next_checkpoint_revision`, active operation and tombstone;
- `RuntimeOwnerSchema` / `RuntimeOwner` with env/generation/allocation/node/incarnation/materialization/workspace/enforcer identity;
- `EnvironmentOperationSchema` / `EnvironmentOperation` with expected generation/state_version, op kind, idempotency/input hash, pinned owner/checkpoint and effect identity;
- `EnvironmentIdleFactsSchema` / `EnvironmentIdleFacts`, `isEnvironmentIdle`, execution/allocation terminal distinction and other admission/currentness predicates.

These names are **not** a completion identity. Controller binding must replace this section with the exact merged ENV001 SHA/tree/path/export set if it differs. CHK001 consumes those types/predicates; it never patches or duplicates them.

### `packages/contracts/src/common.ts` — read-only shared helpers

The merged codebase already exposes `IdSchema`, `TimestampSchema`, `sha256Hex`, `stableStringify` and related pure helpers used by RT001/ENV001. CHK001 may reuse them for server-generated IDs, timestamps, deterministic canonical manifest identity and hashes; it does not change common helpers.

### `packages/contracts/package.json`, `tsconfig.json`, `vitest.config.ts`

`@ecf/contracts` is private ESM; its only package dependency on the preparation base is `zod`. `typecheck` is `tsc --noEmit -p tsconfig.json`; `test` is `vitest run --project @ecf/contracts`; `vitest.config.ts` delegates to root `definePackageProject`. No new dependency or manifest/toolchain edit is needed or allowed.

## 2. Proposed CHK001 module map inside the write set

The frozen Task Pack permits one versioned module or a small split module. Preferred minimal shape is `packages/contracts/src/checkpoint.ts`; a split `packages/contracts/src/checkpoint/` is allowed only if it improves clarity without widening scope. Exact syntax/names are F1 implementation detail, but the following public concepts must be represented.

### Version and Workspace representation

Equivalent exports should provide:

- CHK001 contract version identity and a Workspace contract version identity;
- `WorkspaceEntryType` limited to directory / regular file / symlink;
- `WorkspaceManifestEntry` with safe relative path, ordinary POSIX mode, and mutually appropriate regular-file size/hash or opaque symlink target facts;
- `WorkspaceManifest` / `WorkspaceManifestLimits` with deterministic canonical identity and configured count/file/total-byte limits;
- pure validation/canonicalization helpers that reject absolute/parent traversal, duplicates, link-ancestor writes, unsupported version, forbidden entry kinds and quota overflow.

Canonicalization implementation may use existing `stableStringify`/`sha256Hex` only after layout validation. It must not infer excluded metadata or dereference symlinks. If exact canonical path normalization cannot be decided without new public semantics, stop and route to the Controller rather than inventing a rule.

### Immutable Checkpoint descriptor

Equivalent schema/type should bind:

- checkpoint ID, tenant and `env_id`;
- monotonically increasing published revision (gaps permitted);
- workspace contract version;
- pinned RT001 runtime revision identity + platform compatibility (and immutable digest identity where the frozen mapping requires it);
- archive hash, canonical manifest hash, exact size and immutable backing object reference(s);
- producing ENV001 operation/owner/generation identity;
- commit timestamp;
- no signed URL or transient credential-bearing transport field.

### Publication/currentness contract

Equivalent pure types/predicates/ports should represent:

- a reserved monotonic revision and opaque operation token/currentness attempt;
- completed durable backing facts (bytes/size/hash verified) separate from metadata currentness;
- exact current `(tenant, env, generation, owner, active op, state_version)` comparison against the ENV001 authority;
- one decision that authorizes descriptor insertion + current pointer advance only when every durable/currentness predicate passes;
- same-key response-loss observation without implicit recapture; no currentness inference from object presence alone.

No SQLite transaction or object adapter is implemented here. CHK002/CHK003/CP owners consume the pure contract later.

### Restore compatibility/staging contract

Equivalent pure types/predicates/ports should distinguish:

- absent current reference;
- missing backing/descriptor;
- wrong tenant/environment/revision/runtime/platform/workspace version;
- archive/manifest/size corruption;
- valid descriptor compatible with the pinned restore attempt;
- staged validation complete vs partial/unsafe staging;
- install authorization after complete validation only.

No predicate may grant Environment READY. The caller/ENV owner completes owner/image/enforcer/currentness checks after successful staged restore.

### Ports only

Interfaces may model capture, backing put/read verification, publication and staged restore coordination, but must remain dependency-inversion boundaries. No `node:fs`, tar library, SQLite, storage implementation, CP Store, node-agent, network, provider or runtime process code belongs in the CHK001 module.

## 3. Tests and fixtures

Preferred test file: `packages/contracts/test/checkpoint.test.ts` (or `checkpoint*.test.ts` split by concern). Every case from `TEST_MATRIX.yaml` must exist as a test with the `case_key` visible in the title until/unless the Controller supplies normative IDs in a revised Task Pack.

Public-safe fixture directory may be `packages/contracts/test/fixtures/chk001/` for canonical manifest JSON/objects and bounded sentinel specifications. Fixtures must contain no secrets/signed URLs/private Hidden data and must not be represented as real OS/tar/object-store evidence. The outside-root sentinel fixture proves only the contract exclusion/specification in CHK001; actual Linux/codec proof belongs to CHK002/CHK003.

## 4. L3 and evidence

`docs/implementation/v0.4/l3/CHK001_checkpoint-contract.md` must include:

- interface/version inventory and predecessor identities;
- exact fidelity table: preserved vs explicitly excluded state;
- path/layout validator rules and canonical identity rule;
- Checkpoint descriptor field/immutability matrix;
- publication ordering/currentness/CAS matrix;
- restore compatibility/distinct failure matrix;
- mapping from every `TEST_MATRIX.yaml`/`FAILURE_MATRIX.yaml` case to code/tests;
- owner attribution: RT001 runtime identity, ENV001 environment/owner/op truth, CHK001 pure contract, CHK002 capture/storage implementation, CHK003 restore implementation, INT001 assembly, VAL001 validation.

Final gate evidence goes under `verify/v0.4-chk001/<run-id>/` only after all final code changes. Code commit C is tested; evidence commit E touches only that directory.

## 5. Minimal Builder order after binding

1. Verify Controller binding: no placeholder remains; dependency completion is RT001 + exact ENV001 merged SHA; live target/base/branch and all `material_paths` are current; core inventory complete.
2. Draft/update L3 fidelity/currentness/restore matrices from frozen authority before production code.
3. Write pure tests for every mapped Positive/Negative/Failure case.
4. Implement the pure versioned contract module and failure/currentness predicates; keep predecessor modules read-only.
5. Add exactly one slot-3 export line to `packages/contracts/src/index.ts` after ENV001's line.
6. Run all five repo gates on final code commit C; record evidence in E; open one focused PR to `version/v0.4.0`; request fresh independent exact-SHA review.

## 6. Hard exclusions

RT001/ENV001 edits or schema duplication; tar/PAX codec implementation; object storage adapter/upload; SQLite Store/schema/migration/transaction code; CP Save/Release/Resume orchestration; node-agent extraction/staged filesystem install; foreign mount traversal; historical restore/fork/rollback API; rootfs/volume/memory/process snapshot; advanced/unscoped GC; scheduler/provider/network/runtime effects; API/UI/CLI composition; package manifest/lockfile/toolchain edits; secrets/signed URLs in committed artifacts; any claim that CHK001 pure fixtures prove real durability or Linux fidelity.
