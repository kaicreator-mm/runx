# L3 Implementation Evidence — CHK003 Checkpoint Restore

Status: **IMPLEMENTATION CANDIDATE — validator evidence pending**  
Task: `CHK003` / Issue `#121`  
Dispatch: `v0.4-CHK003-B1`  
Execution Pack: `v0.4-CHK003-23b62f2d-E1` (`PACK_CURRENT`)  
Integration binding: `version/v0.4.0@23b62f2db216286a2d49c68a1c6ab8e5da50d4ee`  
Branch start: `a1ebc0c67d9a790e46ec71c5274c89fa751f0cf9`

This document records implementation intent and code mapping only. It does **not** claim package/repository validation, WSL/ext4 evidence, Fresh Independent Review, merge, Version Closure, or Release PASS. Those are successor gates owned by the dispatched validator/reviewer/controller roles.

## 1. Frozen authority consumed

CHK003 consumes, without redefining:

- CHK001 checkpoint/workspace contracts from `packages/contracts/src/checkpoint.ts`, including `CheckpointDescriptor`, `CheckpointRestoreRequest`, `checkCheckpointRestoreCompatibility`, `validateWorkspaceManifest`, `WorkspaceManifestLimits`, `StagedRestoreValidation`, and `canInstallStagedRestore`;
- RT003 immutable runtime identity through the injected `resolveRuntimeRevision(revisionId)` read-only projection; the returned record is runtime-parsed with `RuntimeRevisionRecordSchema` and must be visible, `READY`, published, platform-verified, and identical to the checkpoint revision/platform/manifest digest;
- L2 archive decision: dependency-free uncompressed POSIX TAR/PAX inventory and extraction. No package/lockfile/toolchain change is introduced.

The current Controller binding explicitly selects a typed package entry point as S3 registration. `runner.ts` and `main.ts` remain untouched; RES002/WIR001 own orchestration/composition. Generic `JobAssignment` shape is never inspected by CHK003.

## 2. Public-to-package boundary

`packages/node-agent/src/checkpoint-restore.ts` exports:

- `createCheckpointRestorer(deps)` / `CheckpointRestorer`;
- strict `CheckpointRestoreReadPort`, `CheckpointRestoreDeps`, `CheckpointRestoreInput`, and limit-authority types;
- typed closed `CheckpointRestoreOutcome` and `createCheckpointRestoreOutcome`;
- proof-gated archive/staging functions used by direct-construction adversarial tests.

`packages/node-agent/src/index.ts` adds exactly one line: `export * from "./checkpoint-restore.ts";`.

Constructor/input boundaries runtime-reject unknown keys. Therefore checkpoint `put/delete`, lifecycle READY callbacks, historical/fallback selectors, mutable runtime/image overrides, symlink-follow flags, and copy-fallback flags cannot be smuggled through TypeScript structural typing.

## 3. Tests → contract → implementation

### Compatibility and immutable identity

1. Parse a strict CHK001 request + descriptor.
2. Call `checkCheckpointRestoreCompatibility(..., backing=undefined)` before storage reads; every identity/membership/runtime mismatch is rejected before backing fetch.
3. Resolve exact RT003 record and require tenant/shared visibility, exact revision id, `READY`, complete publication, platform verification, and exact platform + manifest digest.
4. Only then read the two immutable object refs carried by the descriptor.
5. Verify observed sizes and SHA-256 values, then call CHK001 compatibility again with the observed backing facts.

Failure mapping is closed and sanitized:

- absent current / missing backing → `CHECKPOINT_MISSING`;
- wrong tenant/environment/checkpoint/revision → `CHECKPOINT_WRONG_MEMBERSHIP`;
- workspace/runtime/platform/manifest identity mismatch or RT003 visibility/currentness mismatch → `CHECKPOINT_INCOMPATIBLE`;
- backing size/hash mismatch or malformed manifest/tree mismatch → `CHECKPOINT_CORRUPT`.

### Three restore-limit authorities

The runtime authority is a required typed field on `CheckpointRestoreInput`. Policy and worker authorities are required constructor inputs. All three runtime-parse with `WorkspaceManifestLimitsSchema`; missing, malformed, ambiguous, or unknown authority fields fail closed at the strict boundary.

The effective limit is the component-wise minimum for:

- `max_entries`;
- `max_file_bytes`;
- `max_total_file_bytes`.

Both manifest validation and TAR/PAX inventory enforce the effective limits before extraction. Overflow returns `QUOTA_EXCEEDED`.

### K1 — verify before extract

`validateCheckpointArchive` performs a complete zero-write inventory before it can mint `ValidatedArchiveInventory`:

- TAR header checksum and stream/end-marker integrity;
- PAX record framing and `path` / `linkpath` / `size` overrides;
- canonical relative POSIX member paths only;
- duplicate rejection;
- only directory / regular file / symlink kinds (hardlinks, FIFO/device/other kinds rejected);
- symlink target confinement and descendant-under-symlink rejection;
- effective entry/per-file/total quotas;
- exact member ↔ manifest kind/path/mode/size/hash/link-target equivalence.

The proof owns copied member bytes. `extractValidatedCheckpointArchive` checks a module-private `WeakMap` capability before any filesystem operation, so a caller cannot cast a raw object into an effect-bearing proof.

### K2 — exact staged tree before install

Extraction uses a fresh sibling staging directory. Directories and regular files are created before symlinks; file bytes are fsynced; ordinary POSIX modes are then applied; symlinks are created last.

`verifyStagedCheckpointRestore` walks with `lstat`/`readlink` and never follows symlinks. It re-hashes files and requires exact path/type/mode/size/hash/link-target equivalence to the validated manifest. Only a successful re-walk plus same-filesystem device equality mints `ValidatedStagedRestore`.

`installValidatedCheckpointRestore` checks that opaque proof and CHK001 `canInstallStagedRestore(...)` before the only commit effect: one same-filesystem `rename(stagingRoot, targetRoot)`. Existing targets are refused. There is no backup rename and no copy fallback.

### K3 — confinement / no symlink traversal

Target/staging roots must be absolute, canonical, non-root paths. `targetRoot` must be a direct child of the configured `stagingParent`; the real parent path must resolve byte-for-byte to the configured path and be a real directory, rejecting symlinked parent components. Archive paths and symlink targets are independently confined before staging mutation.

### K4 — checkpoint/target immutable on pre-commit failure

The storage capability is strictly read-only (`head` + `getBytes`). CHK003 has no Store write, descriptor mutation, READY transition, historical lookup, repair/delete, or checkpoint publication path.

All extraction/reverification/install work is isolated under staging. Every caught pre-commit failure attempts idempotent recursive cleanup. The target is absent until the one final rename; backing is never mutated.

### K5 — closed sanitized result boundary

`createCheckpointRestoreOutcome` accepts only the eight frozen discriminators and rejects success-shaped facts on failure or failure-shaped facts on success. Error text is bounded and strips URLs/URIs and credential-shaped material. Unsafe archive evidence exposes at most a sanitized relative member.

## 4. Frozen oracle mapping

| Oracle | Implementation / direct test mapping |
|---|---|
| CHK003-P1 | real-Linux gated test restores binary bytes, executable mode, directory, symlink target; main package test contains portable precursor |
| CHK003-P2 | same real-Linux gated test hashes an outside sentinel before/after |
| CHK003-N1 | missing immutable object → `CHECKPOINT_MISSING` |
| CHK003-N2 | observed backing byte/hash mismatch → `CHECKPOINT_CORRUPT` |
| CHK003-N3 | tenant/environment/checkpoint/revision mismatch rejected before fetch |
| CHK003-N4 | workspace/runtime/platform/manifest and RT003 projection mismatch rejected before staging |
| CHK003-N5 | absolute/traversing/noncanonical/duplicate TAR member rejected during zero-write inventory |
| CHK003-N6 | descendant below symlink archive member rejected after complete inventory, before extraction |
| CHK003-N7 | hardlink and all non directory/file/symlink TAR kinds rejected as `UNSAFE_MEMBER` |
| CHK003-N8 | manifest/archive quota checks use component-wise minimum of runtime/policy/worker limits |
| CHK003-F1 | pre-commit install conflict and any filesystem exception return `STAGING_INTERRUPTED`; staging cleanup runs before return |
| CHK003-F2 | `cleanupCheckpointStaging` is idempotent (`rm(..., force:true)`), covered by repeated-cleanup test |

The separately dispatched exact-SHA validator still owns the complete injection tuple for directory-create/file-write/mode/symlink/reverify/rename faults and the WSL Ubuntu ext4 host record required by the frozen matrix.

## 5. §3c direct-construction adversarial map

- `CHK003-DC-K1-RAW-INVENTORY`: forged `ValidatedArchiveInventory` fails private proof lookup before any write.
- `CHK003-DC-K2-UNVERIFIED-STAGING`: forged `ValidatedStagedRestore` fails private proof lookup before rename.
- `CHK003-DC-K3-ESCAPE-ROOT`: strict canonical root/member checks reject absolute/traversal/symlink-ancestor shapes before mutation.
- `CHK003-DC-K4-MUTATING-DEPS`: strict constructor rejects storage mutation or lifecycle effect keys.
- `CHK003-DC-K5-BAD-RESULT`: unknown discriminator throws; URI/credential evidence is redacted.
- `CHK003-DC-NO-HISTORICAL`: unknown historical/fallback input key is rejected before lookup/fetch.
- `CHK003-DC-NO-READY`: READY/state-writer constructor key is rejected.
- `CHK003-DC-NO-MUTABLE-RUNTIME`: runtime identity comes only from CHK001 request + RT003 record; override keys are rejected.
- `CHK003-DC-NO-SYMLINK-FOLLOW`: no follow option exists; unknown option keys are rejected; staged walk uses `lstat`/`readlink`.
- `CHK003-DC-NO-COPY-FALLBACK`: no copy primitive exists in installer; different-device proof refuses install; copy option is rejected.
- `CHK003-DC-NO-WIRE-INFERENCE`: no `runner.ts` / `main.ts` change exists; ordinary Job execution has no CHK003 registration point.

## 6. Real Linux test lifecycle

`packages/node-agent/test/checkpoint-restore-linux.test.ts` is gated by `RUNX_CHK003_REAL_LINUX=1` and Linux. Each test owns one `mkdtemp` root containing backing bytes, sibling staging/target area, and outside sentinel, with owner teardown removing the full root. It contains no Docker/registry dependency and makes no Docker/registry/OSS/power-loss claim.

The validator must additionally record the dispatched WSL Ubuntu ext4 tuple, filesystem device identity, Node/pnpm, exact code SHA/tree, storage backend and command outputs under validator-owned `verify/v0.4-chk003/` evidence.

## 7. Write-set / non-claims

Implementation write set is restricted to:

- `packages/node-agent/src/checkpoint-restore.ts`;
- `packages/node-agent/src/index.ts` (+1 export line only);
- `packages/node-agent/test/checkpoint-restore.test.ts`;
- `packages/node-agent/test/checkpoint-restore-linux.test.ts`;
- this L3 document.

No `runner.ts`, `main.ts`, package manifest, lockfile, contracts, RT003, Store/schema, DDL, transaction, generic Job flow, Save/publication, READY lifecycle, historical restore, repair/delete, allocation/provider, Docker/registry surface is changed.

No validation command or real-host gate is claimed by this Builder dispatch. Successor Validation must bind the final implementation SHA/tree before any PASS statement.
