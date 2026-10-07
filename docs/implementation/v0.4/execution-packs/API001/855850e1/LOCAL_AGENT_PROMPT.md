# API001 durable executor guidance

> **BOUND — authoritative state.** Bound by claude-code:runx-v04-controller to `version/v0.4.0@855850e13cabdb495f1c6a4413bc6c6698ceb2d0`; `PACK_CURRENT` for its builder dispatch. Any wording below describing this pack as a DRAFT, unbound, advisory, non-executable or `PACK_INVALID` describes the pre-binding preparation state and is superseded. Placeholder checks refer only to literal `<BIND_AT_…>` tokens; none remain.

> Subordinate to W0-R1 §API001 and the bound Execution Pack. It is not a user-visible trigger and is **not executable while this directory is DRAFT**.

## STOP now while unbound

If `MANIFEST.yaml` contains `855850e13cabdb495f1c6a4413bc6c6698ceb2d0`, `manifest_sha: PENDING`, or `readiness: WAITING_DEPENDENCY`, do not edit implementation files, do not run a Builder task and do not claim validation. Report `WAITING_DEPENDENCY` / `EXECUTION_PACK_INVALID` as appropriate and return to Controller.

Only a later Controller dispatch binding exact CHK001 merge, integration SHA/tree and task branch authorizes execution.

## After explicit bound dispatch

1. Re-read bound manifest, W0-R1 §API001, all six core pack artifacts, frozen L2 and dispatch protocol.
2. Verify branch/base/dependency identities and material-path currentness before edits.
3. Stay inside `allowed_write_set`; never edit `packages/admin`, routes, middleware, token/session/CSRF/Bearer implementations, CP service/Store, UI, CLI, manifests or lockfile.
4. Implement pure versioned DTO/Principal/authorization/assertion-port/safe-outcome contracts in `packages/contracts`, reusing RT001/ENV001/CHK001.
5. Preserve role+tenant semantics: viewer read-only own tenant; operator own-tenant mutation; deliberate audited admin cross-tenant; machine same role+tenant; non-admin tenant never request-overridden.
6. Implement pure test coverage for every `TEST_MATRIX.yaml` case key. If semantics are ambiguous above F1, stop and route rather than inventing a security/API rule.
7. Add exactly one slot-4 export after merged CHK001 and no other shared-index change.
8. Produce focused L3. Do not claim local validation unless dispatch explicitly assigns that role.

## Bound Web Builder result

```text
API001_BUILDER_RESULT=<IMPLEMENTED|BLOCKED|TASK_PACK_DEFECT|ARCHITECTURE_CONTRADICTION>
DISPATCH_ID=<bound dispatch id>
BASE_SHA=<bound base>
HEAD_SHA=<exact code commit C>
TREE_SHA=<exact tree>
WRITE_SET=<actual changed paths>
TEST_MAPPING=<TEST_MATRIX case coverage>
LOCAL_VALIDATION=NOT_RUN_BY_WEB_BUILDER
OPEN_QUESTIONS=<none or exact routed issue>
```

## Separately dispatched Local Validator

On exact code commit C, without semantic implementation changes, run:

```text
pnpm install --frozen-lockfile
pnpm --filter @ecf/contracts typecheck
pnpm exec vitest run --project @ecf/contracts
pnpm typecheck
pnpm test
```

Record host/OS/Node/pnpm/git identity, exact C/tree, outputs/exits/test counts and public-safe checksums under `verify/v0.4-api001/**`. If validation requires semantic/security repair, return it to Builder/Controller; do not silently implement new API authority in Validator role.
