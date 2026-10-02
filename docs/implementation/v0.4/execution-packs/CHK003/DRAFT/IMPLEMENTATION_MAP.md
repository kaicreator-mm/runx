# CHK003 implementation map — Checkpoint Restore

Preparation origin: `version/v0.4.0@dbbf0dfad67c70d18b496fc8bd2ed806ea1d5c4a`, tree `17cb7de391323eb9ffbbfbdfab7e349509ac1d26`. Builder branch after Controller binding: `task/v0.4-CHK003-checkpoint-restore`.

## 1. Actual seams on the preparation base

### `packages/contracts/src/checkpoint.ts` — CHK001 contract, read only

At the preparation base this module is present and exported by `@ecf/contracts`. The accepted CHK001 completion identity for this pack is `CHK001@855850e13cabdb495f1c6a4413bc6c6698ceb2d0`. Relevant surfaces actually present include:

- `CheckpointDescriptor` with tenant/env/checkpoint revision, workspace version, pinned runtime revision/platform/manifest digest and immutable archive/manifest refs + hashes/sizes;
- `CheckpointRestoreRequest`, `RestoreBackingObservation`, `CheckpointRestoreCompatibility`, `checkCheckpointRestoreCompatibility(...)`;
- `StagedRestoreValidation`, `canInstallStagedRestore(...)`, `StagedRestorePort`;
- Workspace manifest/version/path/entry/limit contracts and safe canonical validation.

CHK003 consumes these surfaces; it does not redefine public checkpoint/workspace schemas. Source: `packages/contracts/src/checkpoint.ts@dbbf0dfad67c70d18b496fc8bd2ed806ea1d5c4a`.

### `packages/node-agent/src/index.ts` — package export surface

The base explicitly re-exports config/client/runtime/logs/accounting/JobRunner/reaper/AgentLoop/main/gate/host-provision. There is no checkpoint restore export and no Environment/S3 registry on this base. Source: `packages/node-agent/src/index.ts@dbbf0dfad67c70d18b496fc8bd2ed806ea1d5c4a`.

### `packages/node-agent/src/runner.ts` — legacy Job runner, read only

The base runner owns existing Job queue/admission/network-gate/artifact behavior. CHK003 must not embed restore behavior here or change Job terminal semantics. Source: `packages/node-agent/src/runner.ts@dbbf0dfad67c70d18b496fc8bd2ed806ea1d5c4a`.

### `packages/node-agent/src/main.ts` — storage composition precedent, read only

The entrypoint provides a dependency-free local fs implementation of contracts `StorageBackend`; its own comment states production OSS is composed through `@ecf/cli`. CHK003 therefore uses an injected contracts storage port rather than adding `@ecf/storage` to node-agent. Source: `packages/node-agent/src/main.ts@dbbf0dfad67c70d18b496fc8bd2ed806ea1d5c4a`.

### `packages/node-agent/package.json`

Dependencies are `@ecf/contracts`, `@ecf/network` and `zod`; no archive/tar library exists. Scripts are `tsc --noEmit -p tsconfig.json` and `vitest run --project @ecf/node-agent`. Package/lockfile edits are outside scope. Source: `packages/node-agent/package.json@dbbf0dfad67c70d18b496fc8bd2ed806ea1d5c4a`.

### `packages/storage/**` — read-only transport material

`packages/storage/src/index.ts` exports Fs/Mem/Oss backends around the shared storage contract. CHK003 consumes storage fetch behavior through an injected port; it does not edit generic storage transport/credentials/keys. Source: `packages/storage/src/index.ts@dbbf0dfad67c70d18b496fc8bd2ed806ea1d5c4a`.

### RT003 — bind exact merged surface

`prep/v0.4-RT003` is analysis reference only. Controller binding must replace RT003 placeholders with the exact merged completion identity and the exact revision-record lookup/projection used by CHK003. No RT003 preparation branch is completion authority.

### S3 registry — bind live holder/path

No Environment/S3 node registry exists in the preparation-base node-agent tree. W1-R1 assigns CHK003 S3 registration but not authority to invent a generic Environment protocol. Controller must re-read live S3 serialization at binding and record the exact holder/path.

## 2. Owned implementation shape

Preferred module: `packages/node-agent/src/checkpoint-restore.ts`; a cohesive split under `packages/node-agent/src/checkpoint-restore/` is allowed if it stays inside the bound write set.

Internal responsibilities:

1. restore request adapter: CHK001 descriptor + expected membership/workspace/runtime facts + target + storage port + runtime/policy/worker limits;
2. immutable fetch verifier: fetch archive/manifest into private staging and verify observed bytes/hashes;
3. complete archive inventory validator: parse all members without extracted-tree writes; reject unsafe paths/types/link ancestry/duplicates/quota and cross-check manifest;
4. bounded extractor: directories/files first, symlinks last, ordinary POSIX modes, never follow symlink ancestors;
5. staged-tree verifier: exact manifest equivalence without following symlinks;
6. atomic installer: prove staging/target same filesystem and commit with one rename;
7. idempotent cleanup for pre-commit residual staging.

The effective restore bound is `min(runtime_limit, policy_limit, worker_limit)`. Any missing/ambiguous required source fails closed.

## 3. Archive implementation constraint

The package has no archive dependency and the frozen write set excludes manifest/lockfile changes. Implementation must stay within existing platform facilities and frozen bounded archive semantics. If safe validation/extraction cannot be expressed without a new dependency, route `TASK_PACK_DEFECT`; do not widen scope.

Complete archive inventory validation must finish before the first extracted-tree write. Storing fetched archive/manifest bytes inside private staging is transport staging, not extraction.

## 4. S3 binding

At Controller binding:

1. re-read live `version/v0.4.0` and identify current S3 holder/registry;
2. record the exact registry path in the manifest write/material sets;
3. authorize only the focused CHK003 restore registration/export line(s);
4. treat `runner.ts`, `agent.ts` and `main.ts` as read only unless the Controller proves one is the actual current S3 surface in a revised/bound pack.

## 5. Tests and fixtures

Tests: `packages/node-agent/test/checkpoint-restore*.test.ts`. Fixtures: `packages/node-agent/test/fixtures/chk003/` and generated malicious archives only. Every frozen key `CHK003-P1`, `P2`, `N1`–`N8`, `F1`, `F2` remains visible in test titles/evidence.

All symlink/mode/FIFO/special-member semantics execute on **WSL Ubuntu ext4**; Windows skips are forbidden. Real Linux tests use an outside-root sentinel and record staging/target filesystem identity.

## 6. L3 and evidence

`docs/implementation/v0.4/l3/CHK003_checkpoint-restore.md` maps exact CHK001/RT003 completion identities; restore ordering; three-source limit authority; member safety; staged-tree equivalence; same-filesystem atomic rename; typed failure/sanitization; S3 ownership; negative-effect counters; and every test/failure oracle.

Final exact-SHA evidence belongs only under `verify/v0.4-chk003/` and records host/distro/kernel/filesystem, Node/pnpm, code SHA/tree, storage backend, commands/results and public-safe checksums.

## 7. Minimal Builder order after binding

1. Verify exact base/tree, CHK001/RT003 identities, S3 holder/path, material paths and all three limit sources.
2. Write/update L3 first.
3. Write kernel-named P/N/F tests and generated malicious archives.
4. Implement compatibility/effective limits/fetch verification.
5. Implement full member validation, then extraction/tree re-verification/atomic install/idempotent cleanup.
6. Add only bound S3 registration/export lines.
7. Run package/repo gates; separately run exact-SHA WSL Ubuntu ext4 validation; request fresh Strong-capable review.

## 8. Hard exclusions

No READY transition; no Resume orchestration; no allocation/provider effects; no historical/rollback/fork restore; no checkpoint deletion/repair; no Save/publication edits; no generic storage edits; no package/lockfile/toolchain edits; no generic Job runner rewrite; no RT003 implementation edits; no cross-filesystem copy fallback; no symlink-following; no extraction before complete member validation; no OSS/power-loss claim without exact tuple evidence.
