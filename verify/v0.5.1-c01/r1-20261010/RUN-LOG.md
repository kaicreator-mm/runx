# RUN-LOG — C01 / Issue #262 — run r1-20261010

Worker: exclusive Local builder, worktree `runx-i262-c01`, branch `task/v0.5.1-c01-262`.
JIT base: `057aaf162389152f91f13e1a49175a979bce9025` (= `version/v0.5.1` HEAD = INITIAL_VERSION_BASE).
All commands executed inside `C:\xDev\kAiCreator\runx\runx-i262-c01` (Git Bash, Windows).

| # | Command | Exit | Result |
| --- | --- | --- | --- |
| 1 | `git hash-object packages/contracts/src/job.ts packages/contracts/src/index.ts packages/contracts/src/application-api.ts` (at JIT base, tree `d6e8d8b4ae146572a1b316af3623301ed986470c`) | 0 | `dda3a087e70ecf4fdb8e42e0f382031c77150685`, `ef44de5d5852c49714faaa4211f33ba0d3a171fa`, `4f3cdd39322245a659ff95179c6ea07888501884` — job.ts and index.ts match the JIT reference blobs from the issue exactly |
| 2 | `pnpm install --frozen-lockfile` | 0 | deps installed; pnpm-lock.yaml untouched |
| 3 | `pnpm --filter @ecf/contracts test` (tests-first, before any production code) | **1** | FAIL-first proof: `test/job-from-revision.test.ts` fails with `Cannot find module '../src/job-from-revision.ts'`; all 8 legacy files / 240 legacy tests still pass. Raw: `test-fail-first-raw.txt` |
| 4 | `pnpm --filter @ecf/contracts test` (after implementing `src/job-from-revision.ts` + index.ts export slot) | 0 | 9 files / **287 tests passed** (47 new + 240 legacy regression). Raw: `test-green-raw.txt` |
| 5 | `pnpm --filter @ecf/contracts typecheck` | 0 | clean. Raw: `typecheck-raw.txt` |
| 6 | `git diff --exit-code 057aaf1 -- packages/contracts/src/application-api.ts` | 0 | frozen S0 API001 module byte-identical to base |
| 7 | `git diff --exit-code 057aaf1 -- packages/contracts/src/job.ts` | 0 | frozen JobSpec module byte-identical to base |
| 8 | `git hash-object` (working tree, post-implementation): application-api.ts / job.ts / index.ts / job-from-revision.ts / test/job-from-revision.test.ts | 0 | `4f3cdd39…` (unchanged), `dda3a087…` (unchanged), `f9fac8200bd9aa6975107ec6a23f61bb1de266b5` (new, one export line), `55b2a3a2d0713fe41f3b03d67c0e8d0a89b13fc7` (new), `edcba25a3dba1c3e8cecab5c0aa8537149ec38ae` (new) |
| 9 | `git status --porcelain` | 0 | exactly: ` M packages/contracts/src/index.ts`, `?? packages/contracts/src/job-from-revision.ts`, `?? packages/contracts/test/job-from-revision.test.ts` (plus this evidence directory) — no file outside the reserved write set |

## Evidence normalization note

The raw command outputs in this directory were captured by shell redirection and
LF-normalized (`tr -d '\r'`, removes 0x0D bytes only) so that the committed git
blob bytes (autocrlf clean filter stores LF) equal the bytes hashed in
`SHA256SUMS`. No output content was otherwise altered. There is no
secret-like material in any output (test/typecheck output only).

## Not proven (honest negatives)

- No HTTP route, Admin facade, signing/HMAC, nonce/currentness transport, CSRF
  or role machinery is implemented or proven here (that is C02/A02 facade scope).
- No CP Store transaction, `job_revision_bindings` persistence, consumer
  reference creation, JobService/RevisionService wiring or scheduler behavior
  (A03/K01 runtime scope).
- No effective-tenant derivation, published-Revision READY revalidation or OCI
  runtime/digest derivation (CP runtime facts).
- #252 E3 (real end-to-end signed successor admission) remains NOT_RUN; this
  task proves the typed contract layer only.
- Task PASS is not a Release PASS; ST-SEC01 and CJ02 real-environment journeys
  remain NOT_RUN per the frozen DAG.
