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

## Exact-base local verification fact

The repository already owns a Woodpecker integration profile under:

```text
verify/woodpecker-local/
  README.md
  docker-compose.yml
  setup.sh
  run-ac9.sh
  get-wp-token.sh
  sign-wp-token.mjs
```

At this exact base it is **stale for W001's target**:

- `docker-compose.yml` defaults `WP_SERVER_IMAGE` to `woodpeckerci/woodpecker-server:v3.8.0`;
- `setup.sh` defaults `WP_AGENT_TAG` to `v3.8.0`;
- README describes the historical AC9 profile and WSL-root invocation.

Therefore W001 must retarget/parameterize this existing profile for exact Woodpecker 3.18.1 rather than inventing a second local verification stack. Native Ubuntu Build Host execution is acceptable; do not make WSL a product requirement.

## Goal

Harden only the Woodpecker 3.18 adapter/bootstrap boundary: version-sensitive queue/agent wire normalization, bootstrap env/max-workflows invariants, explicit API drift failure, rollback of ECF-created Woodpecker-side state, and the existing local verification profile needed to prove those assumptions.

## Allowed production/write set

Primary:

- `packages/woodpecker/src/bootstrap.ts`
- `packages/woodpecker/src/client.ts`
- `packages/woodpecker/src/http.ts`
- `packages/woodpecker/src/scaler.ts`
- `packages/woodpecker/src/loop.ts`
- `packages/woodpecker/src/types.ts`
- directly corresponding `packages/woodpecker/test/**`

Verification-owned:

- `verify/woodpecker-local/**` only for 3.18.1 compatibility/profile/evidence hardening

Secondary only when demonstrably required by an existing adapter seam:

- `packages/woodpecker/src/ecf-http.ts`
- adapter-specific fixtures/docs

Anything else requires controller escalation before editing.

## Forbidden

- Generic Job/Lease/Provider contract redesign;
- replacing ECF lifecycle/scaling authority with upstream Woodpecker autoscaler;
- provider/network changes;
- changing credential authority;
- logging/committing real secrets or generated `state.json`/`.env` content;
- treating malformed/unknown Woodpecker responses as zero-demand/empty success;
- broad dependency upgrades;
- introducing WSL as a runtime/product dependency.

## Implementation posture

1. Baseline focused tests first.
2. Verify 3.18-specific behavior against the exact upstream revision.
3. Retarget the existing `verify/woodpecker-local` defaults/assumptions from 3.8.0 to 3.18.1 while preserving environment override capability.
4. Keep translation/version quirks inside `packages/woodpecker`.
5. Add sanitized fixtures for observed 3.18.1 wire shapes; never store tokens.
6. Make rollback deterministic when Woodpecker-side agent/token state is created/reserved before ECF acquire/bootstrap failure.
7. Preserve `WOODPECKER_MAX_WORKFLOWS=1` unless exact 3.18.1 evidence contradicts it; if contradicted, STOP and escalate.

## Required commands

```bash
pnpm --filter @ecf/woodpecker typecheck
pnpm --filter @ecf/woodpecker test
pnpm typecheck
pnpm test
```

Local profile (authorized Ubuntu Build Host or equivalent Docker host):

```bash
cd verify/woodpecker-local
WP_SERVER_IMAGE=woodpeckerci/woodpecker-server:v3.18.1 WP_AGENT_TAG=v3.18.1 sudo -E bash ./setup.sh
sudo -E bash ./run-ac9.sh
```

Builder may improve the scripts so these pins are deterministic/recorded. Do not commit generated secrets.

If repository-wide baseline fails outside W001-owned changes, classify the exact baseline failure; do not weaken tests.

## Completion

Deliver one focused PR to `version/v0.3.0` with exact HEAD, changed paths, commands/results, explicit fixture-vs-real evidence classification, upstream revision, local server+agent image identities, and rollback/API-drift coverage.