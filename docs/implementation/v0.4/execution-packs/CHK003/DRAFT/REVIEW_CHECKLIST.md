# CHK003 review checklist — pack

## A. Binding/currentness

- [ ] Final base SHA/tree equal live `version/v0.4.0` after RT003 merge.
- [ ] CHK001 completion is `855850e13cabdb495f1c6a4413bc6c6698ceb2d0` and its consumed checkpoint surface is current.
- [ ] RT003 exact merged completion SHA/tree and revision lookup/projection are bound.
- [ ] Live S3 holder and exact node registry path are bound without overlap.
- [ ] Runtime, policy and worker limit sources are concrete; effective bound is their minimum.
- [ ] Every binding placeholder is replaced before Builder execution.
- [ ] Positive material paths are re-read; unknown material drift fails closed.
- [ ] Six core artifacts plus `LOCAL_AGENT_PROMPT.md` are present.

## B. Scope/write set

- [ ] Production changes stay in focused node-agent restore modules plus exact bound S3 registration/export lines.
- [ ] Tests/fixtures stay under CHK003-owned node-agent paths; malicious archives are generated/public-safe only.
- [ ] L3 and `verify/v0.4-chk003/` are the only other owned paths.
- [ ] No package.json/pnpm-lock/workspace/toolchain/new-dependency edit.
- [ ] No generic storage adapter edit.
- [ ] No generic Job runner/AgentLoop/main rewrite.
- [ ] No CHK001 or RT003 implementation edit.
- [ ] No READY/allocation/Resume/rollback/fork/checkpoint deletion/repair/Save publication code.

## C. Verify-before-extract

- [ ] Wrong checkpoint/tenant/Environment/workspace/runtime identity rejects before extraction.
- [ ] Archive + manifest size/hash are verified before extraction.
- [ ] Complete archive inventory validates before first extracted-tree write.
- [ ] Absolute, parent traversal, noncanonical and duplicate paths reject.
- [ ] Only directory/regular file/symlink members are accepted.
- [ ] Link-ancestor descendant writes reject before extraction.
- [ ] Effective quotas are `min(runtime_limit, policy_limit, worker_limit)`; missing authority fails closed.
- [ ] Pre-validation negatives prove extraction/member-write/install calls are zero.

## D. Staging/confinement

- [ ] Staging is fresh/private/operation-unique.
- [ ] Staging and target are proven on the same filesystem.
- [ ] No extraction write escapes staging.
- [ ] Directories/regular files are created before symlinks.
- [ ] Validation/extraction/reverification never follows a symlink ancestor.
- [ ] Outside-root sentinel is unchanged on success and failure.

## E. Tree equivalence/install

- [ ] Staged tree rewalk avoids following symlinks.
- [ ] Paths/types/modes/file sizes+hashes/symlink targets exactly match manifest.
- [ ] Install occurs only after complete staged-tree verification.
- [ ] Install is one same-filesystem atomic rename; no copy fallback.
- [ ] Rename is the install commit point and failure leaves target unchanged.

## F. Failure fidelity/cleanup

- [ ] Missing -> `CHECKPOINT_MISSING`.
- [ ] Byte/tree corruption -> `CHECKPOINT_CORRUPT`.
- [ ] Tenant/Environment/checkpoint mismatch -> `CHECKPOINT_WRONG_MEMBERSHIP`.
- [ ] Workspace/runtime mismatch -> `CHECKPOINT_INCOMPATIBLE`.
- [ ] Unsafe member -> `UNSAFE_MEMBER`.
- [ ] Effective quota breach -> `QUOTA_EXCEEDED`.
- [ ] Pre-commit filesystem/extraction/install interruption -> `STAGING_INTERRUPTED`.
- [ ] Every pre-commit failure proves target unchanged, checkpoint untouched and staging cleanup convergence.
- [ ] Repeated cleanup is idempotent.
- [ ] Errors are sanitized; no credentials/signed URLs/storage internals/foreign evidence.
- [ ] No older-checkpoint fallback or corrupt-checkpoint repair exists.

## G. Tests/evidence

- [ ] Frozen keys `CHK003-P1`, `P2`, `N1`–`N8`, `F1`, `F2` map one-to-one to tests/evidence.
- [ ] Real symlink/mode/FIFO/special-member cases run on WSL Ubuntu ext4; no Windows skip.
- [ ] P1 proves binary bytes/executable mode/symlink target fidelity.
- [ ] P2 plus generated malicious archives prove outside-root confinement.
- [ ] F1 injects interruption across extraction/reverify/rename pre-commit boundaries.
- [ ] F2 proves repeated cleanup convergence.
- [ ] Exact code SHA passes node-agent typecheck/test and full repo typecheck/test.
- [ ] Separate Local Validator records WSL distro/kernel/ext4/storage/Node/pnpm/SHA/tree identity.
- [ ] No OSS or power-loss claim unless separately run on that exact tuple.
- [ ] Fresh Strong-capable Independent Review audits exact candidate SHA and full write set.

## H. Completion/non-claims

- [ ] Review PASS does not imply RES002/API002/WIR001/VAL001/Release PASS.
- [ ] CHK003 never grants Environment READY.
- [ ] Merge requires separate Controller authorization.
