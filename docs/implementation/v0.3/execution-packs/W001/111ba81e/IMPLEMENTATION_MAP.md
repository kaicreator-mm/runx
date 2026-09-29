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

## Tests

Primary tests listed by L3:

```text
packages/woodpecker/test/bootstrap.test.ts
packages/woodpecker/test/client-http.test.ts
packages/woodpecker/test/decision.test.ts
packages/woodpecker/test/tick.test.ts
packages/woodpecker/test/loop.test.ts
packages/woodpecker/test/ecf-http.test.ts
```

Prefer adding/updating focused tests beside the owning implementation. Add sanitized 3.18.1 fixture files only under Woodpecker-owned test/fixture paths.

## Upstream pin

`woodpecker-ci/woodpecker v3.18.1@128113e5efa7272a057b41288baf1d02f11de57b`

Any statement about version-specific API/env behavior must be checked against that revision or a live authorized 3.18.1 tuple.

## Minimal implementation sequence

1. Run focused tests/typecheck on base and record baseline.
2. Inspect current bootstrap/client assertions against exact 3.18.1 authority.
3. Add sanitized fixtures/tests that expose any stale assumptions before changing production code.
4. Make the smallest adapter/bootstrap changes required by failing evidence-backed tests.
5. Add rollback/duplicate-tick negatives.
6. Run focused and repository regression commands.
7. If real 3.18.1 environment is available, record that tuple separately from fixture evidence.
8. Open one focused PR; do not absorb unrelated CI/deployment cleanup.
