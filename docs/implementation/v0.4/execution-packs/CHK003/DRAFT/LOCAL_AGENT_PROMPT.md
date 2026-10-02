# CHK003 durable executor guidance

Execution requires a Controller-bound MANIFEST and an explicit Builder dispatch on `task/v0.4-CHK003-checkpoint-restore`. If binding placeholders remain, or RT003/S3/limit authority is not exact/current, return to the Controller without implementation.

## Builder procedure

1. Re-read the bound MANIFEST, W1-R1 §CHK003, all pack artifacts, frozen L2/DAG and dispatch protocol.
2. Reconfirm exact branch/base/dependency/currentness and S3 serialization before edits. Unknown drift stops execution.
3. Stay inside the bound write set. Do not widen to generic Job runner/main/storage/package manifests/lockfile, CHK001/RT003 implementation, READY/Resume/allocation/rollback/checkpoint deletion.
4. Write/update `docs/implementation/v0.4/l3/CHK003_checkpoint-restore.md` first with restore ordering, three-source limits, safety, atomicity and failure/effect matrices.
5. Write tests/fixtures for every frozen key before product code. Test titles retain `CHK003-P1`, `P2`, `N1`–`N8`, `F1`, `F2`. Malicious archive fixtures are generated/public-safe only.
6. Implement a focused node-agent restore module using injected storage reads and CHK001 contracts. Effective quota is `min(runtime_limit, policy_limit, worker_limit)`; missing/ambiguous authority fails closed.
7. Enforce: compatibility -> fetch -> size/hash verify -> **complete member inventory validation** -> extraction -> staged-tree exact reverify -> same-filesystem atomic rename -> cleanup. Extraction/member-write count is zero before complete validation passes.
8. Reject absolute/traversal/noncanonical/duplicate paths, special members and symlink-ancestor writes; never follow symlinks.
9. Every pre-install failure proves target unchanged, outside sentinel unchanged, checkpoint untouched and staging cleanup convergence. Never fall back to an older checkpoint or repair corrupt backing.
10. Add only Controller-bound S3 registration/export lines. Registry drift routes back to Controller.
11. Do not add an archive dependency. If safe frozen-format validation/extraction requires package/lockfile change, return `TASK_PACK_DEFECT`.
12. Builder does not self-review, merge, claim real-Linux PASS or claim Release readiness.

## Builder terminal

```text
CHK003_BUILDER_RESULT=<IMPLEMENTED|BLOCKED|TASK_PACK_DEFECT|ARCHITECTURE_CONTRADICTION>
DISPATCH_ID=<bound builder dispatch>
BASE_SHA=<bound base>
HEAD_SHA=<exact code commit C>
TREE_SHA=<exact tree>
WRITE_SET=<actual changed paths>
S3_BINDING=<exact holder + registry path>
RT003_BINDING=<exact completion + lookup/projection>
EFFECTIVE_LIMIT_SOURCES=<runtime + policy + worker>
TEST_MAPPING=<P1,P2,N1-N8,F1,F2 coverage>
LOCAL_VALIDATION=NOT_RUN_BY_WEB_BUILDER
OPEN_QUESTIONS=<none or exact routed issue>
```

## Separately dispatched Local Validator

On exact code commit C, without semantic implementation changes, run:

```text
pnpm install --frozen-lockfile
pnpm --filter @ecf/node-agent typecheck
pnpm exec vitest run --project @ecf/node-agent
pnpm typecheck
pnpm test
```

Then run the bound real Linux tuple on **WSL Ubuntu ext4** on that same exact code SHA. No Windows skip is accepted for symlink/mode/FIFO/special-member oracles. Record host/distro/kernel/ext4, Node/pnpm, C/tree, storage backend, staging/target same-filesystem proof, raw outputs/counts and public-safe checksums under `verify/v0.4-chk003/`.

The tuple proves P1/P2/N1–N8/F1/F2, including outside-root sentinel, zero extraction before complete validation, atomic rename behavior and idempotent cleanup. Unavailable required storage/Linux tuple is `BLOCKED`, never substituted with a mock. OSS and power-loss durability remain non-claims unless separately run on those exact systems.

## Fresh Independent Review

A separate Strong-capable Reviewer audits exact candidate SHA/tree, full write set, all frozen kernels/oracles, S3/RT003/currentness, raw evidence and non-claims. Review PASS does not authorize merge or imply RES002/API002/WIR001/VAL001/Release PASS.
