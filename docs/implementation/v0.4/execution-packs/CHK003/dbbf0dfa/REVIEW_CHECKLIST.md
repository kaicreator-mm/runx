# CHK003 review checklist — pack

> **DRAFT / NOT EXECUTABLE.** Analysis dispatch `v0.4-CHK003-P1`; origin base `dbbf0dfad67c70d18b496fc8bd2ed806ea1d5c4a`. Controller must bind RT003, live S3 state, exact target SHA/tree and limit sources before Builder authorization.

## A. Binding/currentness

- [ ] `prep/v0.4-CHK003` is treated only as analysis output, never a Builder branch.
- [ ] Every `<BIND_...>` placeholder is replaced before execution.
- [ ] Final base SHA/tree equal the live `version/v0.4.0` branch start.
- [ ] CHK001 completion identity and exact `packages/contracts/src/checkpoint.ts` surface are current.
- [ ] RT003 is merged; exact completion SHA/tree and runtime lookup/projection are recorded.
- [ ] Live S3 holder and exact node registry path are recorded without overlap.
- [ ] Runtime, policy and worker limit sources are concrete; effective restore bound is their minimum.
- [ ] Material paths are re-read at bind time; unexpected drift invalidates/rebinds the pack.
- [ ] Six required core artifacts plus `LOCAL_AGENT_PROMPT.md` are present.

## B. Scope/write set

- [ ] Production changes remain in focused node-agent restore module(s) plus exact bound S3 registration/export lines.
- [ ] Tests/fixtures remain under node-agent CHK003-owned paths.
- [ ] L3 and `verify/v0.4-chk003/**` are the only other owned paths.
- [ ] No package.json, pnpm-lock, workspace/toolchain or new dependency edit.
- [ ] No generic storage adapter edit.
- [ ] No generic Job runner/AgentLoop/main rewrite.
- [ ] No RT003/CHK001 contract implementation edit.
- [ ] No READY, allocation, Resume, rollback/fork, checkpoint delete/repair or Save/publication code.

## C. Verify-before-extract kernel

- [ ] Wrong checkpoint/tenant/Environment/workspace/runtime identity rejects before extraction.
- [ ] Archive + manifest observed sizes/hashes are verified before extraction.
- [ ] Complete archive member inventory is validated before first extracted-tree write.
- [ ] Absolute, parent traversal, noncanonical and duplicate paths are rejected.
- [ ] Only directory/regular-file/symlink member kinds are accepted.
- [ ] Link-ancestor descendant writes are rejected before extraction.
- [ ] Quotas use `min(runtime_limit, policy_limit, worker_limit)` and missing required authority fails closed.
- [ ] Pre-validation negative tests assert extraction/member-write/install counters are zero.

## D. Staging/confinement

- [ ] Staging is fresh, private and operation-unique.
- [ ] Staging and final target are proven on the same filesystem.
- [ ] No extraction write can escape staging.
- [ ] Directories/regular files are created before symlinks.
- [ ] No filesystem walk/write follows a symlink ancestor.
- [ ] Outside-root sentinel remains untouched in success and failure tests.

## E. Tree equivalence / install

- [ ] Staged tree is re-walked without following symlinks.
- [ ] Paths/types/modes/file sizes+hashes/symlink targets exactly match manifest.
- [ ] Install happens only after full staged-tree verification.
- [ ] Install is one same-filesystem atomic rename, not copy-then-delete.
- [ ] Rename is the install commit point; no `INSTALLED` result occurs before it succeeds.
- [ ] Rename failure leaves target root unchanged.

## F. Failure fidelity / cleanup

- [ ] Missing -> `CHECKPOINT_MISSING`.
- [ ] Byte/tree corruption -> `CHECKPOINT_CORRUPT`.
- [ ] Tenant/Environment/checkpoint mismatch -> `CHECKPOINT_WRONG_MEMBERSHIP`.
- [ ] Workspace/runtime incompatibility -> `CHECKPOINT_INCOMPATIBLE`.
- [ ] Unsafe member -> `UNSAFE_MEMBER`.
- [ ] Effective quota breach -> `QUOTA_EXCEEDED`.
- [ ] Pre-commit filesystem/extraction/install interruption -> `STAGING_INTERRUPTED`.
- [ ] Every pre-commit failure proves target unchanged, checkpoint untouched, staging cleaned.
- [ ] Repeated cleanup is idempotent.
- [ ] Errors are sanitized: no credentials/signed URLs/storage internals/foreign evidence.
- [ ] No automatic older-checkpoint fallback or corrupt-checkpoint repair exists.

## G. Tests/evidence

- [ ] Frozen keys `CHK003-P1`, `P2`, `N1`–`N8`, `F1`, `F2` map one-to-one to tests/evidence.
- [ ] Real Linux P1 verifies binary bytes, executable mode and symlink targets.
- [ ] P2 and malicious archives prove outside-root confinement.
- [ ] F1 injects interruption across extraction/reverify/rename pre-commit boundaries.
- [ ] F2 proves repeated cleanup convergence.
- [ ] Exact code SHA C passes node-agent typecheck/test and full repo typecheck/test.
- [ ] Separate Local Validator records Linux host/OS/filesystem/storage/Node/pnpm/SHA/tree identity.
- [ ] No OSS or power-loss claim unless that exact tuple is run.
- [ ] Fresh Strong-capable Independent Review audits exact candidate SHA/full write set.

## H. Completion/non-claims

- [ ] Review PASS does not imply RES002/API002/WIR001/VAL001/Release PASS.
- [ ] CHK003 never grants Environment READY.
- [ ] Merge requires separate Controller authorization.
