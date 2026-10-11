# U02 RUN-LOG — r4-20261011 (LOCAL R4 rework, session zcode-r4-u02-20261011-mainpar)

Chronological record of the R4 rework run in `runx-i265-r4`
(branch `task/v0.5.1-u02-265`, PR #267, base `version/v0.5.1`). All times are
local wall-clock on 2026-10-11; all command exit codes are recorded verbatim.

## §1 JIT context (before any write)

- Starting HEAD `fec22b41f04a45a25ac117f33c644e28594096cd` — verified ==
  live PR #267 head (the exact head reviewed in #289) and == the head named
  in the LOCAL_R4_CLAIM (issuecomment-6105412365). `git status --porcelain`
  clean at start.
- Review #289 terminal (6105225611): CHANGES_REQUIRED P0=0 P1=1 (F289-01)
  P2=2 (F289-02, F289-03). Controller R4 REWORK admission authorizes this
  single rework on the same issue/PR/write set.

## §2 Dependencies + baseline confirmation (pre-edit)

- `node -v` → v24.21.0; `pnpm install --frozen-lockfile` at worktree root →
  EXIT=0 (pnpm v10.15.1, Done in 10.8s). `git status --porcelain --
  pnpm-lock.yaml` → empty (lockfile unchanged).
- `pnpm --filter @ecf/admin test` at `fec22b4` → **EXIT=0, 207 passed /
  4 skipped (211)**, Test Files 7 passed / 2 skipped (9). Matches the r3
  green baseline exactly; zero pre-existing failures before any R4 edit.

## §3 Fail-first RED (source module untouched)

- New tests appended to `packages/admin/test/console-observations.test.ts`
  ONLY (plus a vocabulary-accurate fixture swap `Succeeded`→`Completed` in
  two existing job-summary fixtures — `Succeeded` is not a real CP job
  state; the frozen machine vocabulary is `Queued/Placing/Acquiring/
  Preparing/Running/Collecting/Completed/Failed/Interrupted/Cancelled`
  (contracts/src/job.ts `JobStateSchema`; admin server.ts line 801). The
  swap is green on the unmodified baseline (no fold existed yet) and keeps
  the U02-K exact-count oracle meaningful after the fold lands.)
- 14 new tests in two describes:
  - F289-01 (9): 7 expected-RED oracles — future observed_at/verified_at
    with NO freshness window must be UNKNOWN on the probe path, provider
    KNOWN-promotion path, generic read path and job-summary path; relative
    real-clock boundary now+60s UNKNOWN / now-60s KNOWN; malformed stamp
    with NO window UNKNOWN on generic and job-summary-empty paths — plus 2
    green guards (fixed far-past stamp no-window stays KNOWN; all-paths
    positive control).
  - F289-02 (5): 4 expected-RED oracles — `by_state["token=U02_CANARY_key"]`
    folds away (canary in NO output key/value, count preserved); missing
    state folds to the bounded bucket instead of a raw `?` key; `by_kind`
    credential-pair KEY redacted; `redactSecretMaterial` never echoes a
    secret-bearing KEY — plus 1 green guard (all ten frozen states produce
    their exact by_state keys).
- Run recorded in `raw/fail-first-red.out.txt` (header carries the source
  HEAD at run time: fec22b4…): **EXIT=1 — 11 failed / 210 passed /
  4 skipped (225 total)**. All 11 FAIL lines are the new F289 oracles
  (7 F289-01 + 4 F289-02); zero pre-existing failures.
- Review-oracle note: the #289 literal oracle (real now 2026-10-11,
  observed 2026-10-12, no window → KNOWN) is expressed in the suite by the
  never-rotting forms: fixed `9999-01-01T00:00:00.000Z` (always future) and
  the relative real-clock boundary (+60s). Both were RED at baseline.

## §4 Implementation (single source file)

All changes confined to `packages/admin/src/ui/console-observations.ts`:

1. F289-01: `timestampTrust()` reordered — a PRESENT stamp is parsed and
   judged BEFORE any freshness short-circuit. Malformed stamps are
   `untrusted` on every path (window or not; previously the
   `freshness == null → "fresh"` short-circuit let malformed AND future
   stamps through when no window was declared). With NO declared window,
   the real wall clock is the remaining fail-closed oracle: `at > Date.now()`
   → `untrusted`. Missing stamps keep their call-site semantics, so an
   authorized no-window current observation may still be KNOWN. With a
   declared window, behavior is unchanged (F284-02 semantics preserved).
2. F289-01: module header "zero timers" claim amended honestly — the single
   environment read is the F289-01 real-clock future oracle, which fires
   only when no caller reference is declared and can only make a verdict
   MORE fail-closed.
3. F289-02: `sanitizeProjectedKey()` — every projected map KEY passes key
   sanitization inside `walkSecrets` at the same output boundary as values:
   a bare standard field name (`api_key`, `ssh_private_key`) survives as a
   key with its value `[REDACTED]` (existing F284-01 expectations intact);
   a key that embeds a value shape (`token=…`, `DB_PASSWORD: …`) drops to
   the fixed bucket `[REDACTED_KEY]`.
4. F289-02: `FROZEN_JOB_STATES` (frozen CP `JobStateSchema` vocabulary,
   mirrored to keep the leaf import-free) + `NON_ENUM_STATE_BUCKET`:
   `projectJobSummary` builds `by_state` keys ONLY from the frozen enum,
   folding any non-enum or missing state into `other` with the COUNT
   preserved — an arbitrary source string can never become an output key.

## §5 GREEN + regression + typecheck

- `pnpm --filter @ecf/admin test` (recorded in `raw/test-green.out.txt`,
  final LF-normalized source bytes): **EXIT=0 — 221 passed / 4 skipped
  (225)**; focused `console-observations.test.ts` 95/95 (81 r3 + 14 r4);
  r3 baseline 207 passed / 4 skipped intact.
- Flake check (controller requirement): three further full-suite runs on
  the same bytes — including one after worktree LF re-normalization — all
  **EXIT=0 with identical tallies**; no port flakes observed.
- `pnpm --filter @ecf/admin typecheck` → EXIT=0; `pnpm -r typecheck`
  (recorded in `raw/typecheck.out.txt`) → **EXIT=0**, every package Done.
- Host EOL note: R4 edits initially introduced CRLF lines into the two
  edited files (committed blobs at HEAD are pure LF; the repo-level
  `.gitattributes` `* -text` covers only `verify/v0.5.1-u02-view/` while
  `packages/` follows `core.autocrlf=true`). Both files were tr-normalized
  to LF in the worktree and the suite/typecheck re-run green on the final
  bytes; `git add` stores pure-LF blobs either way (clean filter).

## §6 F289-03 correction — r1 manifest digest

- Verified at R4: `r1-20261010/raw/fail-first-test.out.txt` committed bytes
  hash to `06234a22c331c0c18b03475fee3d042d0850de6b9132aba122fef205fdeac581`
  (git blob `65b20be3881081891f9afc3dc9ddada4813fb579`), while the r1
  manifest line records `d6cbd47b…` — a value that matches no object in the
  repository. r2 is 5/5, r3 is 5/5.
- History NOT rewritten. The honest correction record is
  `F289-03-CORRECTION.md` in this run; the full r1/r2/r3/r4 committed-bytes
  verification is `COMMITTED-BYTES-VERIFICATION.md`.

## §7 r4 manifest generation + commit/push procedure

- All three r4 raw logs LF-normalized BEFORE hashing (`tr -dc '\r' | wc -c`
  → 0 for all three). Canaries appearing in the logs are the synthetic
  `U02_CANARY_*` fixture strings only; no real credential/tenant material.
- `SHA256SUMS` generated LAST from the final bytes of EVIDENCE.md,
  RUN-LOG.md, F289-03-CORRECTION.md, COMMITTED-BYTES-VERIFICATION.md and the
  three raw logs; it does not include itself.
- Pre-commit: `sha256sum -c SHA256SUMS` over the final worktree bytes → all
  OK, EXIT=0; every staged blob re-hashed via
  `git cat-file blob :<path> | sha256sum` → all OK, EXIT=0.
- Post-commit and post-push: every r4 manifest entry re-hashed from
  `git cat-file blob HEAD:<path>` and
  `git cat-file blob origin/task/v0.5.1-u02-265:<path>`; results published
  in the issue #265 R4 terminal comment together with FINAL HEAD/TREE
  (`git rev-parse HEAD` / `git rev-parse HEAD^{tree}` — not embeddable in
  this committed file).
- Append-only commits on `task/v0.5.1-u02-265`; no force-push, no merge, no
  self-merge, no new PR; `git status` before push contains ONLY the write
  set (source module, test file, `verify/v0.5.1-u02-view/r4-20261011/**`).
