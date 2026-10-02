# CHK003 execution contract — Checkpoint Restore

> **DRAFT / NOT EXECUTABLE.** Prepared by analysis dispatch `v0.4-CHK003-P1` from `version/v0.4.0@dbbf0dfad67c70d18b496fc8bd2ed806ea1d5c4a` (tree `17cb7de391323eb9ffbbfbdfab7e349509ac1d26`). RT003 and live S3 registration are not bound. Controller binding is required before any Builder work.

## Authority and purpose

CHK003 implements node-side restore of one pinned current checkpoint into a replacement owner's Workspace Root. It consumes CHK001 checkpoint/workspace contracts plus the exact merged RT003 runtime record. It validates before extraction, stages privately on the same filesystem as the final owner root, installs by one atomic rename only after full verification, and never grants Environment READY.

Frozen authority: W1-R1 §CHK003, PRD P4/§§4.4/4.6, L2 §7 paragraph 4 / §8 Resume protocol / §10 U4 / §14 tar-safety references, DAG CHK001 + RT003 -> CHK003.

## Inputs

The bound implementation receives or derives only from trusted callers/ports:

- pinned `CheckpointDescriptor` and current checkpoint identity;
- expected tenant and Environment identity;
- expected workspace contract version;
- exact merged RT003 runtime revision identity/platform and any authoritative runtime restore limit;
- policy restore limit and worker restore limit; effective limit is **`min(runtime_limit, policy_limit, worker_limit)`**;
- target owner Workspace Root path;
- storage read port capable of fetching the descriptor's immutable archive and manifest references;
- fresh private staging parent chosen on the **same filesystem** as target root.

Missing required identity/limit authority fails closed. CHK003 does not infer currentness from object presence and does not fall back to an older checkpoint.

## Required ordered pipeline

1. **Compatibility first.** Before archive extraction, reject wrong checkpoint/current reference, tenant, Environment, workspace version, runtime revision, runtime platform or runtime manifest identity. Use CHK001 contract facts/predicates; do not duplicate public schemas.
2. **Fresh private staging.** Create an operation-unique private staging directory under a location proven to share the target filesystem. Target root is not modified.
3. **Fetch immutable objects.** Read the pinned archive and canonical manifest into staging through the injected storage port. Missing backing is `CHECKPOINT_MISSING`; storage tuple unavailability is not a PASS claim.
4. **Verify bytes before extraction.** Validate declared archive/manifest byte counts and SHA-256 values against the descriptor before any extraction call or extracted member write.
5. **Validate the complete member set before extraction.** Parse/inventory the whole archive and manifest with zero extracted-tree writes. Reject absolute paths, `..`, non-canonical/duplicate paths, unsupported member kinds, link-ancestor writes, manifest/archive disagreement and quota overflow. Only directories, regular files and symlinks are permitted. Quotas use the effective minimum limit and CHK001 workspace limits as applicable.
6. **Extract only after the full validation gate passes.** Materialize directories and regular files first, then symlinks; never follow symlinks while creating descendants. Apply ordinary POSIX modes from the manifest. No filesystem write may escape staging.
7. **Re-verify staged tree.** Walk without following symlinks and prove exact manifest equivalence for paths, types, regular-file sizes/hashes/modes and opaque symlink targets. Any mismatch is corruption; do not install.
8. **Atomic same-filesystem install.** After compatibility + byte verification + member validation + extracted-tree verification all pass, atomically rename the verified staged root into the target owner root. A rename/install failure leaves the pre-existing target state unchanged.
9. **Cleanup.** Remove residual staging idempotently. The rename is the install commit point: once it succeeds, the operation returns `INSTALLED` and cleanup of an empty staging parent cannot retroactively turn the committed install into a failure.

## Typed outcomes

Exactly the frozen classes are surfaced, sanitized and distinct:

- `INSTALLED { verified facts }`
- `CHECKPOINT_MISSING`
- `CHECKPOINT_CORRUPT`
- `CHECKPOINT_WRONG_MEMBERSHIP`
- `CHECKPOINT_INCOMPATIBLE`
- `UNSAFE_MEMBER`
- `QUOTA_EXCEEDED`
- `STAGING_INTERRUPTED`

`No current reference` remains a caller/RES002 distinction and is not converted into a CHK003 restore attempt. Public outcomes must not expose credentials, signed URLs, storage internals or foreign tenant evidence.

## Semantic kernels

- **CHK003-K1 — verify/validate before extract:** extraction side-effect count is zero until compatibility, archive+manifest size/hash verification and complete member validation all pass.
- **CHK003-K2 — install equivalence:** an install implies the staged tree was re-verified equivalent to the manifest for paths/types/modes/file bytes/link targets.
- **CHK003-K3 — confinement:** no write escapes staging/target root and no write traverses a symlink ancestor.
- **CHK003-K4 — failure atomicity:** any pre-commit failure leaves target root byte/metadata state unchanged, staging removed/idempotently removable and checkpoint backing untouched.
- **CHK003-K5 — failure fidelity:** missing, corrupt, wrong membership, incompatible, unsafe, quota and interrupted failures remain distinct and sanitized.

## Invariants and negative-effect counters

For every non-`INSTALLED` terminal path the tests/evidence must prove:

- target root snapshot/digest before == after;
- outside-root sentinel before == after;
- checkpoint delete/mutate calls == 0;
- staging path absent after cleanup (or a second cleanup converges to absent);
- pre-validation failures have extraction/member-write/install call counts == 0;
- no READY/state-machine transition and no allocation/provider effect is invoked.

## Implementation boundary

Owned production code is a focused node-agent restore validator/stager/installer module plus the bound S3 registration line(s). Storage backends are consumed read-only through an injected port. CHK003 does not edit generic storage adapters, package manifests/lockfiles, the generic Job runner, lifecycle READY logic, allocation, Resume orchestration, checkpoint publication/deletion, rollback/fork or historical restore.

At the draft base, `packages/node-agent/src/index.ts` is the only observed package export surface and no Environment/S3 registry exists. The Controller must bind the live S3 registry after prerequisite/currentness changes rather than allowing the Builder to invent one.

## Stop / route conditions

Return to Controller without widening scope if any of these occurs: RT003 merged surface cannot supply the required pinned runtime facts; live S3 holder/path conflicts; a required quota source is absent; implementation requires a new archive dependency/package edit; atomic same-filesystem install cannot be expressed on the supported Linux tuple; or frozen archive semantics are ambiguous beyond F1.

## Completion discipline

Builder implementation, Local Validator evidence, Fresh Independent Review and merge are separate dispatches. This analysis draft authorizes none of them. PR/task PASS is not RES002/API002/WIR001/VAL001/Release PASS.
