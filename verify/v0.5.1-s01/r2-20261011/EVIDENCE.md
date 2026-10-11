# S01 (#275) — F293-01/02/03 rework — LOCAL evidence (r2-20261011)

- SESSION: zcode-s01-r2-20261011-fixpar (LOCAL_REWORK_CLAIM, same PR #292, append-only from e76f6a48d1573ba5e922cc5200250ba0565c6261)
- WORKTREE: C:\xDev\kAiCreator\runx\runx-i275-s01 (clean exclusive)
- BRANCH: task/v0.5.1-s01-275
- BASE: version/v0.5.1@d96f40438f3ff18f3f1a5715020942a806405a34 (unchanged; version/v0.5.1 live at 3b911fbc — NOT rebased, append-only per controller admission 2026-10-11T05:47:09Z)
- PR: #292 (open; HEAD/tree reported in the #275 terminal comment; NO self-merge)

## What this run evidences (scope F293-01, F293-02, F293-03)

1. F293-01 — the shared running-instances feed (`activeLeaseSection`) is now
   tenant-pinned BEFORE render at BOTH remaining feed sites: dashboard `/`
   and `/nodes` (round 1 had pinned /search, /leases, /jobs). The dashboard
   splits its three CP reads into independent fail lanes: a CP outage on the
   lease feed renders an explicit unknown state (`运行中的云实例（未知）` +
   error flash), never a silent 0/empty; /nodes does the same. No foreign
   instance/provider/region/spec/cost metadata and no existence oracle.
   GET /jobs and GET /environments round-1 pins re-verified intact (existing
   suite rows stay green).
2. F293-03 — GET /users and GET /tokens (and the shared tokensPageBody used
   by the mint response) list ONLY the deployment-effective tenant's rows,
   for session AND Bearer principals, any role. Foreign usernames/token
   names never render. The round-1 no-existence-oracle denials on user
   disable/enable/password and token revoke are unchanged (one shared deny
   message for foreign and absent targets).
3. F293-02 — the r1 evidence manifest problem is repaired, see
   ../r1-20261011/DISCREPANCY.md: the five missing raw logs are now committed
   (byte-identical to the already-committed manifest digests), the subtree
   .gitignore re-includes evidence logs, and every r1+r2 manifest entry
   resolves to a real git blob (verified via `git cat-file blob | sha256sum`).

## Fail-first evidence (raw/)

- fail-first-display-feeds.log — the 11 NEW display-feed pin tests run
  against the PRE-FIX source (implementation absent), exit code 1:
  11 failed | 34 passed (45). All 34 pre-existing rows green (round-1 pins
  incl. GET /jobs?tenant=foreign and GET /environments foreign denials).
  HONEST NOTE: of the 11 failures, 10 are the foreign-disclosure/unknown-state
  oracles failing for the intended reason; 1 (GET /users admin) ALSO failed a
  later test-side sub-assertion that mis-handled percent-encoding in the
  Location header — a defect in the test oracle itself, fixed in the test
  only (the disclosure assertions of that same test failed pre-fix for the
  right reason). Implementation was written only AFTER this red run.
- green-security-test.log — same suite with implementation, exit 0:
  45 passed (45).
- green-admin-full.log — full @ecf/admin suite, exit 0:
  185 passed | 4 skipped (189) (= round-1 174+4 plus the 11 new rows).
- green-cli-regression.log — @ecf/cli regression, exit 0:
  77 passed | 1 skipped (78) (CLI not impacted; run as guard).
- typecheck.log — `pnpm -r typecheck`, exit 0 (all packages Done).
- diff-stat.txt — `git diff --stat d96f404 -- packages/`: the `packages/contracts`
  section is ABSENT — frozen S0 API001 schema byte-identical.

## Commands (Windows, Git Bash, node v24.21.0, pnpm 10.15.1)

- red:   cd packages/admin && npx vitest run test/security-tenant-scope.test.ts   (pre-fix source)  -> EXIT_CODE=1
- green: cd packages/admin && npx vitest run test/security-tenant-scope.test.ts                     -> EXIT_CODE=0
- green: cd packages/admin && npx vitest run                                                        -> EXIT_CODE=0
- green: cd packages/cli    && npx vitest run                                                       -> EXIT_CODE=0
- green: pnpm -r typecheck                                                                          -> EXIT_CODE=0

## Manifest rule

SHA256SUMS digests are computed over GIT BLOB bytes (under `* -text` the
worktree bytes are stored verbatim), re-verified post-commit with
`git cat-file blob "$(git rev-parse <commit>:<path>)" | sha256sum`.

## Local validation statement

All tests/typecheck above ran locally on Windows (Git Bash, node v24.21.0).
This is LOCAL_VALIDATED evidence only — it does NOT claim real ST-SEC01,
CJ02, Hidden or Release gates, and takes no W01 central server ownership.
