# W001 JIT Execution Contract

Issue: #37  
Task: `W001`  
Base: `version/v0.3.0@111ba81e9a62cdf1347888fe8ce8ccab901350d7`  
Branch: `task/v0.3-W001-woodpecker-318`  
Merge target: `version/v0.3.0`  
Agent freedom: `F1_BOUNDED_IMPLEMENTATION`  
Preferred executor: lower-cost/local Builder

## Authorities

- Frozen DAG: `docs/TASK-DAG-v0.3.md`
- Task Pack: `docs/implementation/v0.3/task-packs/W001_woodpecker-adapter.md`
- L3: `docs/implementation/v0.3/l3/W001_woodpecker-adapter.md`
- Upstream compatibility authority: `woodpecker-ci/woodpecker v3.18.1@128113e5efa7272a057b41288baf1d02f11de57b`

## Goal

Harden only the Woodpecker 3.18 adapter/bootstrap boundary: version-sensitive queue/agent wire normalization, bootstrap env/max-workflows invariants, explicit API drift failure, and rollback of ECF-created Woodpecker-side state.

## Allowed production write set

Primary:

- `packages/woodpecker/src/bootstrap.ts`
- `packages/woodpecker/src/client.ts`
- `packages/woodpecker/src/http.ts`
- `packages/woodpecker/src/scaler.ts`
- `packages/woodpecker/src/loop.ts`
- `packages/woodpecker/src/types.ts`
- directly corresponding `packages/woodpecker/test/**`

Secondary only when demonstrably required by an existing adapter seam:

- `packages/woodpecker/src/ecf-http.ts`
- adapter-specific fixtures/docs under `packages/woodpecker/**` or `docs/`

Anything outside those paths requires controller escalation before editing.

## Forbidden

- Generic Job/Lease/Provider contract redesign;
- replacing ECF lifecycle/scaling authority with upstream Woodpecker autoscaler;
- provider/network changes;
- changing credential authority;
- logging/seeding real secrets;
- treating malformed/unknown Woodpecker responses as zero-demand/empty success;
- broad dependency upgrades.

## Implementation posture

1. Verify any 3.18-specific behavior against the exact pinned upstream revision above.
2. Retarget stale 3.x comments/fixtures only where behavior is actually version-sensitive.
3. Keep translation/version quirks inside `packages/woodpecker`.
4. Add sanitized fixtures for observed 3.18.1 wire shapes; never store tokens.
5. Make rollback deterministic when Woodpecker-side agent/token state is created/reserved before an ECF acquire fails.
6. Preserve `WOODPECKER_MAX_WORKFLOWS=1` unless exact 3.18.1 evidence disproves the current contract; if disproved, STOP and escalate rather than redesigning.

## Required commands

```bash
pnpm --filter @ecf/woodpecker typecheck
pnpm --filter @ecf/woodpecker test
pnpm typecheck
pnpm test
```

If the repository-wide baseline fails outside W001-owned changes, classify the exact baseline failure with source/base evidence; do not weaken tests.

## Local 3.18.1 integration

No repository-owned one-command Woodpecker 3.18.1 local profile was found at this exact base. The Builder may use an existing authorized local 3.18.1 deployment or add sanitized fixture-driven integration support inside W001 scope. Do not claim real local-integration PASS unless a real 3.18.1 server/agent tuple was exercised and recorded.

## Completion

Deliver one focused PR to `version/v0.3.0` with exact HEAD, changed paths, commands/results, real-vs-fixture evidence classification, and rollback/API-drift coverage.