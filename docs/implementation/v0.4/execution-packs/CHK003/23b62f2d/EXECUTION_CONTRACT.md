# CHK003 execution contract — Checkpoint Restore

> **BOUND — authoritative state.** Bound by claude-code:runx-v04-controller to `version/v0.4.0@23b62f2db216286a2d49c68a1c6ab8e5da50d4ee`; `PACK_CURRENT` for its builder dispatch. Any wording below describing this pack as a DRAFT, unbound, advisory, non-executable or `PACK_INVALID` describes the pre-binding preparation state and is superseded. Placeholder checks refer only to literal `<BIND_AT_…>` tokens; none remain.

## Authority and purpose

CHK003 implements node-side restore of one pinned current checkpoint into a replacement owner's Workspace Root. It consumes the merged CHK001 restore contract and the exact RT003 revision record bound by the Controller. It validates before extraction, uses private same-filesystem staging, installs only after complete verification, and never grants Environment READY.

Frozen authority: W1-R1 §CHK003; PRD P4 and §§4.4/4.6; L2 §7 paragraph 4, §8 Resume protocol, §10 U4 and §14 tar-safety references; DAG `CHK001 + RT003 -> CHK003`. This R2 refresh adds no product semantics and does not authorize implementation.

## Refresh R2

Preparation base is `version/v0.4.0@2ac9aa9ad593df35fea8a735ccd5fc8acf1547c9` (tree `c80f9ada8de9ec594cc156a0c78f3bef5822b38a`). Relative to P1 (`prep/v0.4-CHK003`, origin `dbbf0dfad67c70d18b496fc8bd2ed806ea1d5c4a`), these assumptions changed:

| P1 assumption | R2 live fact / evidence | Consequence |
|---|---|---|
| `runner.ts` was treated as a legacy Job runner with no revision-backed lane. | `packages/node-agent/src/runner.ts:49-82` now exposes `revisionLane` and `ociGated`; `:484-539` owns the NET001 revision-backed execution lane, workdir confinement, scratch creation and gated OCI prepare. | CHK003 must not overwrite or bypass the lane. Any S3 registration is a line-local, additive, local-builder edit only. |
| The S3 holder/path was unknown and represented by an anonymous `23b62f2db216286a2d49c68a1c6ab8e5da50d4ee` write-set entry. | `packages/node-agent/src/main.ts:206-233` calls `new JobRunner(...)` and explicitly labels that composition block `NET001 S3`; NET001's dispatch records runner/main registration as its S3 holder. | P1 placeholder is replaced by concrete candidate slots `runner.ts` + `main.ts`, both binding-gated and `local` transport. |
| `index.ts` only needed a generic future export insertion. | `packages/node-agent/src/index.ts:117-133` now exports the NET001 gated-OCI surface. | CHK003 export is an additive local line insertion after the current `oci-gated-runtime.ts` export block; no whole-file Web rewrite. |
| RT003 lookup/projection names were unknown. | Read-only RT003 PR #148 production head `f9379de39bcba8b5a4102a0413a4e4e158ef2b34` exposes `RuntimeRevisionService.getRevision`, `projectForEnvironment`, `projectDescription` backed by `Store.getRevision`. Current PR head `737d31d...` is two commits ahead only in tests/fixtures/evidence. | These identifiers are draft bindings and each must be rechecked against the exact RT003 merge before Builder dispatch. No control-plane file is writable by CHK003. |
| A CHK003 typed S3 caller/registry would be discoverable later. | At this preparation base `main.ts:214-218` states no `revisionLane` resolver is wired and forbids inferring capability/routing from wire shape. No CHK003 restore dispatch exists in the generic `JobAssignment` path. | Controller must bind an explicit typed CHK003 caller/registry after RT003 merge/currentness refresh. If absent, the pack is `EXECUTION_PACK_INVALID`; do not infer restore intent from `JobAssignment`, `source_ref`, runtime shape or OCI lane state. |

Unchanged P1 facts remain current: CHK001 owns the strict restore/public workspace contracts; node-agent has no archive dependency; package/lockfile edits are forbidden; CHK003 consumes storage read-only.

## Inputs and exported-boundary rules

A bound restore attempt receives only pinned facts admitted by a strict exported boundary:

- `CheckpointRestoreRequestSchema` / `CheckpointRestoreRequest` and `CheckpointDescriptor` from CHK001;
- exact RT003 `RuntimeRevisionRecord` facts projected for the same tenant/Environment and rechecked against descriptor revision/platform/manifest digest;
- runtime, policy and worker `WorkspaceManifestLimits`; effective limit is the componentwise minimum of all three; missing/ambiguous authority fails closed;
- target replacement-owner Workspace Root and a fresh private staging parent proven to share its filesystem;
- an injected **read-only** storage port sufficient for immutable archive/manifest `getBytes`/`head`; no put/delete mutation capability is admitted;
- a generated operation identity used only for private staging ownership/evidence.

The CHK003 implementation must expose a constructor/factory boundary that rejects unknown/forbidden fields and cannot accept READY callbacks, historical-fallback selectors, checkpoint mutation methods, generic shell hooks or arbitrary extraction paths. Extractor and installer functions consume opaque validation proofs, not raw archive/member/staging objects. A helper callable directly with raw unsafe input does not satisfy this contract.

RT003 Store/schema is read-only material for CHK003. There is **no CHK003 Store DDL or Store transaction write**. Any proposed edit to `packages/control-plane/src/store/{schema,sqlite}.ts` is out of scope.

## Required ordered pipeline

1. **Compatibility.** Parse the strict CHK001 request/descriptor boundary; reject absent current reference at the caller boundary, wrong checkpoint/current identity, tenant, Environment, workspace version, runtime revision, platform or manifest identity before extraction.
2. **RT003 current immutable identity.** Resolve the exact revision through the Controller-bound RT003 lookup/projection and compare immutable revision/platform/manifest facts. No mutable tag or guessed runtime shape.
3. **Effective limits.** Parse all three limit sources and compute the componentwise minimum before archive inventory validation. Missing, zero/invalid or ambiguous authority fails closed.
4. **Fresh private staging.** Create an operation-unique private staging directory on the same filesystem as the target. Target remains untouched. Lexical containment is checked before mutation; filesystem ancestry is checked without following links.
5. **Fetch immutable backing.** Fetch archive and manifest through the read-only storage port. Missing backing maps to `CHECKPOINT_MISSING`.
6. **Verify bytes before extraction.** Compare observed archive/manifest byte counts and SHA-256 with the pinned descriptor before any extracted-tree write.
7. **Validate the complete member set before extraction.** Inventory the entire archive and cross-check against the validated CHK001 manifest. Reject absolute/parent/noncanonical/duplicate paths, unsupported member kinds, descendant writes beneath a symlink, and effective-limit overflow. Allowed kinds are directory, regular file and symlink only.
8. **Extract only from a validated-inventory proof.** Materialize directories and regular files first, symlinks last; never follow a symlink; apply ordinary POSIX modes; all writes stay under staging.
9. **Re-verify staged tree.** Walk without following symlinks and produce a staged-validation proof of exact manifest equivalence: paths, kinds, modes, file sizes/hashes and opaque link targets.
10. **Atomic same-filesystem install.** Installer accepts only compatibility + staged-validation proof (`canInstallStagedRestore(...)` semantics) and commits by one same-filesystem atomic rename. No cross-filesystem copy fallback.
11. **Cleanup.** Remove residual staging idempotently. Successful rename is the install commit point.

## Semantic kernels and enforcement surface

- **CHK003-K1:** extraction is unreachable until compatibility, size/hash verification and complete member validation pass. Enforce by an opaque validated-inventory value consumed by the extractor; direct construction with raw/invalid inventory must reject.
- **CHK003-K2:** `INSTALLED` implies exact staged-tree equivalence to the manifest. Enforce by installer accepting only a staged-validation proof compatible with CHK001 `StagedRestoreValidation`; direct construction of mismatched/unverified staging must reject.
- **CHK003-K3:** no filesystem write escapes staging/target and no write traverses a symlink. Enforce at path/root constructors plus no-follow filesystem operations; direct construction of absolute/traversal/symlink-ancestor roots/members must reject before mutation.
- **CHK003-K4:** any pre-commit failure leaves target unchanged, staging cleaned/idempotently removable and checkpoint untouched. Enforce structurally through a read-only storage dependency and a single atomic install commit point; constructor input with put/delete/READY/fallback effect hooks must reject.
- **CHK003-K5:** missing, corrupt, wrong-membership, incompatible, unsafe, quota and interrupted failures are distinct and sanitized. Enforce through the exported result discriminator/result constructor; direct construction of unknown or evidence-leaking outcome data must reject/sanitize.

The frozen outcome classes remain distinct: `INSTALLED`, `CHECKPOINT_MISSING`, `CHECKPOINT_CORRUPT`, `CHECKPOINT_WRONG_MEMBERSHIP`, `CHECKPOINT_INCOMPATIBLE`, `UNSAFE_MEMBER`, `QUOTA_EXCEEDED`, `STAGING_INTERRUPTED`. `No current reference` remains caller/RES002-owned and is not silently converted to historical fallback.

## Must-not boundaries

The exported schema/type/constructor must make these unrepresentable or reject them directly: historical checkpoint selector; `fallback_to_previous`; mutable tag/runtime override; checkpoint delete/put mutation; Environment READY callback/state transition; generic shell/extractor hook; cross-filesystem copy fallback; symlink-follow option; caller-selected staging root outside the bound private parent; caller-selected effective limit that bypasses any of runtime/policy/worker authority.

No generic Job wire-shape inference is allowed. On the preparation base, NET001's revision-backed lane is a Job lane, not a CHK003 restore protocol. A future bound S3 hook must carry an explicit typed restore command/registry entry; otherwise Builder stops with `EXECUTION_PACK_INVALID`.

## Negative-effect evidence

For every non-`INSTALLED` path, tests/evidence prove target snapshot before==after, outside-root sentinel before==after, checkpoint mutation/delete calls==0, READY calls==0, historical fallback calls==0 and staging cleanup converges. Failures before the inventory gate additionally prove extraction/member-write/install calls==0.

## Real-environment contract

Mandatory real tuple gate: `RUNX_CHK003_REAL_LINUX=1`, `process.platform === "linux"`, WSL Ubuntu with staging/target on ext4. The suite records `stat.dev` (or equivalent) proving staging and target share a filesystem. Windows skip/substitution is forbidden for P1/P2/N5/N6/N7/F1/F2.

Generated special-member fixtures that require privilege use an explicitly dispatched `wsl -u root` invocation with `RUNX_CHK003_WSL_ROOT=1`; they are created inside a describe-owned temporary fixture root and removed by that same describe. Every describe/test group owns its `mkdtemp`/archive/staging/target/outside-sentinel lifecycle and cannot reuse mutable fixtures from another describe.

CHK003 itself requires neither Docker nor registry: it consumes an already pinned RT003 revision identity and does not execute/pull the image. Therefore Docker/registry PASS is not claimed by this task. If any auxiliary nested daemon is introduced by a validator, host networking is forbidden; it must use an isolated bridge/loopback-published port and be created/teardown-owned by the same describe/harness.

## Implementation boundary

Owned product code is a focused node-agent restore validator/stager/installer plus only Controller-bound S3 registration/export lines. Storage and RT003 are consumed read-only. CHK003 does not edit generic storage adapters, Store/schema, package manifests/lockfiles, generic Job semantics, allocation, lifecycle READY, Resume orchestration, Save/publication, rollback/fork, historical restore or checkpoint deletion.

If the merged RT003 surface cannot provide the pinned facts, a typed S3 caller/registry is absent, S3 slot conflicts, a required limit source is unavailable, safe archive validation needs a new dependency, or same-filesystem atomic install cannot be proven on the supported tuple, stop and route to the Controller instead of widening scope.
