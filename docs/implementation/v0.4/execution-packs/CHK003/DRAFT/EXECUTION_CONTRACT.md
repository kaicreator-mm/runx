# CHK003 execution contract — Checkpoint Restore

## Authority and purpose

CHK003 implements node-side restore of one pinned current checkpoint into a replacement owner's Workspace Root. It consumes the merged CHK001 restore contract and the exact RT003 revision record bound by the Controller. It validates before extraction, uses private same-filesystem staging, installs only after complete verification, and never grants Environment READY.

Frozen authority: W1-R1 §CHK003; PRD P4 and §§4.4/4.6; L2 §7 paragraph 4, §8 Resume protocol, §10 U4 and §14 tar-safety references; DAG `CHK001 + RT003 -> CHK003`.

## Inputs

A bound restore attempt receives trusted/pinned facts only:

- `CheckpointDescriptor` plus the current checkpoint identity;
- expected tenant and Environment identity;
- expected workspace contract version;
- RT003 revision identity, platform and immutable manifest identity;
- runtime, policy and worker restore limits, with effective limit **`min(runtime_limit, policy_limit, worker_limit)`**;
- target replacement-owner Workspace Root;
- injected storage read port for immutable archive/manifest refs;
- a fresh private staging location proven to share the target filesystem.

Missing/ambiguous identity or limit authority fails closed. CHK003 never infers currentness from object presence and never selects an older checkpoint.

## Required ordered pipeline

1. **Compatibility.** Reject wrong checkpoint/current reference, tenant, Environment, workspace version, runtime revision, platform or manifest identity before extraction.
2. **Fresh private staging.** Create an operation-unique private staging directory on the same filesystem as the target. The target root remains untouched.
3. **Fetch immutable backing.** Fetch archive and manifest through the injected storage port. Missing backing maps to `CHECKPOINT_MISSING`.
4. **Verify bytes before extraction.** Compare observed archive/manifest byte counts and SHA-256 with the pinned descriptor before any extracted-tree write.
5. **Validate the complete member set before extraction.** Inventory the entire archive and cross-check it against the manifest. Reject absolute paths, `..`, noncanonical or duplicate paths, unsupported member kinds, writes below a symlink ancestor and effective-limit overflow. Allowed kinds are directory, regular file and symlink only.
6. **Extract after the full gate passes.** Materialize directories and regular files first, symlinks last; never follow symlinks; apply ordinary POSIX modes; every extracted-tree write stays under staging.
7. **Re-verify staged tree.** Walk without following symlinks and prove exact manifest equivalence: paths, kinds, modes, file sizes/hashes and opaque symlink targets.
8. **Atomic same-filesystem install.** Commit the verified staged root into the target by one same-filesystem atomic rename. No cross-filesystem copy fallback.
9. **Cleanup.** Remove residual staging idempotently. Successful rename is the install commit point.

## Typed outcomes

The frozen outcome classes remain distinct and sanitized:

- `INSTALLED { verified facts }`
- `CHECKPOINT_MISSING`
- `CHECKPOINT_CORRUPT`
- `CHECKPOINT_WRONG_MEMBERSHIP`
- `CHECKPOINT_INCOMPATIBLE`
- `UNSAFE_MEMBER`
- `QUOTA_EXCEEDED`
- `STAGING_INTERRUPTED`

`No current reference` is detected by RES002/caller and is not converted into a CHK003 restore attempt. Outcomes expose no credentials, signed URLs, storage internals or foreign-tenant evidence.

## Semantic kernels

- **CHK003-K1:** extraction is unreachable until compatibility, size/hash verification and complete member validation all pass.
- **CHK003-K2:** `INSTALLED` implies the staged tree was re-verified equivalent to the manifest.
- **CHK003-K3:** no filesystem write escapes staging/target and no write traverses a symlink.
- **CHK003-K4:** any pre-commit failure leaves target unchanged, staging removed/idempotently removable and checkpoint untouched.
- **CHK003-K5:** missing, corrupt, wrong-membership, incompatible, unsafe, quota and interrupted failures are distinct and sanitized.

## Negative-effect evidence

For every non-`INSTALLED` path, tests/evidence prove target snapshot before==after, outside-root sentinel before==after, checkpoint mutation/delete calls==0, and staging cleanup converges. Failures before the validation gate additionally prove extraction/member-write/install calls==0. No path invokes READY transition, allocation/provider effects, historical fallback or checkpoint repair.

## Implementation boundary

Owned product code is a focused node-agent restore validator/stager/installer plus only the Controller-bound S3 registration/export lines. Storage is consumed read-only through an injected port. CHK003 does not edit generic storage adapters, package manifests/lockfiles, the generic Job runner, allocation, lifecycle READY, Resume orchestration, Save/publication, rollback/fork, historical restore or checkpoint deletion.

If the merged RT003 surface cannot provide the pinned facts, the S3 slot conflicts, a required limit source is unavailable, safe archive validation needs a new dependency, or same-filesystem atomic install cannot be proven on the supported tuple, stop and route to the Controller instead of widening scope.
