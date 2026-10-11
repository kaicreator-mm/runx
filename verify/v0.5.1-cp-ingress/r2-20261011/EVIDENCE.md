# D01 (#276) — LOCAL rework evidence (r2-20261011)

- SESSION: zcode-d01-r2-20261011-fixpar (sole LOCAL_REWORK_CLAIMANT; claim issuecomment-6106078663)
- WORKTREE: runx-i276-d01 | BRANCH: task/v0.5.1-d01-276 (SAME PR #291, APPEND_ONLY)
- PRED_HEAD: 6e43834f79e0ed323ef3e6d748862d2fbd9d49a1 (rework started here)
- BASE: version/v0.5.1@d96f40438f3ff18f3f1a5715020942a806405a34
- LIVE_VERSION at claim: version/v0.5.1@3b911fbc4d669532b22e971b1bedad5316338918 (K01 merged; NO rebase performed)
- ADMISSION: CONTROLLER EXACT-HEAD RENEWED FIX ADMISSION on #276 (2026-10-11T05:47:54Z)
- REVIEW FIXED: #294 CHANGES_REQUIRED — P1-1, P2-1, P2-2
- MERGE: NOT_PERFORMED (CONTROLLER_ONLY; NO self-merge, NO force-push)

## Write set (unchanged from r1)

- packages/cli/src/private-cp-profile.ts — fail-closed behavior fixes (below)
- packages/cli/test/private-cp-profile.test.ts — +8 dedicated tests (37 total)
- verify/v0.5.1-cp-ingress/r2-20261011/** — this evidence

NOT touched: packages/cli/src/config.ts, compose.ts, commands/admin.ts, any
packages/control-plane/src/*.ts (W01/T01 territory preserved).

## Behavior changes (review #294)

P1 — contradictory bind/exposure fails closed:
- A measured/operator-declared PUBLIC bind (e.g. 203.0.113.10) declared with
  exposure=private-network is now a contradiction: BLOCKED with
  EXPOSURE_CONTRADICTION (blocker), oracle withheld. Previously QUALIFIED.
- EVERY non-loopback bind (private | wildcard | public | hostname) now requires
  a satisfying external-deny ingress fact to qualify (needsIngressFact was
  private|wildcard only; public binds previously skipped the check entirely).
- IPv4-mapped IPv6 literals (::ffff:a.b.c.d) are normalized to their embedded
  IPv4 before classification: ::ffff:10.0.0.1 -> private (qualifies only WITH
  an external-deny fact, like any private bind); ::ffff:203.0.113.10 -> public
  (fails closed exactly like its embedded IPv4). Malformed mapped tails
  (octet > 255) fall through to public (fail closed). The previously
  unreachable spellings ::ffff:127.* / ::ffff:0.0.0.0 are now handled by the
  same normalization instead of special-case prefixes.

P2-1 — unclassifiable hostname hostIp:
- A container-published-port fact whose hostIp is a hostname (e.g.
  docker-host.example.internal) is rejected: new disqualifier
  CONTAINER_PORT_HOST_UNCLASSIFIABLE -> NOT_QUALIFIED; it never satisfies the
  ingress requirement. Previously QUALIFIED (hostname assumed non-public).
  Only loopback/private IP literals (incl. mapped normalization) can
  demonstrate denial; a hostname is never assumed private.

P2-2 — honest test count (discrepancy note):
- r1 evidence (EVIDENCE.md r1-20261011 and the #276 r1 terminal) claimed 30
  dedicated tests; the independent reviewer natively counted 29. The claim was
  wrong by one. This rework adds 8 dedicated tests (7 of them verified
  fail-first), so the r2 dedicated count is EXACTLY 37, as printed by the test
  runner in raw/green-focus.log ("Tests 37 passed (37)") and consistent with
  the package total (114 passed | 1 skipped = 107 + 8 - 1 skip constant).
  r1 files are left byte-identical so r1/SHA256SUMS stays verifiable; this
  note is the correction of record.

## Fail-first sequence (raw logs in raw/)

1. raw/fail-first-test.log — the 8 new tests written and run BEFORE the
   behavior changes: focused file `pnpm vitest run test/private-cp-profile.test.ts`
   -> 7 failed | 30 passed (37), EXIT_CODE=1. The 7 failures are exactly the
   review findings: public bind + private exposure QUALIFIED (P1), public bind
   + firewall QUALIFIED (P1), mapped public bind QUALIFIED (P1), mapped
   private bind without firewall QUALIFIED (P1), hostname hostIp QUALIFIED
   (P2-1), mapped-private hostIp publication fact rejected (P1 normalization),
   ::ffff:10.0.0.1 classified public (P1 normalization). The 8th (mapped
   private bind + firewall positive) passed pre-impl for the wrong reason and
   is kept as the regression guard pinning normalization.
2. Behavior changes implemented in private-cp-profile.ts.
3. raw/green-focus.log — focused file: 37 passed (37), EXIT_CODE=0.
4. raw/green-test.log — full CLI suite `pnpm test` (vitest run --project
   @ecf/cli): 11 files, 114 passed | 1 skipped (115), EXIT_CODE=0.
   All r1 negatives/positives preserved (loopback default, trusted
   admin/worker positives, one-active-process, nonce durability, unsafe public
   profile, missing firewall facts, unknown proxy/token, canary no-leak).
5. raw/typecheck.log — `pnpm -r typecheck` (repo-wide): EXIT_CODE=0.
   Honesty note: the first typecheck run after the initial implementation
   failed with TS2532/TS2345 (strict noUncheckedIndexedAccess) on the
   mapped-IPv4 guard in classifyListenHost; fixed (mapped?.[1] with undefined
   check) and re-run clean. No other package affected.

## r1 integrity re-check

All 4 entries of verify/v0.5.1-cp-ingress/r1-20261011/SHA256SUMS re-verified
against git blob bytes at HEAD 6e43834f79e0ed323ef3e6d748862d2fbd9d49a1 via
`git cat-file blob "$(git rev-parse HEAD:<path>)" | sha256sum` — ALL MATCH,
no corrections required. r2 SHA256SUMS below follows the same rule and was
re-verified against git blobs at the final rework HEAD after commit.

## Probe safety

No cloud, no external network, no IO beyond local test runs: the validator is
a pure function; probe/validation runs are passive and emit only fixed
guidance text and finding codes. Secret canary tests (free-text fields never
echoed into verdict JSON/summary) remain green in the suite. No external
download / registry push / cost / restart / prune.

## Not claimed

Real external-host network denial proof is Q01 (W4) scope: NOT_RUN. This is
declaration-level validation only; nothing here is an ST-SEC01 PASS.
