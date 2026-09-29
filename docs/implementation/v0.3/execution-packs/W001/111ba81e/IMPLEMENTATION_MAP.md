# W001 Implementation Map

Exact base: `111ba81e9a62cdf1347888fe8ce8ccab901350d7`  
Issue: #37

## Primary source map

| Path | Current role | Expected W001 use |
|---|---|---|
| `packages/woodpecker/src/bootstrap.ts` | agent bootstrap/user-data rendering | verify 3.18.1 env names, max-workflows, image pinning, escaping, credential exclusion |
| `packages/woodpecker/src/client.ts` | Woodpecker API client / normalization | make accepted 3.18.1 shapes explicit; fail unknown/malformed shapes closed |
| `packages/woodpecker/src/http.ts` | request/retry behavior | preserve bounded retry and status/timeout classification |
| `packages/woodpecker/src/scaler.ts` | demand -> ECF agent/capacity lifecycle | ensure rollback/idempotent repeated tick without moving authority out of ECF |
| `packages/woodpecker/src/loop.ts` | periodic scaler loop | preserve bounded scheduling/observable failures |
| `packages/woodpecker/src/types.ts` | adapter-local normalized types | adjust only for evidence-backed 3.18.1 wire facts |
| `packages/woodpecker/src/ecf-http.ts` | ECF HTTP adapter | touch only if rollback/current behavior requires it |

## Existing local verification map

Exact-base facts:

- `verify/woodpecker-local/docker-compose.yml` defaults server image to `woodpeckerci/woodpecker-server:v3.8.0`.
- `verify/woodpecker-local/setup.sh` defaults `WP_AGENT_TAG=v3.8.0` and writes secret-bearing `.env/state.json` locally.
- `verify/woodpecker-local/run-ac9.sh` owns the historical AC9 integration journey/evidence.
- `verify/woodpecker-local/README.md` documents WSL-root invocation; this is a test-host assumption, not a product requirement.

W001 may update `verify/woodpecker-local/**` to make the 3.18.1 server+agent tuple explicit/reproducible and usable on an authorized native Ubuntu Docker host. Preserve generated-secret gitignore behavior and never commit `.env`, `state.json`, admin tokens or OAuth secrets.

## Tests

Primary focused tests:

```text
packages/woodpecker/test/bootstrap.test.ts
packages/woodpecker/test/client-http.test.ts
packages/woodpecker/test/decision.test.ts
packages/woodpecker/test/tick.test.ts
packages/woodpecker/test/loop.test.ts
packages/woodpecker/test/ecf-http.test.ts
```

Add sanitized 3.18.1 fixture files only under Woodpecker-owned test/fixture paths.

## Upstream pin

`woodpecker-ci/woodpecker v3.18.1@128113e5efa7272a057b41288baf1d02f11de57b`

## Minimal implementation sequence

1. Run focused base tests/typecheck and record the exact baseline.
2. Run/inspect the existing local profile as-is only to establish current behavior if useful; do not treat v3.8.0 behavior as 3.18.1 authority.
3. Retarget server+agent profile to v3.18.1 while preserving environment overrides.
4. Capture sanitized 3.18.1 queue/agent API facts and make stale adapter assumptions fail as tests before production changes.
5. Make the smallest adapter/bootstrap changes required by those tests.
6. Add rollback/duplicate-tick/API-drift negatives.
7. Run focused + repository regressions.
8. Execute `verify/woodpecker-local` against the 3.18.1 tuple on an authorized Docker host and record evidence separately from fixtures.
9. Open one focused PR; do not absorb unrelated CI/deployment cleanup.
