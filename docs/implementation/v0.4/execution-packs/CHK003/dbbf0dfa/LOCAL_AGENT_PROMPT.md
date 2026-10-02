# CHK003 durable executor guidance

> **DRAFT / NOT EXECUTABLE.** This file belongs to analysis dispatch `v0.4-CHK003-P1`. `prep/v0.4-CHK003` is not an implementation branch. Do not execute while `MANIFEST.yaml` contains BIND placeholders or `implementation_authorization: NO`.

## STOP while unbound

Return to Controller without implementation if RT003 completion, live S3 holder/registry, exact base/tree, or runtime/policy/worker limit sources are unbound. The concurrent RT003 prep branch is not completion authority.

Do not create `feat/v0.4-CHK003`, edit implementation files, run a Builder task or claim validation until a later Controller dispatch supplies a fully bound/current pack.

## After explicit Controller-bound Builder dispatch

1. Re-read the bound manifest, W1-R1 §CHK003, all pack artifacts, frozen L2/DAG and dispatch protocol.
2. Reconfirm exact branch/base/dependency/currentness and S3 serialization before edits. Unknown drift => stop.
3. Stay inside the bound allowed write set. Never widen to generic Job runner/main/storage/package manifests/lockfile, RT003/CHK001 implementation, READY/Resume/allocation/rollback/checkpoint deletion.
4. Write/update `docs/implementation/v0.4/l3/CHK003_checkpoint-restore.md` first with the exact ordered restore kernel and failure/effect matrix.
5. Write tests/fixtures for every frozen case key before production implementation. Test titles must retain `CHK003-P1`, `P2`, `N1`–`N8`, `F1`, `F2`.
6. Implement a focused node-agent restore module using injected storage reads and CHK001 public contracts. Compute effective quotas as `min(runtime_limit, policy_limit, worker_limit)`; missing required authority fails closed.
7. Enforce the hard order: compatibility -> fetch -> archive/manifest size+hash verify -> **complete member inventory validation** -> extraction -> staged-tree exact reverify -> same-filesystem atomic rename -> cleanup. Extraction/member writes must be zero before complete validation passes.
8. Reject absolute/traversal/noncanonical/duplicate paths, special members and link-ancestor writes; never follow symlinks while validating/extracting/reverifying.
9. On every pre-install failure prove target unchanged, outside sentinel unchanged, checkpoint untouched and staging cleaned/idempotently removable. Never fall back to an older checkpoint or repair corrupt backing.
10. Add only the Controller-bound S3 registration/export line(s). If the live registry differs from the pack, stop instead of inventing protocol semantics.
11. Do not add an archive dependency. If safe frozen-format parsing/extraction cannot be implemented within the bound write set, return `TASK_PACK_DEFECT`.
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

On exact code commit C, without semantic implementation changes, run at minimum:

```text
pnpm install --frozen-lockfile
pnpm --filter @ecf/node-agent typecheck
pnpm exec vitest run --project @ecf/node-agent
pnpm typecheck
pnpm test
```

Then execute the bound real Linux CHK003 tuple on that same code SHA. Record host/OS/filesystem identity, Node/pnpm, exact C/tree, storage backend, target/staging same-filesystem proof, raw outputs/test counts and public-safe checksums under `verify/v0.4-chk003/**`.

The Linux tuple must prove P1/P2/N1–N8/F1/F2, including outside-root sentinel, zero-extraction-before-validation counters, atomic rename behavior and idempotent cleanup. If the required storage/Linux tuple is unavailable, report `BLOCKED`; never substitute a mock for the real-tuple claim. OSS and power-loss durability remain explicit non-claims unless separately run on those exact systems.

## Fresh Independent Review

A separate Strong-capable Reviewer audits exact candidate SHA/tree, full write set, all frozen kernels/oracles, S3/RT003/currentness, raw evidence and non-claims. Review PASS still does not authorize merge or imply RES002/API002/WIR001/VAL001/Release PASS.
