# EVIDENCE — C01 / Issue #262 — run r1-20261010

Typed successor Job-from-Revision contract, S0 untouched.

## Identity

- Repository: `kaicreator-mm/runx`
- Branch: `task/v0.5.1-c01-262` (single-commit PR branch against `version/v0.5.1`)
- JIT base / INITIAL_VERSION_BASE: `057aaf162389152f91f13e1a49175a979bce9025` (tree `d6e8d8b4ae146572a1b316af3623301ed986470c`)
- Final branch HEAD and tree SHAs: recorded in the PR body and the terminal
  issue comment (the evidence is committed in the same commit as the code, so
  a self-referential HEAD recorded here would be stale by construction).
- Contract version introduced: `JOB_FROM_REVISION_CONTRACT_VERSION = "0.5.1-jfr001-r1"`, `JOB_FROM_REVISION_IDENTITY_VERSION = 1`

## Exact write set (all committed in one commit)

| Path | Status | Git blob sha (`git hash-object`) |
| --- | --- | --- |
| `packages/contracts/src/job-from-revision.ts` | NEW | `55b2a3a2d0713fe41f3b03d67c0e8d0a89b13fc7` |
| `packages/contracts/src/index.ts` | MODIFIED (one scoped export line only) | was `ef44de5d5852c49714faaa4211f33ba0d3a171fa` at base → now `f9fac8200bd9aa6975107ec6a23f61bb1de266b5` |
| `packages/contracts/test/job-from-revision.test.ts` | NEW | `edcba25a3dba1c3e8cecab5c0aa8537149ec38ae` |
| `verify/v0.5.1-c01/r1-20261010/**` | NEW | hashed in `SHA256SUMS` |

Full authoritative path list: `git diff --name-status 057aaf162389152f91f13e1a49175a979bce9025..HEAD` (also quoted in the PR body / terminal comment).

## Frozen-authority verification results

- `packages/contracts/src/application-api.ts` (API001 S0): `git diff --exit-code 057aaf1 -- <path>` exit **0**; blob stays `4f3cdd39322245a659ff95179c6ea07888501884` — byte-identical.
- `packages/contracts/src/job.ts` (frozen JobSpec building blocks): `git diff --exit-code 057aaf1 -- <path>` exit **0**; blob stays `dda3a087e70ecf4fdb8e42e0f382031c77150685` — byte-identical, matches the JIT reference blob from the issue.
- `packages/contracts/src/index.ts` base blob `ef44de5d5852c49714faaa4211f33ba0d3a171fa` matches the JIT reference blob from the issue; the only change is the appended scoped slot `export * from "./job-from-revision.ts";`.
- Executable tripwires inside the new test suite assert the exact frozen blob
  bytes of `application-api.ts` and `job.ts` (git-blob sha1 over CRLF-normalized
  bytes, matching git's clean filter on this autocrlf checkout) — they run as
  part of every test run.

## Test / typecheck status

- `pnpm --filter @ecf/contracts test` → exit 0, **287/287 passed** across 9 files
  (47 new C01 tests + full legacy contracts package suite = the targeted legacy
  regression: application-api 31, application-api-review-repair 10,
  application-api-context-upload 9, checkpoint 47, contracts 23, environment 47,
  resource-reuse 17, runtime-revision 56).
- `pnpm --filter @ecf/contracts typecheck` → exit 0.
- Tests were written FIRST; the pre-implementation run failed with exit 1
  (`Cannot find module '../src/job-from-revision.ts'`) — raw proof in
  `test-fail-first-raw.txt`.

## What the new contract covers (L2 §8 A02, §9 F255-02)

- Request enumerates exactly `revision_id`, `idempotency_key`, `compute`,
  `execution`, optional `network`/`storage`, `api_version` literal
  `0.5.1-jfr001-r1`; `.strict()` top level.
- Defaults filled exclusively by the frozen building-block schemas
  (`ComputeRequirementSchema`, `ExecutionSpecSchema`, `NetworkSpecSchema`,
  `StorageRefsSchema`); no duplicated compute/execution/network model.
- Strict top-level rejection of `tenant`, `runtime`, `image`, `digest`,
  `repository`, `publication`, `role`, `isAdmin`, `subject` and unknown keys —
  the client cannot assert OCI/runtime/tenant/principal facts.
- Pure canonical accepted-intent projection (`canonicalJobFromRevisionIntent`)
  + versioned fingerprint (`acceptedJobIntentFingerprint`,
  `jobFromRevisionIntentFingerprint`); command/argv order, env values,
  side effects, compute, network, storage and revision changes all change the
  fingerprint; semantically equivalent defaults (omitted vs `{}` vs explicit
  defaults, nullish vs absent) replay identically.
- Typed denial (`parseJobFromRevisionRequest` → `invalid_request`) for
  missing/invalid/extra-privilege fields; no passthrough of raw zod errors.
- Accept/replay/conflict verdicts (`resolveJobFromRevisionIdempotency`):
  admit_new / replay_existing / typed `fingerprint_conflict` with zero-new-refs
  semantics left to the CP owner; key-lookup mismatch fails closed.
- Versioned accepted result (`JobFromRevisionResultSchema`,
  `jobFromRevisionAcceptedResult`) reporting CP-persisted Job identity with
  `created: true|false`; the reported fingerprint is re-derived from the
  request intent, so it can never claim a different workload.
- No use of the frozen S0 `ApplicationActionSchema` enum/matcher; no scheduler,
  no HTTP/signing/nonce transport, no store.

## Explicit negative results / unproven items

- E3 (#252-style real end-to-end signed successor admission) remains NOT_RUN.
- Everything in the RUN-LOG "Not proven" section: no facade/auth wiring, no CP
  Store transaction/binding persistence, no reference-release machinery
  (D-REF-01 disabled-by-default is untouched), no effective-tenant/OCI-runtime
  derivation, ST-SEC01 and CJ02 NOT_RUN. Task-level PASS is not a Release PASS.

## Raw artifacts (this directory)

- `test-fail-first-raw.txt` — exit 1 pre-implementation run
- `test-green-raw.txt` — exit 0, 287/287
- `typecheck-raw.txt` — exit 0, clean
- `RUN-LOG.md` — every command + exit code
- `SHA256SUMS` — sha256 over the committed blob bytes of the evidence files
  (LF-normalized; excludes `SHA256SUMS` itself). Verify after checkout with
  `git cat-file blob HEAD:<path> | sha256sum`.
