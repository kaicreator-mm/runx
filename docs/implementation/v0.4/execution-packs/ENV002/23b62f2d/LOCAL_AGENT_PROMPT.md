# ENV002 split execution guidance — R2

> **BOUND — authoritative state.** Bound by claude-code:runx-v04-controller to `version/v0.4.0@23b62f2db216286a2d49c68a1c6ab8e5da50d4ee`; `PACK_CURRENT` for its builder dispatch. Any wording below describing this pack as a DRAFT, unbound, advisory, non-executable or `PACK_INVALID` describes the pre-binding preparation state and is superseded. Placeholder checks refer only to literal `<BIND_AT_…>` tokens; none remain.

This artifact is subordinate to the frozen Task Pack, Controller-bound `MANIFEST.yaml` and `EXECUTION_CONTRACT.md`. It is not a user trigger and grants no authority by itself.

## 1. Common claim checks

Before either Builder writes:

1. Read Issue #122 latest non-superseded dispatch for your exact `operator_id`.
2. Verify bound base SHA/tree, RT003 merge identity, ENV001/CHK001/ALLOC001 completion identities and S1 holder against the finalized manifest.
3. Confirm no `23b62f2db216286a2d49c68a1c6ab8e5da50d4ee` remains.
4. Re-read merged `runtime-revisions.ts`, `allocation.ts`, `store/schema.ts`, `store/sqlite.ts`; every mapped anchor/name must match.
5. Any source identity/anchor drift is `PACK_STALE_MATERIAL` / `EXECUTION_PACK_INVALID`; report and stop. Do not silently rename, rebase or redesign.

## 2. Web Builder phase — new files only

Assigned surface: `chatgpt-web:runx-builder` when Controller dispatches it.

Allowed implementation writes:
- `packages/control-plane/src/environments.ts` and new `environments/**`;
- new `test/environment-lifecycle*.test.ts`, `test/environment-store*.test.ts`, `test/fixtures/env002/**`;
- new `docs/implementation/v0.4/l3/ENV002_environment-lifecycle.md`.

Forbidden in this phase: replacing/editing `store/schema.ts`, `store/sqlite.ts`, contracts, indexes, gateway/runner, manifests or evidence.

Order:
1. L3 exact merged seam inventory and K/P/N/F/DC mapping.
2. Tests first, including every direct-construction adversarial case from TEST_MATRIX.
3. Environment service over injected Store/RT003/ALLOC001.
4. Self-review coverage table: each REVIEW_CHECKLIST row + every ENV002 ID -> code location -> test name.
5. Push Web phase head and post only the dispatch-specific handoff; do not claim local gates.

Non-negotiable service rules:
- exact ENV001 `admitEnvironmentOperation(...)`; no second transition matrix;
- RT003 revision visibility/reference authority reused, not duplicated;
- ALLOC001 acquire/release authority reused, no fake forever-Job;
- allocator call is outside Store transaction;
- restart reads/fences, never replays effects;
- no node/provider/codec/gateway/API/Release-Resume orchestration.

## 3. Local S1 Builder phase — mechanical shared-file additions

Assigned operator: Controller-selected local builder (planned `other:local-builder-01`).

Write set is only:
- `packages/control-plane/src/store/schema.ts`
- `packages/control-plane/src/store/sqlite.ts`

Follow `IMPLEMENTATION_MAP.md` literally. Requirements:
- line-local additions at exact post-RT003 anchors;
- builder-attributable **zero deleted lines** in both shared files;
- add four ENV002 tables/indexes/TABLES entries only;
- add single `PRAGMA user_version` compatibility path, preserving existing single-active lock and existing idempotent `SCHEMA_SQL` call;
- add exported Store DTOs/methods and transaction implementations only;
- K1/K3/K4/K5/K6 authority lives inside Store transaction/schema boundaries, not service-only helpers;
- reuse `runtime_consumer_references` and `allocations`; never duplicate them;
- no external function/provider/allocator callback inside `BEGIN IMMEDIATE`.

Before publishing combined code C run:

```text
git diff --numstat <local-phase-parent>..HEAD -- packages/control-plane/src/store/schema.ts packages/control-plane/src/store/sqlite.ts
```

Both deletion columns must be `0`. Any missing anchor, required deletion/rewrite or RT003/ALLOC001 collision is a blocker; stop instead of whole-file replacement.

## 4. Local Validator phase

Assigned operator: `other:local-validator-01`, separate from Builders.

Clean WSL checkout of exact code C. Record environment facts:

```text
export RUNX_ENV002_FILE_SQLITE=1
export RUNX_ENV002_WSL_ROOT=1
test "$(id -u)" -eq 0
uname -s
node --version
pnpm --version
```

Run exactly:

```text
pnpm install --frozen-lockfile
pnpm --filter @ecf/control-plane typecheck
pnpm exec vitest run --project @ecf/control-plane
pnpm typecheck
pnpm test
```

Validator never repairs source/tests. PASS evidence commit E may add only `verify/v0.4-env002/**`, including code C/tree, host facts, commands/exits/counts and sanitized logs.

Optional RT003 Docker/registry integration smoke is permitted only if both `RUNX_ENV002_RT003_DOCKER=1` and `RUNX_TEST_REGISTRY_URL` are explicitly present in the bound validator dispatch/environment. Each describe owns and removes its containers, private bridge network and repository namespace. Never use host networking. Missing optional tuple is a truthful SKIP/non-claim.

## 5. Fresh Reviewer phase

A different fresh `chatgpt-web:runx-reviewer` reviews exact candidate head against `REVIEW_CHECKLIST.md`, full diff/write set and evidence. It independently checks zero-deletion shared-file discipline and direct-construction tests. Reviewer does not fix or merge.

## 6. Stop classes

- frozen task/architecture contradiction -> `TASK_PACK_DEFECT` / `ARCHITECTURE_CONTRADICTION`;
- unbound/stale RT003 identity, missing S1 anchor or collision -> `PACK_STALE_MATERIAL` / `EXECUTION_PACK_INVALID`;
- local environment/gate cannot run -> `BLOCKED` with exact command/probe/exit;
- shared-file implementation would require deletions/whole replacement -> stop and return to Controller.

Controller alone binds, supersedes, accepts and merges.
