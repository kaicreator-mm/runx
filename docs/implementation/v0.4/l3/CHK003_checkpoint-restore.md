# L3 Implementation Evidence — CHK003 Checkpoint Restore

Status: **IMPLEMENTATION CANDIDATE — B3 repair; validator evidence pending**  
Task: `CHK003` / Issue `#121`  
Dispatch: `v0.4-CHK003-B3` (R1 repair; supersedes unclaimed B2)  
Execution Pack: `v0.4-CHK003-23b62f2d-E1` (`PACK_CURRENT`)  
Integration binding: `version/v0.4.0@23b62f2db216286a2d49c68a1c6ab8e5da50d4ee`  
Repair branch start: `b8dfc3dc8479ada2cbd0d27d07547d18e751d3dd`

This document records implementation intent and code mapping only. It does **not** claim package/repository validation, WSL/ext4 evidence for the B3 repair, Fresh Independent Review, merge, Version Closure, or Release PASS. Those are successor gates owned by the dispatched validator/reviewer/controller roles.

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

Since the CHK003 SEC1 repair (#200, dispatch `v0.4-CHK003-SEC1`), the package-level public API in `packages/node-agent/src/index.ts` is an explicit allow-list of exactly the authorized surfaces above (restorer boundary, result boundary, pure types). The install-authority surfaces — `verifyStagedCheckpointRestore`, `installValidatedCheckpointRestore`, `extractValidatedCheckpointArchive`, `validateCheckpointArchive`, `cleanupCheckpointStaging`, and the proof types — remain module-level exports for the in-package direct-construction adversarial tests only and are deliberately absent from the public package API, so no external caller can route around the `createCheckpointRestorer` chain.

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

### K2 — content-bound staged proof and commit-point re-verification (B3 repair)

Extraction uses a fresh sibling staging directory and explicitly fixes its root mode to `0700`. Directories and regular files are created before symlinks; file bytes are fsynced; ordinary POSIX modes are then applied; symlinks are created last.

`verifyStagedCheckpointRestore` walks with `lstat`/`readlink` and never follows symlinks. It re-hashes files and requires exact path/type/mode/size/hash/link-target equivalence to the validated manifest. It now binds the opaque `ValidatedStagedRestore` proof to all of the following module-private facts:

- the verified manifest SHA-256 identity (the descriptor manifest digest on the real restore path);
- a copied validated-manifest entry set;
- the staging-root `dev`, `ino`, owner uid, and mode;
- a complete staged-tree snapshot whose every member records path, type, mode, size, `dev`, `ino`, and, as applicable, content SHA-256 or symlink target;
- the target root and same-filesystem authorization facts.

On POSIX, proof minting requires the staging root to be a real directory, mode `0700`, and owned by the process uid. Only then can the proof be issued.

CHK003 SEC1 (#200): proof minting additionally applies the CHK003 install-layout rules to the observed staged tree **before** any proof exists — `assertStagedInstallLayout` calls the archive validator's own `validateSymlinkTarget` helper (one canonical helper, no drift) and the identical descendant-under-symlink-ancestor rule. A staged symlink with an absolute or root-escaping target text therefore can never obtain a `ValidatedStagedRestore`, even with a matching CHK001-validated manifest (CHK001 deliberately keeps link text opaque per Q7); the rejection is the same typed `UNSAFE_MEMBER` the default archive path emits, and it happens before any filesystem effect.

`installValidatedCheckpointRestore` no longer treats the proof as a timeless authorization. Immediately before the atomic commit it:

1. verifies the proof's private capability and manifest-digest binding;
2. re-checks the bound target is absent;
3. re-checks the staging-root real path, private mode/owner, root `dev`/`ino`, and same-filesystem relationship;
4. re-walks the entire staging tree without following symlinks;
5. requires exact equality to both the bound snapshot and copied validated manifest, including every member's `dev`/`ino`;
6. checks target absence again, then performs the single `rename(stagingRoot, targetRoot)` commit.

Any stale-proof observation before the rename fails closed with typed `STAGING_INTERRUPTED`; the caller's existing cleanup path remains idempotent. There is still no backup rename and no copy fallback.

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
| CHK003-F2 | `cleanupCheckpointStaging` is idempotent (`rm(..., force:true)`), covered by repeated-cleanup test and every B3 stale-proof scenario |

The successor exact-SHA validator owns the complete gate run and refreshed WSL Ubuntu ext4 host record for the B3 candidate.

## 5. §3c direct-construction adversarial map

- `CHK003-DC-K1-RAW-INVENTORY`: forged `ValidatedArchiveInventory` fails private proof lookup before any write.
- `CHK003-DC-K2-UNVERIFIED-STAGING`: forged `ValidatedStagedRestore` fails private proof lookup before rename.
- `CHK003-DC-K2-STALE-PROOF-SIZE-HASH`: valid proof, then different-size/content overwrite → refusal before rename.
- `CHK003-DC-K2-STALE-PROOF-SAME-SIZE-BYTES`: valid proof, then same-size different bytes → refusal before rename.
- `CHK003-DC-K2-STALE-PROOF-EXTRA-MEMBER`: valid proof, then added member → refusal before rename.
- `CHK003-DC-K2-STALE-PROOF-MODE`: valid proof, then mode change → refusal before rename.
- `CHK003-DC-K2-STALE-PROOF-SYMLINK-TARGET`: valid proof, then symlink retarget → refusal before rename.
- `CHK003-DC-K2-STALE-PROOF-KIND`: valid proof, then file replaced with a directory → refusal before rename.
- `CHK003-DC-K2-STALE-PROOF-MEMBER-INODE`: valid proof, then same bytes/mode installed at the same member path on a different inode → refusal before rename.
- `CHK003-DC-K2-STALE-PROOF-ROOT-INODE`: valid proof, then staging root swapped at the same path → refusal before rename.
- `CHK003-DC-K3-ESCAPE-ROOT`: strict canonical root/member checks reject absolute/traversal/symlink-ancestor shapes before mutation.
- `CHK003-DC-K4-MUTATING-DEPS`: strict constructor rejects storage mutation or lifecycle effect keys.
- `CHK003-DC-K5-BAD-RESULT`: unknown discriminator throws; URI/credential evidence is redacted.
- `CHK003-DC-NO-HISTORICAL`: unknown historical/fallback input key is rejected before lookup/fetch.
- `CHK003-DC-NO-READY`: READY/state-writer constructor key is rejected.
- `CHK003-DC-NO-MUTABLE-RUNTIME`: runtime identity comes only from CHK001 request + RT003 record; override keys are rejected.
- `CHK003-DC-NO-SYMLINK-FOLLOW`: no follow option exists; unknown option keys are rejected; staged walk uses `lstat`/`readlink`.
- `CHK003-DC-NO-COPY-FALLBACK`: no copy primitive exists in installer; different-device proof refuses install; copy option is rejected.
- `CHK003-DC-NO-WIRE-INFERENCE`: no `runner.ts` / `main.ts` change exists; ordinary Job execution has no CHK003 registration point.

Every new stale-proof case obtains a valid proof first, mutates only afterwards, requires refusal before target creation, and proves the staging path remains cleanable with repeated cleanup. The cases live under the existing real-Linux/WSL gate rather than introducing unconditional platform skips.

## 6. Real Linux test lifecycle

`packages/node-agent/test/checkpoint-restore-linux.test.ts` is gated by `RUNX_CHK003_REAL_LINUX=1` and Linux. The original P1/P2 test owns one `mkdtemp` root containing backing bytes, sibling staging/target area, and outside sentinel, with owner teardown removing the full root. B3 adds the stale-proof adversarial scenarios to the same environment-gated file; each scenario owns a fresh `mkdtemp` root and cleanup lifecycle. It contains no Docker/registry dependency and makes no Docker/registry/OSS/power-loss claim.

The validator must record the refreshed WSL Ubuntu ext4 tuple, filesystem device identity, Node/pnpm, exact B3 code SHA/tree, storage backend and command outputs under validator-owned `verify/v0.4-chk003/` evidence.

## 7. Write-set / non-claims

B3 repair write set is restricted to:

- `packages/node-agent/src/checkpoint-restore.ts`;
- `packages/node-agent/test/checkpoint-restore-linux.test.ts`;
- this L3 document.

B3 does **not** touch `packages/node-agent/src/index.ts`, `packages/node-agent/test/checkpoint-restore.test.ts`, `runner.ts`, `main.ts`, package manifests, lockfiles, contracts, RT003, Store/schema, DDL, transaction, generic Job flow, Save/publication, READY lifecycle, historical restore, repair/delete, allocation/provider, Docker/registry surface, or any pre-existing validation evidence.

The B3 repair materially narrows the stale-proof window by binding the proof to content/inodes and re-walking immediately before rename. It does **not** claim to eliminate a malicious same-uid race in the final interval between completion of that re-walk/last target-absence check and the kernel `rename` call. Eliminating that residual same-user TOCTOU window would require a stronger kernel-level ownership/locking or fd-relative commit primitive than this bounded CHK003 contract currently exposes. No stronger race-free or hostile-same-user claim is made.

No validation command or real-host gate is claimed by this Web Builder dispatch. Successor Validation must bind the final B3 implementation SHA/tree before any PASS statement.
