# U02 RUN-LOG — r3-20261011 (LOCAL R3 rescue, session zcode-r3-u02-20261011)

Chronological record of the R3 rescue run on `runx-i265-r3`
(branch `task/v0.5.1-u02-265`, PR #267, base `version/v0.5.1`). All times are
local wall-clock on 2026-10-11; all command exit codes are recorded verbatim.

## §1 JIT live recheck (before any write)

- `gh pr view 267 --repo kaicreator-mm/runx --json headRefOid --jq .headRefOid`
  → `83007ed29165625e49aa34ab064f11b83a631371` == expected HEAD.
- `git rev-parse HEAD` in `runx-i265-r3` → `83007ed29165625e49aa34ab064f11b83a631371`;
  branch `task/v0.5.1-u02-265`; `git status --porcelain` clean.
- `git rev-parse 83007ed^{tree}` → `33125330ec5c0951d7fbeb4932c93b15dd6c50ea`
  (== tree recorded by the #284 reviewer for this head).
- Issue #265 comments: last comment is CONTROLLER JIT R3 RESCUE ADMISSION
  (6100050783); no other R3_CLAIM after it (full comment list enumerated by id
  and timestamp).
- Review #284 + formal PR review 5479908770 fetched in full; findings mapped.

## §2 R3_CLAIM

- Posted BEFORE any code change:
  https://github.com/kaicreator-mm/runx/issues/265#issuecomment-6100405236
  (ini style; LIVE_HEAD_AT_CLAIM, JIT_VERSION_BASE, exclusive SESSION,
  WRITE_SET, SOURCE_REVIEW=#284, NO_SELF_MERGE=YES).
- The claim comment also documents the independent blob-level confirmation of
  the F284-03 manifest discrepancy made before the claim.

## §3 Dependencies

- `node -v` → v24.21.0 (no fnm switch needed).
- `pnpm install --frozen-lockfile` at worktree root → EXIT=0 (`Done in 10.2s
  using pnpm v10.15.1`).
- `git status --porcelain -- pnpm-lock.yaml` → empty (lockfile unchanged).

## §4 Baseline confirmation (pre-edit)

- `pnpm --filter @ecf/admin test` → EXIT=0, **186 passed / 4 skipped (190)**,
  Test Files 7 passed / 2 skipped (9). Matches the r2 green baseline exactly;
  zero pre-existing failures before any R3 edit.

## §5 Fail-first RED (source module untouched)

- New tests appended to `packages/admin/test/console-observations.test.ts`
  only: 21 tests total — 17 expected-RED oracles (F284-01 x6, F284-02 x10,
  F284-04 contract oracle x1) + 4 green-before guards (2 ownerless probes,
  1 weak-criterion retention guard, 1 all-paths positive control). The
  F284-04 contract oracle uses a DYNAMIC import so a missing export fails
  only that one test instead of breaking the whole file's static imports.
- Run recorded in `raw/fail-first-red.out.txt` (header carries the source
  HEAD at run time: 83007ed…):
  **EXIT=1 — 17 failed / 190 passed / 4 skipped (211 total)**.
- All 17 failures are the new F284 oracles; zero pre-existing failures
  (verified by filtering the FAIL lines: 17 total, 1 F284-04, 16 F284-01/02,
  0 non-F284).

## §6 Implementation (single source file)

All changes confined to `packages/admin/src/ui/console-observations.ts`:

1. F284-01: deleted the `ERR_[A-Z0-9_]{3,30}` wildcard arm — taxonomy is a
   strictly finite allow-list, unknown names collapse to `transport_error`.
2. F284-01: `redactCredentialMaterial` hardened (bare Bearer, separator-free
   credential keywords, containment key=value incl. env-style keys, with
   token-shape guards to protect prose).
3. F284-01: `walkSecrets` scrubs string leaves (values under non-secret keys).
4. F284-01: `observation()` is now THE single output boundary — object_id,
   owner_domain, detail, provenance source/tenant/observed_at and value
   string leaves all scrubbed there; provider UNKNOWN-with-config-facts path
   routed through it via a new `keepValue` option; redundant call-site
   `redactSecretMaterial` calls removed (boundary is authoritative).
5. F284-02: `timestampTrust()` (fresh/stale/untrusted) replaces
   `isObservedAtStale()` on all paths; untrusted = malformed / non-finite /
   future (no clock-skew allowance) / invalid window → fail closed to
   UNKNOWN on probe, provider, generic-read and empty-read paths.
6. F284-02: `isParseableTimestamp()` gate at the probe and provider
   KNOWN-promotion sites (parse validity required even without a window).
7. F284-04: `REUSE_OWNER_PROVENANCE_W01_GATE` contract export + weak-criterion
   wording on `ReuseSourceProjectionInput` fields, `projectReuseSource`
   docblock and the in-function gate comment. W01 code NOT touched.

## §7 GREEN + typecheck

- `pnpm --filter @ecf/admin test` (recorded in `raw/test-green.out.txt`):
  **EXIT=0 — 207 passed / 4 skipped (211 total)**; focused file
  `console-observations.test.ts` 81/81 (37 r1 + 23 r2 + 21 r3); baseline 186
  passed / 4 skipped intact.
- `pnpm --filter @ecf/admin typecheck` (recorded in `raw/typecheck.out.txt`):
  **EXIT=0** (tsc --noEmit, first attempt).

## §8 F284-03 correction — r2 manifest, verified against committed blob bytes

- Correction applied: the `raw/fail-first-red.out.txt` line in
  `verify/v0.5.1-u02-view/r2-20261010/SHA256SUMS` changed
  from `7b086e6e4fb5e9fcb3f9964fae95ef9e2c952bf83109650e2aee90a072a8dd15`
  (wrong) to `e8b6c6cbab3f682089e570877912fcd160bb54bf0dbbd38c1a5d25cdcbee9083`
  (recomputed from the exact committed blob). r2 log bytes untouched.
- Host note: `core.autocrlf=true` means a Windows worktree checkout holds
  CRLF bytes that differ from the LF blobs, so worktree `sha256sum -c` is
  NOT a valid comparison for the r2 files. Authoritative check performed on
  exact committed bytes extracted via `git cat-file blob HEAD:<path>`:
  `sha256sum -c SHA256SUMS` over the five extracted files →
  `EVIDENCE.md: OK / RUN-LOG.md: OK / raw/fail-first-red.out.txt: OK /
  raw/test-green.out.txt: OK / raw/typecheck.out.txt: OK`,
  **EXIT=0 (5/5 OK)**.
- `verify/v0.5.1-u02-view/.gitattributes` added with `* -text` so future
  fresh checkouts preserve LF bytes and manifests verify directly from the
  worktree as well.

## §9 r3 manifest generation

- All three r3 raw logs LF-normalized BEFORE hashing (the run shells had
  appended a few CRLF lines; `tr -dc '\r' | wc -c` → 0 for all three after
  normalization). Canaries in the logs are synthetic `U02_CANARY_*` only.
- Final source/test blob SHAs (also recorded in EVIDENCE.md):
  - `f70674ae181cbf76fdd1a02bf0e49b751890bfba` packages/admin/src/ui/console-observations.ts
  - `ae3843f9a4f588a5b544a6bb723aad85089ac209` packages/admin/test/console-observations.test.ts
- `SHA256SUMS` generated LAST from the final bytes of EVIDENCE.md, RUN-LOG.md
  and the three raw logs; it does not include itself.
- Pre-commit verification: `sha256sum -c SHA256SUMS` over the final worktree
  bytes (LF, byte-identical to the staged blobs under `* -text`) → all OK,
  EXIT=0; and every staged index blob re-hashed via
  `git cat-file blob :<path> | sha256sum` → all OK, EXIT=0. (Outputs are
  echoed in the R3 terminal comment.)

## §10 Commit / push verification procedure

- Append-only commits on `task/v0.5.1-u02-265`; no force-push, no merge, no
  self-merge; worktree preserved (not reclaimed).
- Post-commit: every r3 manifest entry re-hashed from
  `git cat-file blob HEAD:<path>` and compared — results published in the
  issue #265 R3 terminal comment.
- Post-push: `git fetch origin task/v0.5.1-u02-265` then every entry
  re-hashed from `git cat-file blob origin/task/v0.5.1-u02-265:<path>` —
  results published in the same terminal comment.
- FINAL HEAD/TREE (not embeddable in this committed file) are published in
  the R3 terminal comment: `git rev-parse HEAD` / `git rev-parse HEAD^{tree}`.
