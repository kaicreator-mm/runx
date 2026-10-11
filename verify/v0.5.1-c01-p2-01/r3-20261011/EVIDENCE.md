# LOCAL R3 evidence — C01-P2-01 corrective round 3 (#277, review #287)

```ini
TASK=C01FIX
ISSUE=#277
PR=#278
BRANCH=task/v0.5.1-c01-p2-277
SESSION=zcode-r3-c01fix-20261011 (RESUMED after worker inactivity timeout; claim unchanged, no second R3_CLAIM posted)
PREV_HEAD=6ee2a9755d4cb00f33487480674145866b39eab2 (PR #278 head verified == worktree HEAD at resume; final NEW_HEAD/NEW_TREE posted in the #277 LOCAL R3 TERMINAL comment)
JIT_VERSION_BASE=version/v0.5.1@ac25a9e42e530f953806841b195e12a071fcfd0f
SOURCE_REVIEW=#287 (F-04, F-05, F-06, P2)
WRITE_SET=packages/contracts/src/job-from-revision.ts; packages/contracts/test/job-from-revision.test.ts; verify/v0.5.1-c01-p2-01/**
```

## Continuity note

The prior R3 worker posted the R3_CLAIM (SESSION=zcode-r3-c01fix-20261011,
LIVE_HEAD_AT_CLAIM=6ee2a9755d4cb00f33487480674145866b39eab2) and only prepared the
vitest `vi` import in the test file before an inactivity timeout. This session resumed
under the SAME session id from that breakpoint: claim reused verbatim (no duplicate
claim), JIT re-verified `gh pr view 278 headRefOid == worktree rev-parse HEAD ==
6ee2a97...`, issue #277 had no newer controller instruction and no interleaved claim
after the R3_CLAIM. All fail-first runs below were executed on the UNFIXED source
HEAD 6ee2a97 (only the `vi` import was present in the worktree test file at resume).

## Finding → fix → proof mapping

### F-04 (P1) — trailing sparse arrays compacted into dense aliases

- Bug: `snapshotWireArray` ignored the wire `length`; `execution.command=['echo', ,]`
  (length 2, own index keys only `0`) was projected to dense `['echo']` and parsed,
  hashed and replayed exactly like the clean one-key command.
- Fix (src/job-from-revision.ts, pre-parse, before Zod): the array `length` is read
  from its own property descriptor (get traps stay unconsulted, F-02 preserved) and
  must be a plain non-negative safe integer; every own index must be `< length`; and
  own-index count must equal `length` — any hole => `WireShapeError` => typed
  `invalid_request`. Recursive: applies to every array at every depth (command,
  compute.regions/capabilities/billing, network.allowlist, arrays under later-stripped
  unknown keys).
- Fail-first (raw/test-fail-first-raw.txt, source HEAD 6ee2a97, EXIT=1):
  - `× denies a trailing sparse execution.command ...` (13ms)
  - `× denies sparse holes at every position and in every array-bearing field` (4ms)
  4 failed | 23 passed | 287 skipped (314).
- Green (raw/guard-focused-raw.txt + raw/test-green-raw.txt): all pass; dense arrays
  (incl. empty) keep identity; dense arrays with explicit `undefined` elements are
  still preserved by the snapshot and rejected by the frozen element schema (typed).

### F-06 (P1) — shared-DAG exponential assert/freeze rewalk

- Bug: snapshot construction was memoized, but `assertPlainWireSnapshot` and
  `deepFreezeWireSnapshot` re-walked every shared node once per logical occurrence
  (review #287 measured ~577ms revalidation + ~110ms freeze at only 2^20 occurrences).
- Fix: both walks carry a `WeakSet` seen-set (one validation/freeze per UNIQUE node,
  near-linear; seen set doubles as cycle guard). The depth check runs BEFORE the
  seen check in the assert walk, so the depth<=64 semantics are exactly preserved.
- Fail-first oracles — NO exponential input ever executed; sizes chosen so the unfixed
  guard finishes measurably and the fixed one is linear:
  - `Object.freeze` call spy, fanout-2 / depth-18 shared DAG under `execution.env`:
    unfixed = 524291 freeze calls (raw/test-fail-first-raw.txt: "expected 524291 to be
    less than 500"); fixed = <500 (one per unique node).
  - End-to-end wall clock, fanout-2 / depth-22 (~2^23 logical visits):
    unfixed = 1685.0082ms > 1500ms bound; fixed = milliseconds (subset file time 88ms
    for all 27 guard tests).
- Legal-input identity non-regression: shared sub-objects inside one valid request
  keep the exact clean fingerprint (r3 pin test).

### F-05 (P1) — evidence manifests did not match committed bytes

- Independently reproduced at resume (before any change), via
  `git cat-file blob HEAD:verify/.../<file> | sha256sum` vs the committed manifests:
  r1-20261010 = 0/10 match, r2-20261010 = 6/8 match (failures: frozen-identity.txt,
  test-fail-first-raw.txt) — exactly review #287's numbers.
- Root cause: r1 digests hashed CRLF-transformed working-tree views (core.autocrlf=true,
  no .gitattributes); the two failing r2 entries were additionally stale (matched
  neither the committed blob nor the CRLF view).
- Correction: BOTH SHA256SUMS recomputed from Git committed blob bytes only; header
  comments state the recompute command and reason. Log files were NEVER regenerated —
  only the two manifest files changed. Added
  `verify/v0.5.1-c01-p2-01/.gitattributes` (`* -text`) and re-aligned the r1/r2
  working-tree files to their committed (LF) bytes so worktree views are byte-identical
  to committed blobs; committed r1/r2 blobs are untouched (no log byte changed).
- Result (verified independently after regeneration): r1 10/10, r2 8/8 against
  committed blobs AND via `sha256sum -c` on the LF-aligned worktree.

### P2 (bounded) — unknown-key strip semantics clarified

- Clarified without touching frozen S0 (comments + focused pin tests only):
  - The frozen building-block schemas (compute/execution/network/storage) are
    deliberately non-strict: unknown keys nested INSIDE them are stripped after the
    pre-parse guard, so a junk-only block is canonically the omitted block (same
    fingerprint) while a junk+known block keeps the known field's semantics;
    top-level unknown keys stay strictly rejected.
  - The wire guard runs BEFORE the strip: reserved own keys and sparse arrays under
    a later-stripped unknown key are still typed `invalid_request` and can never ride
    the strip path into a clean fingerprint.

## Verification results (post-fix, worktree on top of 6ee2a97)

```ini
FAIL_FIRST=-t "C01-P2-01" at source HEAD 6ee2a97: EXIT=1, 4 failed / 23 passed (287 skipped); failures = 2x F-04 alias denial + 2x F-06 linear-resource oracle
GUARD_SUBSET=-t "C01-P2-01": EXIT=0, 27 passed (19 pre-existing + 8 new)
FULL_SUITE=pnpm --filter @ecf/contracts test: EXIT=0, 314/314 passed (r2 baseline 306 + 8 new tests, only-increase honored)
TYPECHECK=pnpm --filter @ecf/contracts typecheck: EXIT=0
IDENTITY_PRESERVED=YES: r2 pin fingerprint 7e592a47db4e8413587669f41c7605ea3e2dd4c5099c66391e173063ace53747 byte-identical post-fix (raw/frozen-identity-raw.txt EXIT_PIN=0); JOB_FROM_REVISION_IDENTITY_VERSION=1 untouched
FROZEN_VERIFIED=packages/contracts/src/application-api.ts + job.ts zero-diff vs 6ee2a97 (byte-freeze tripwires EXIT_BYTE_IDENTITY=0); packages/control-plane/** zero-diff; pnpm-lock.yaml zero-diff
CHANGED_PATHS=packages/contracts/src/job-from-revision.ts; packages/contracts/test/job-from-revision.test.ts; verify/v0.5.1-c01-p2-01/** (.gitattributes, r1/r2 SHA256SUMS correction, r3-20261011/)
MERGE=NOT_PERFORMED (requesting fresh independent exact-head review; Controller-only)
NOT_RUN=ST-SEC01; CJ02 real E3; hidden validation; Release
```

## Raw log index (this dir)

- `raw/test-fail-first-raw.txt` — unfixed HEAD 6ee2a97, guard subset, 4 failed / 23 passed, EXIT=1.
- `raw/guard-focused-raw.txt` — post-fix guard subset, 27 passed, EXIT=0.
- `raw/test-green-raw.txt` — post-fix full contracts suite, 314/314, EXIT=0.
- `raw/typecheck-raw.txt` — post-fix tsc --noEmit, EXIT=0.
- `raw/frozen-identity-raw.txt` — post-fix frozen-S0 byte tripwires + fingerprint pin, EXIT=0.

SHA256SUMS (committed-byte digests, self-excluding) pins every file in this dir;
after push, digests were re-verified against the origin blobs fetched from
https://github.com/kaicreator-mm/runx.git (not the local mirror).
