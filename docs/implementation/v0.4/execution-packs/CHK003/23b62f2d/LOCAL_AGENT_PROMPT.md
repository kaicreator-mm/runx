# CHK003 durable executor guidance — R2

> **BOUND — authoritative state.** Bound by claude-code:runx-v04-controller to `version/v0.4.0@23b62f2db216286a2d49c68a1c6ab8e5da50d4ee`; `PACK_CURRENT` for its builder dispatch. Any wording below describing this pack as a DRAFT, unbound, advisory, non-executable or `PACK_INVALID` describes the pre-binding preparation state and is superseded. Placeholder checks refer only to literal `<BIND_AT_…>` tokens; none remain.

Execution requires a Controller-bound MANIFEST and explicit Builder dispatch on `task/v0.4-CHK003-checkpoint-restore`. This draft is analysis-only. If any RT003/S3/limit placeholder remains, or the typed CHK003 caller/registry is not exact/current, return `EXECUTION_PACK_INVALID` without implementation.

## Required role split

The dispatch protocol transport rule is binding:

- **Web Builder** may create/replace only concern-owned new files: checkpoint-restore module(s), new tests/fixtures and focused L3.
- **Local Builder** applies every line-local change to existing shared files (`src/index.ts`, and only if bound, `runner.ts` / `main.ts`). It must use the exact anchors in IMPLEMENTATION_MAP and produce zero unrelated/deleted lines.
- **Local Validator** runs gates and the WSL Ubuntu ext4 tuple on the exact code commit; evidence-only commit under `verify/v0.4-chk003/`.
- **Fresh Web Reviewer** reviews the evidence-bound exact head and never acts as Builder/Validator for this task.

No role may widen the write set to control-plane Store/schema, generic storage adapters, package manifests/lockfiles or CHK001/RT003 implementation.

## Builder procedure

1. Re-read bound MANIFEST, W1-R1 §CHK003, all six pack artifacts, frozen L2/DAG and dispatch protocol.
2. Reconfirm exact branch/base/dependencies/currentness. Verify every RT003 identifier named in MANIFEST against the exact merged RT003 files.
3. Verify current S3 holder/path and explicit typed CHK003 caller/registry. Do **not** infer restore intent from ordinary `JobAssignment`, runtime fields, `source_ref`, OCI lane state or environment variables. Missing typed caller = `EXECUTION_PACK_INVALID`.
4. Confirm concrete runtime/policy/worker `WorkspaceManifestLimits` authorities. Effective bound is componentwise minimum. Missing/ambiguous source = fail closed / pack invalid.
5. Write/update focused L3 first: exact identities, S3 typed caller, three limit sources, K1–K5, P/N/F oracles, all direct-construction negatives, web/local split and negative-effect counters.
6. Write tests before product code. Test titles retain `CHK003-P1`, `P2`, `N1`–`N8`, `F1`, `F2`. Also implement every `CHK003-DC-*` acceptance case literally.
7. Implement strict exported constructor/factory. It must reject unknown/forbidden effect capabilities even if TypeScript structural typing could admit extra members. Storage dependency is read-only; no put/delete. No READY/historical fallback/shell/follow-symlink/copy-fallback option.
8. Implement ordering: strict compatibility → RT003 immutable identity check → three-source limits → private same-fs staging → fetch → size/hash verify → complete archive inventory validation → extraction from opaque proof → staged-tree exact reverify → atomic rename → idempotent cleanup.
9. Extractor accepts only an opaque validated-inventory proof. Installer accepts only staged-validation proof. Raw direct calls are rejected before effect.
10. Reject absolute/traversal/noncanonical/duplicate members, special/unsupported kinds and symlink-ancestor writes. Never follow symlinks.
11. Every pre-commit failure proves target/outside sentinel unchanged, checkpoint put/delete=0, READY=0, historical fallback=0 and cleanup convergence.
12. Do not add archive dependencies. If safe frozen-format inventory/extraction cannot be implemented with existing facilities, return `TASK_PACK_DEFECT`.
13. Local shared-file editor applies only exact additive anchors from IMPLEMENTATION_MAP. For `runner.ts`/`main.ts`, no edit is allowed until Controller supplies the typed invocation discriminator/registry anchor. Never modify `executeRevisionBacked(...)` merely to make restore reachable.
14. Builder performs §3c self-review coverage table before delivery: every checklist row and every kernel/oracle/direct-construction case → code location → test name.
15. Builder does not merge, self-review, claim real-Linux PASS without the real tuple, or claim downstream/Release readiness.

## Local shared-file hygiene

For each existing shared file touched locally, record before SHA, after SHA and `git diff --numstat`. Allowed result is additive focused lines only; any unexplained deletion or reformat is a blocker. Required anchors:

- `src/index.ts`: append CHK003 export after `} from "./oci-gated-runtime.ts";`.
- `runner.ts`: binding-gated option/field/assignment adjacent to current `ociGated` anchors; invocation anchor must come from the Controller-bound typed command/registry, never guessed.
- `main.ts`: binding-gated restorer construction before `const runner = new JobRunner(...)`, then one additive `checkpointRestore,` option adjacent to `gate,`, only when exact bound composition exists.

No DDL or Store transaction exists for CHK003.

## Builder terminal

```text
CHK003_BUILDER_RESULT=<IMPLEMENTED|BLOCKED|TASK_PACK_DEFECT|ARCHITECTURE_CONTRADICTION|EXECUTION_PACK_INVALID>
DISPATCH_ID=<bound builder dispatch>
BASE_SHA=<bound base>
HEAD_SHA=<exact code commit C>
TREE_SHA=<exact tree>
WRITE_SET=<actual changed paths>
WEB_WRITES=<new whole-file-safe paths>
LOCAL_WRITES=<existing shared files + exact anchors + numstat>
S3_BINDING=<exact holder + typed caller/registry + shared paths>
RT003_BINDING=<exact completion + checked getRevision/projectForEnvironment/projectDescription/Store.getRevision>
EFFECTIVE_LIMIT_SOURCES=<runtime + policy + worker>
KERNEL_COVERAGE=<K1-K5 code/test mapping>
FROZEN_TEST_MAPPING=<P1,P2,N1-N8,F1,F2 mapping>
DIRECT_CONSTRUCTION_MAPPING=<all CHK003-DC-* mapping>
LOCAL_VALIDATION=NOT_RUN_BY_WEB_BUILDER
OPEN_QUESTIONS=<none or exact routed issue>
```

## Separately dispatched Local Validator

On exact code commit C in a clean checkout:

```text
pnpm install --frozen-lockfile
pnpm --filter @ecf/node-agent typecheck
pnpm exec vitest run --project @ecf/node-agent
pnpm typecheck
pnpm test
```

Then execute the bound real tuple on the same exact code SHA:

```text
RUNX_CHK003_REAL_LINUX=1 pnpm exec vitest run --project @ecf/node-agent packages/node-agent/test/checkpoint-restore-linux.test.ts
```

The dispatched host must be WSL Ubuntu with staging/target on ext4. Record distro/kernel/filesystem, Node/pnpm, C/tree, storage backend, staging/target device identity, commands/exits/counts and public-safe checksums. No Windows substitution.

For privileged N7 fixture creation only, if the test harness requires it, use the separately authorized root route with explicit gate:

```text
wsl -u root -- env RUNX_CHK003_REAL_LINUX=1 RUNX_CHK003_WSL_ROOT=1 <bound-validator-command>
```

Do not broaden root use beyond fixture setup/cleanup. Every describe owns and tears down its own temp root/archive/staging/target/sentinel. Do not reuse mutable fixtures across describes.

CHK003 requires no Docker or registry. Do not start them merely to satisfy this task and do not claim them. If an auxiliary nested daemon is introduced by a specifically bound validator harness, host networking is forbidden; use an isolated bridge/loopback-published port and teardown it in the same owner lifecycle.

If the Linux/storage tuple is unavailable, return `BLOCKED`; mock/unit evidence remains useful but is not a real-tuple PASS.

## Fresh Independent Review

A separate Strong-capable Web Reviewer audits exact evidence-bound head/tree, full write set and transport split, exact RT003/S3/currentness, all K1–K5 and P/N/F/direct-construction mappings, real tuple raw evidence and non-claims. Review PASS does not authorize merge or imply RES002/API002/WIR001/VAL001/Release PASS.
