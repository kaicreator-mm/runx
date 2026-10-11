# EVIDENCE — C01-P2-01 / Issue #277 — run r1-20261010

Validation/finish of the reserved-own-key fingerprint fix (PR #278 candidate
`325ab287059d8bc1e765a84da7e25087812dff1b`) on a real Windows build host.
The source fix was audited as-is and accepted unchanged; this run adds the
fail-first witness, two supplementary adversarial tests, and the raw evidence
below. CODE_CANDIDATE_ONLY is thereby resolved to LOCAL_VALIDATED.

## Identity

- Repository: `kaicreator-mm/runx`
- Branch: `task/v0.5.1-c01-p2-277` (same PR #278 against `version/v0.5.1`)
- JIT BASE: `ac25a9e42e530f953806841b195e12a071fcfd0f` (tree `2b73d3f3e444ecf1e2970d83ca2a9b51f06bd17a`)
  - CORRECTION (r2, #277 review 5479218190 F-03): this line originally stated
    the base tree as `38ef4a997ea5d0bd8223554f8f634986898f95f3`, which is the
    tree of the source-fix commit `325ab28`, not of the base. Live-verified in
    r2 via `git cat-file -p ac25a9e42e530f953806841b195e12a071fcfd0f^{tree}` /
    `git rev-parse …^{tree}` ⇒ `2b73d3f3e444ecf1e2970d83ca2a9b51f06bd17a`.
- Validated candidate HEAD (source fix): `325ab287059d8bc1e765a84da7e25087812dff1b` (tree `38ef4a997ea5d0bd8223554f8f634986898f95f3` as of source; evidence commit extends the tree only under `packages/contracts/test/` + `verify/`)
- Issue CONTRACT_BLOB `55b2a3a2d0713fe41f3b03d67c0e8d0a89b13fc7` ==
  `git rev-parse ac25a9e:packages/contracts/src/job-from-revision.ts` — confirmed.
- Final evidence-commit HEAD/tree: recorded in the PR body and the terminal
  issue comment (self-referential SHAs would be stale by construction).
- Identity version unchanged: `JOB_FROM_REVISION_IDENTITY_VERSION = 1`,
  contract version `0.5.1-jfr001-r1` — no identity bump for this tightening.

## Regression reproduced on the parent (fail-first witness)

Baseline probe (`baseline-collision-probe.txt`, run at detached
`ac25a9e` + the FINAL test file copied in, deps installed, no source change):

- `parseJobFromRevisionRequest` on own-JSON `execution.env.__proto__`:
  **accepted** (`ok: true`).
- `fp(empty env) == fp(env with own "__proto__")`:
  `7e592a47db4e8413587669f41c7605ea3e2dd4c5099c66391e173063ace53747` — exact
  collision ⇒ same idempotency key replays the wrong JobSpec (#274 comment
  6097663398 mechanism, mechanically reconfirmed).
- Full contracts suite with the final test file on baseline: exit 1,
  **8 failed / 289 passed (297)** — every adversarial denial test fails on the
  unfixed parent (`test-fail-first-raw.txt`); only the cyclic-input and
  valid-identity tests pass there (zod typing already denied those shapes).

## Fixed behavior (same probe, fix applied)

`fixed-denial-probe.txt`:

- `parseJobFromRevisionRequest` on the same hostile wire input: **denied**,
  typed `invalid_request`, before any Zod normalization.
- `fp(empty env)` stays byte-identical to the baseline value
  `7e592a47…53747` ⇒ **all previously valid requests keep their fingerprint
  and identity version** (no accepted-identity migration).

## Audit of the candidate guard (controller-mandated checks)

- The guard is IN the schema boundary, not only the parse helper:
  `JobFromRevisionRequestSchema = rejectUnsafeOwnKeys.pipe(z.object(…).strict())`,
  so direct `JobFromRevisionRequestSchema.parse/safeParse` denies hostile own
  `__proto__`/`constructor`/`prototype` (string AND object variants) —
  proven by the parametrized safeParse assertions.
- Canonical-helper bypass closed: `canonicalJobFromRevisionIntent` re-parses
  the ORIGINAL caller object through the full request schema before any frozen
  building-block parse; `acceptedJobIntentFingerprint` revalidates through the
  guarded `AcceptedJobIntentSchema`. Typed callers cannot smuggle reserved keys
  past either (dedicated negative tests).
- Tree-wide pre-parse walk (`Reflect.ownKeys` + own property descriptors):
  accessor-backed properties fail closed WITHOUT invoking getters (spy
  assertion `calls === 0`); hostile Proxy/malformed objects fail closed via
  try/catch; depth > 64 and symbol own keys fail closed.
- Supplementary adversarial coverage added by this run (both fail-first on
  baseline): own `constructor` on the nested `execution` block itself (the
  non-strict frozen block silently STRIPS unknown keys — same alias class as
  the env record), and the stored-empty-env binding vs same-key adversarial
  env request (#274 collision encoded as a zero-replay assertion at both the
  typed boundary and the bypassing resolver call).
- Cyclic direct JS input: guarded walk stops on the WeakSet and zod typing
  denies it (`invalid_request` at the adapter boundary) — fail closed.

## Frozen-authority verification results

- `packages/contracts/src/application-api.ts`: `git diff --exit-code
  ac25a9e..HEAD -- <path>` exit 0; suite tripwire asserts blob
  `4f3cdd39322245a659ff95179c6ea07888501884` — byte-identical.
- `packages/contracts/src/job.ts`: exit 0; tripwire asserts blob
  `dda3a087e70ecf4fdb8e42e0f382031c77150685` — byte-identical.
- `packages/control-plane/**`: zero diff. Full details:
  `frozen-identity.txt`.

## Test / typecheck status (real build host, Windows, node v24.21.0, pnpm 10.15.1)

- `pnpm --filter @ecf/contracts test` (fix applied): exit 0,
  **297/297 passed** across 9 files (57 in `job-from-revision.test.ts`,
  incl. 10 C01-P2-01 guard tests) — `test-green-raw.txt`.
- Guard-focused verbose run (`-t "C01-P2-01"`): 10 passed / 0 failed —
  `guard-focused-raw.txt`.
- `pnpm --filter @ecf/contracts typecheck`: exit 0 — `typecheck-raw.txt`.
- Workspace gate `tools/task-check.sh` (monorepo `pnpm -r typecheck` + full
  `vitest run`): exit 0, **2103 passed / 86 skipped (2190)** across 138 files
  — `task-check-raw.txt`. This is the impacted-surface regression gate
  available on this branch.

## K01 (#274) impact note

No `packages/control-plane` consumer of `job-from-revision` exists on
`version/v0.5.1` yet (grep count 0 in `frozen-identity.txt`); the K01
Store/Job integration tests live in the separate #274 workset. Per the issue,
#274 remains blocked until this PR merges and must re-run its focused
negatives after rebasing; no K01 code was claimed, touched or merged here.

## Log sanitization

All `*-raw.txt` logs: ANSI escapes stripped; machine-specific absolute paths
masked (`<worktree>`, `<baseline-witness>`, `<user-home>`); content otherwise
verbatim including exit-code lines. Probe scripts were throwaway files under
the respective worktrees; their verbatim stdout is the probe `.txt` evidence.

## Disposition

- LOCAL_VALIDATED=YES. FULL_PACKAGE_TEST=YES (297/297 + 2190/2190 task-check).
- INDEPENDENT_REVIEW=NOT_RUN (must be a NEW exact-HEAD review before any
  Controller merge; #274 stays blocked until then).
- MERGE_AUTHORIZATION=NO (CONTROLLER_ONLY_AFTER_REVIEW).
