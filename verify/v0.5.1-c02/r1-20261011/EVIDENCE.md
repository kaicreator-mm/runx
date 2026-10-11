# C02 (#281) — LOCAL validated evidence (r1-20261011)

- TASK_ID: C02 | ISSUE: #281 | WAVE: W2 (frozen DAG)
- SESSION: zcode-c02-20261011-mainpar (exclusive LOCAL_CLAIM posted before any source write)
- WORKTREE: runx-i281-c02 (fresh)
- BRANCH: task/v0.5.1-c02-281
- BASE: version/v0.5.1@3b911fbc4d669532b22e971b1bedad5316338918 (verified == origin/version/v0.5.1 head at claim time; includes C01 PR#268, C01-corrective PR#278, T01 PR#266, K01 PR#279)
- REMOTE_BRANCH_AT_CLAIM: absent (`git ls-remote origin task/v0.5.1-c02-281` empty)
- MERGE: NOT_PERFORMED (CONTROLLER_ONLY_AFTER_FRESH_EXACT_HEAD_REVIEW)
- SCOPE: NEW packages/control-plane/src/job-from-revision-endpoint.ts + NEW packages/control-plane/test/job-from-revision-endpoint.test.ts + verify/v0.5.1-c02/** — no frozen file touched (api.ts/server.ts/config.ts/composition.ts/sqlite.ts/jobs.ts/application-gateway.ts/contracts/application-api.ts all byte-identical to base)

## Deliverable

Subject-bound signed JobFromRevision internal CP invoke, leaf module only:

- Signed canonical request admission reuses the existing API002 HMAC mechanics
  verbatim — `admitAdminControlPlaneAssertion` (contracts) over the shared-secret
  verifier `createHmacApplicationAssertionVerifier` with its single-use
  anti-replay nonce, plus the #214 subject-binding proof extension (proof covers
  payload + riding subject).
- Requires an ACTUAL admin principal subject at operator+; a bare CP service
  bearer token (no bound user assertion) is policy-rejected forbidden before any
  domain call.
- Pins the configured effective deployment tenant (T01 `requireEffectiveTenant`
  binding contract, W01-wired constructor dep — never request input); any other
  tenant is forbidden pre-admission (nonce not consumed).
- Revalidates the body through the frozen C01 strict successor contract
  (`parseJobFromRevisionRequest`); no client-selected tenant/runtime/digest/
  privilege key can ride.
- Delegates EXACTLY ONCE to K01's persisted single-transaction claim
  (`JobService.submitForRevision` -> SqliteStore atomic Job + binding +
  retained-reference commit) and returns the versioned C01 accepted result
  (`jobFromRevisionAcceptedResult`) only after the Store commit; created-vs-replay
  is truthful (duplicate verified request reconciles as the SAME Job with
  created=false, never a second Job).
- No production route registration, no server/compose/config/verifier wiring, no
  extension of the frozen S0 `ApplicationAction` union or route matcher — the
  invoke carries its own versioned internal path (`/v1/job-from-revision/invoke`)
  and operation key (`job-from-revision:create`) outside that union.

## Fail-first (raw/raw-fail-first transcript: raw/fail-first-test.log)

Test file written FIRST and run against the absent module:
`Error: Cannot find module '../src/job-from-revision-endpoint.ts'` — 1 failed
suite, exit 1 (recorded verbatim in raw/fail-first-test.log). Implementation then
turned the same matrix green without touching any frozen file. Two intermediate
red runs during the cycle (fixture `input_fingerprint` had to use the real
`buildInputFingerprint`; tamper-oracle expected codes aligned to the actual
primitive outcomes: role tamper -> proof-mismatch `unauthenticated`, stripped
subject -> bearer-shaped `forbidden`) are honestly noted; final state is fully
green.

## Test matrix (raw/green-focused-test.log, verbose reporter — 29/29 PASS)

Negative admission oracles — EVERY rejection asserts zero Job/binding/reference
store mutations (raw row counts against the real SqliteStore) and zero
`submitForRevision` calls:

- C02-TAMPER x14: tampered method / path / body-sha / operation key / nonce /
  expired time / future-issued time / role / subject value / subject kind /
  stripped subject / tenant / channel secret / key identity — each rejected
  (forbidden or unauthenticated) before any domain effect.
- C02-T02: exact replay of an already-used nonce -> unauthenticated, zero new rows.
- C02-T03: unconfigured verifier (missing sign key) -> unavailable (N6 fail-closed).
- C02-T04: subject-less principal — bare CP bearer token is NOT a subject -> forbidden.
- C02-T05: invoke without any signed assertion (bare bearer envelope) -> invalid_request.
- C02-T06/T07: forged client-asserted `tenant` / `isAdmin` body key -> invalid_request.
- C02-T08: query string on the invoke path -> invalid_request.
- C02-T09: viewer role (below operator) -> forbidden.
- C02-T10: verified tenant != configured effective deployment tenant -> forbidden.

Positive oracles:

- C02-T01: genuine same-repo signer+verifier positive control.
- C02-T11: verified READY revision -> created=true, typed C01 accepted result,
  exactly ONE Queued Job + one unique binding + one retained reference, runtime
  derived from the stored immutable revision bytes, exactly one
  `submitForRevision` call (counting proxy).
- C02-T12: duplicate verified request (fresh nonce, same idempotency key +
  canonical intent) -> truthful created=false replay of the SAME job, still one
  Job/binding/ref row.
- C02-T13: same key with changed canonical intent -> typed conflict, rows unchanged.
- C02-T14/T15: foreign-tenant and unknown revision -> not_visible (existence
  hiding preserved), zero rows.

## Commands and exit codes

| Command (cwd) | Exit | Evidence |
| --- | --- | --- |
| `pnpm vitest run --project @ecf/control-plane test/job-from-revision-endpoint.test.ts` (module absent — fail-first) | 1 | raw/fail-first-test.log |
| `pnpm vitest run --project @ecf/control-plane --reporter=verbose test/job-from-revision-endpoint.test.ts` | 0 | raw/green-focused-test.log |
| `pnpm test` (packages/control-plane — full suite) | 0 | raw/green-full-cp-suite.log |
| `pnpm typecheck` (packages/contracts) | 0 | raw/typecheck-contracts.log |
| `pnpm typecheck` (packages/control-plane) | 0 | raw/typecheck-control-plane.log |
| `pnpm typecheck` (repo root, all packages) | 0 | (transcript; not retained as file) |

Full CP suite: 40 test files passed, 1 skipped (pre-existing environment-gated
file), 623 tests passed / 32 skipped (pre-existing skips), 0 failed.

## Honest limitations

- No production route registration exists (W01 owns it); a future W01
  createApi route-registration test remains REQUIRED.
- CI/review passes are task-only: NOT ST-SEC01 / CJ02 / Hidden / Release PASS.
- The fail-first reproduction was re-run with the module temporarily moved out
  of the worktree and restored immediately after capture (bytes identical).
