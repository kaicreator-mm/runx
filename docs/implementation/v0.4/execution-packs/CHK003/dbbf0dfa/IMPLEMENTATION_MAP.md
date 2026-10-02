# CHK003 draft implementation map — Checkpoint Restore

> **DRAFT / analysis only.** Origin: `version/v0.4.0@dbbf0dfad67c70d18b496fc8bd2ed806ea1d5c4a`, tree `17cb7de391323eb9ffbbfbdfab7e349509ac1d26`. Future Builder branch is `feat/v0.4-CHK003` only after Controller binding. `prep/v0.4-CHK003` is never a Builder branch.

## 1. Actual seams on the draft base

### `packages/contracts/src/checkpoint.ts` — merged CHK001, read only

Latest checkpoint-contract implementation on the current integration history is `89efcb661f920c10034f1114042ba6175c3af6f8` (`fix(contracts): bind CHK001 identity and publication authority (#114)`). CHK003 consumes, without redefining:

- `CheckpointDescriptor` with tenant/env/checkpoint revision, workspace version, pinned runtime revision/platform/manifest digest, immutable archive/manifest object refs + size/hash;
- `CheckpointRestoreRequest`, `RestoreBackingObservation`, `CheckpointRestoreCompatibility` and `checkCheckpointRestoreCompatibility(...)`;
- `StagedRestoreValidation`, `canInstallStagedRestore(...)`, `StagedRestorePort`;
- Workspace manifest/version/path/entry/limit contracts and canonical validation rules.

CHK001 intentionally contains no filesystem/tar/storage implementation and no READY transition. CHK003 supplies the node-side mechanics while preserving that authority boundary.

### `packages/node-agent/src/index.ts` — current package export surface

The current module explicitly re-exports config/client/runtime/logs/accounting/JobRunner/reaper/AgentLoop/main/gate/host-provision. There is no checkpoint restore export and no Environment/S3 registry on this base. A bound CHK003 may add a focused restore export and only the live S3 registration line(s) authorized by Controller binding.

### `packages/node-agent/src/runner.ts` — generic Job runner, read only

This is the legacy Job lifecycle executor with queue/admission/network-gate/artifact behavior. W1-R1 forbids a broad generic Job runner rewrite. CHK003 does not add restore behavior to this class and does not change Job terminal semantics.

### `packages/node-agent/src/main.ts` — composition/storage precedent, read only

The real agent entrypoint defines a dependency-free local fs implementation of contracts `StorageBackend`; production OSS is composed elsewhere (`@ecf/cli`). This proves CHK003 can depend on an injected contracts storage port without adding `@ecf/storage` to node-agent. `main.ts` remains read only for CHK003; RES002/WIR001 own production orchestration/composition.

### `packages/node-agent/package.json`

`@ecf/node-agent` currently depends on `@ecf/contracts`, `@ecf/network`, and `zod`; scripts are `tsc --noEmit -p tsconfig.json` and `vitest run --project @ecf/node-agent`. No tar/archive dependency exists. Package/lockfile edits are outside the CHK003 write set.

### `packages/storage/**` — read-only storage transport material

`@ecf/storage` exposes Fs/Mem/OSS backends around the shared contracts StorageBackend. CHK003 uses storage reads through an injected port; it does not change generic storage adapters, credentials, keys or manifests. Exact production OSS behavior is a non-claim unless separately validated.

### RT003 — not merged on the draft base

The concurrent `prep/v0.4-RT003` analysis draft proposes `packages/control-plane/src/runtime-revisions.ts`, but that draft is not completion authority and must not be imported as fact. Controller binding must replace the RT003 placeholder with the exact merged SHA/tree and exact supported lookup/projection that yields pinned revision/platform/manifest identity plus the authoritative runtime-side restore limit if that is where the frozen design places it.

### S3 registry — absent on the draft base

The current node-agent tree contains no Environment owner/runner registry. W1-R1 says ENV003 introduces node-side Environment owner/runner modules + S3 and CHK003 later uses S3 registration, but CHK003 has no ENV003 dependency edge. Therefore this draft does not guess a file. Controller binding must re-read live S3 serialization and bind the holder/path actually present at the then-current target.

## 2. Proposed owned module

Preferred minimal shape: `packages/node-agent/src/checkpoint-restore.ts`. A cohesive split under `packages/node-agent/src/checkpoint-restore/**` is allowed if it keeps all semantics inside the frozen write set.

Suggested internal responsibilities (names are F1 choices):

1. **Restore request adapter** — accepts descriptor, expected tenant/env/workspace/runtime facts, target root, storage port and three limit inputs; computes the effective `min(runtime, policy, worker)` bound and fails closed if required authority is missing.
2. **Immutable fetch verifier** — fetches archive + manifest to private staging, computes observed byte counts/hashes and rejects before extraction on mismatch.
3. **Archive inventory validator** — parses the complete archive without extracted-tree writes; rejects absolute/parent/noncanonical/duplicate paths, unsupported kinds, symlink-ancestor descendants and quota overflow; cross-checks inventory against CHK001 manifest.
4. **Bounded extractor** — only after inventory gate; creates directories/regular files first, symlinks last, never follows a symlink ancestor, applies ordinary POSIX modes, writes only below the staged root.
5. **Tree verifier** — walks staged tree without following symlinks and proves exact manifest equivalence for path/type/mode/file bytes+hash/link target.
6. **Atomic installer** — verifies staging/target parent filesystem identity and commits with one rename into the replacement owner's root. Rename is the install commit point.
7. **Idempotent cleanup** — removes residual pre-commit staging; repeated cleanup converges safely.

The module should expose a narrow restore service/handler suitable for S3 registration. It must not expose lifecycle READY or historical checkpoint selection.

## 3. Archive implementation constraint

Because `@ecf/node-agent` has no archive dependency and package/lockfile edits are forbidden, the Builder must stay within existing platform facilities and the frozen bounded PAX/tar semantics. If the frozen archive format cannot be safely validated/extracted without adding a dependency, this is a Task Pack defect to route — not permission to edit manifests or weaken validation.

The key ordering requirement is stricter than streaming-extract-as-you-validate: the complete member inventory must pass before the first extracted-tree write. Holding archive bytes/file plus a parsed inventory in private staging is acceptable; writing archive/manifest transport files in staging is not “extraction.”

## 4. S3 registration binding

At Controller bind time:

1. Re-read live `version/v0.4.0` and identify the S3 holder/current node Environment registry.
2. If a typed S3 registry exists, add exactly the CHK003 restore handler registration in that file and include the exact path in allowed/material sets.
3. If no typed registry exists and CHK003 is the legitimate S3 holder, Controller must explicitly bind the minimal registration surface; Builder may not invent generic Environment protocol semantics.
4. `packages/node-agent/src/index.ts` may receive only focused export lines needed by the existing package pattern.
5. No `runner.ts`, `agent.ts` or `main.ts` edit unless a revised Controller pack explicitly proves it is the live S3 surface; this draft treats them read only.

## 5. Test/fixture placement

- `packages/node-agent/test/checkpoint-restore*.test.ts`
- `packages/node-agent/test/fixtures/chk003/**`

Fixtures must be public-safe and generated/reproducible. Malicious archives cover absolute/traversal/duplicate paths, symlink-ancestor writes and special members. Real Linux tests must use an outside-root sentinel and record target/staging filesystem identity. No fixture may contain credentials, signed URLs or private Hidden data.

Every frozen W1-R1 case key (`CHK003-P1`, `P2`, `N1`–`N8`, `F1`, `F2`) stays visible in test titles/evidence.

## 6. L3 and evidence

`docs/implementation/v0.4/l3/CHK003_checkpoint-restore.md` must map:

- exact CHK001 + RT003 completion identities;
- input/currentness/runtime/limit authority;
- restore state/order diagram with explicit “zero extraction before complete validation” gate;
- archive member safety and quota matrix;
- staged-tree equivalence rules;
- same-filesystem atomic rename/commit-point semantics;
- typed failure and sanitization map;
- target/staging/checkpoint negative-effect proofs;
- S3 registry ownership/currentness;
- one-to-one TEST_MATRIX/FAILURE_MATRIX mapping.

Real validation evidence belongs only under `verify/v0.4-chk003/**` after final code commit C. Evidence must bind exact SHA/tree, host/OS/filesystem, Node/pnpm, storage backend, commands/results and public-safe checksums.

## 7. Minimal Builder order after binding

1. Verify no BIND placeholder remains; exact base/tree, CHK001/RT003 identities, S3 holder/path, material paths and all three limit sources are current.
2. Write/update L3 ordering/safety/atomicity/failure matrices before production code.
3. Write frozen P/N/F tests and malicious archives first, including zero-extraction counters and outside sentinel.
4. Implement compatibility + effective limits + immutable fetch verification.
5. Implement full member inventory validation, then bounded extraction/tree re-verification/atomic install/idempotent cleanup.
6. Add only the bound S3 registration/export lines.
7. Run package/repo gates; separately dispatch exact-SHA real Linux validation; then fresh independent Strong-capable review.

## 8. Hard exclusions

No READY transition; no Resume orchestration; no allocation/provider effects; no historical/rollback/fork restore; no checkpoint deletion/repair; no Save/publication changes; no generic storage platform edits; no package/lockfile/toolchain changes; no generic Job runner rewrite; no RT003 implementation edit; no cross-filesystem copy fallback; no symlink-following validation; no extraction before complete archive-member validation; no OSS/power-loss claim without exact tuple evidence.
