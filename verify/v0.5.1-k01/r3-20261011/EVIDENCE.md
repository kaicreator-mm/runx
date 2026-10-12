# LOCAL R3 evidence — K01 T26 conversion to real green (#274, SAME PR #279)

```ini
TASK=K01
ISSUE=#274
PR=#279 (SAME branch task/v0.5.1-k01-274, append-only; NO force push, NO self-merge)
SESSION=zcode-r3-k01-20261011-mainpar (LOCAL_R3_CLAIM issuecomment-6105411979)
PR_HEAD_AT_START=d5dd92b1f1c8a1d6899bcce9bf47a4432914237e (verified == live PR #279 head at claim)
VERSION_BASE_MERGED=version/v0.5.1@d96f40438f3ff18f3f1a5715020942a806405a34 (C01 corrective #278 merged)
MERGE=bbbe16f8ad1376b96c3be1ad5fe5701664061b80 (append-only merge of origin/version/v0.5.1, zero conflicts)
WRITE_SET=packages/control-plane/src/store/sqlite.ts; packages/control-plane/src/store/schema.ts; packages/control-plane/src/jobs.ts; packages/control-plane/test/jobs-revision-binding.test.ts; verify/v0.5.1-k01/**
ACTUAL_CHANGED_PATHS=packages/control-plane/test/jobs-revision-binding.test.ts (T26 conversion); verify/v0.5.1-k01/r3-20261011/** (sqlite.ts, schema.ts, jobs.ts, pnpm-lock.yaml, contracts/** all untouched)
```

## What this round does

Controller FINAL LOCAL INTEGRATION ADMISSION (issuecomment on #274): C01 corrective
#278 merged at d96f404 -> ONE final Local R3 pass must merge the version branch into
the task branch append-only and convert the K01-T26 `it.fails` merge gate into a
GENUINELY PASSING negative, preserving every F280-01/02/03 invariant and all prior
positives. No self-merge; fresh independent exact-head review then Controller merge.

## Red -> green proof (T26)

1. RED (raw/red-t26-baseline.txt, EXIT=1): on the merged baseline (C01 fixed
   contract present, K01 test still `it.fails`), T26 turns RED exactly as designed:
   `Error: Expect test to fail` — the oracle body now PASSES because
   `parseJobFromRevisionRequest` typed-rejects the own `__proto__` env key.
   1 failed | 31 passed (32). Baseline full CP (raw/baseline-cp-full.txt, EXIT=1):
   592 passed / 1 failed (T26 only) / 32 skipped — merge introduced no regression.
2. CONVERSION (single test file edit): S7 rewritten from the executable BLOCKED
   marker into two real negatives on the merged contract —
   - K01-T26: same-key abuse matrix (own `__proto__` env key string+object,
     `constructor`, `prototype`, sparse `execution.command`, unknown top-level
     `tenant` and `isAdmin`) — every variant typed-rejected `invalid_request` at the
     contract boundary, clean wire still parses (no over-rejection), and DENY BEFORE
     EFFECTS is asserted: Job/binding/ref counts unchanged (1/1/1), clean replay
     still created=false SAME job_id. No silent drop, never a wrong created=false
     replay (the original P2-C01-01 escape).
   - K01-T26b (new): defense in depth — an abusive object smuggled past the TS type
     straight into `SqliteStore.claimJobWithReference` throws BEFORE the
     BEGIN IMMEDIATE opens (`canonicalJobFromRevisionIntent` re-projection),
     zero rows touched, clean replay intact.
3. GREEN (raw/green-k01-suite.txt, EXIT=0, verbose): 33 passed (T26 + T26b green,
   all 31 prior K01 positives unchanged).

## Regression preservation (all raw, all EXIT=0)

```ini
K01_SUITE=33 passed / 0 failed (raw/green-k01-suite.txt) — F280-01 T27/T28/T29, F280-02 T30, F280-03 T31, lifecycle guard T32, old-DB additive reopen + rollback, tenant/revision/version identity, no nested transactions (T25), legacy raw Job API (T24) all still green
CP_FULL=594 passed / 0 failed / 32 skipped (raw/green-cp-full.txt) — r2 green 592 + T26 conversion + T26b
CONTRACTS=314 passed / 0 failed (raw/contracts-regression.txt) — read-only regression (287 at r2 + 27 landed by C01 corrective #278)
TYPECHECK=pnpm -r typecheck EXIT=0 (raw/typecheck.txt)
WORKSPACE_GATE=tools/task-check.sh EXIT=0: lint skipped (undefined), typecheck OK, full workspace vitest 2172 passed / 87 skipped / 0 failed (raw/task-check.txt)
```

## Notes

- A full-workspace vitest run rewrote `packages/network/test/__snapshots__/gateway-config.test.ts.snap`
  line endings (content-identical); restored via `git checkout` — final tree contains
  only write-set paths.
- `verify/v0.5.1-k01/r3-20261011/.gitattributes` (`* -text`) pins byte fidelity for
  this evidence dir under core.autocrlf=true (lesson from C01 review #287 F-05;
  keeps committed blobs == working bytes so SHA256SUMS stay verifiable).
- SHA256SUMS is generated AFTER the final commit, from the COMMITTED Git blob bytes
  (`git cat-file blob HEAD:<path> | sha256sum`, self-excluding), then amended in —
  every digest pins the exact committed bytes of this round.
- NOT_RUN: real host E3 ST-SEC01, CJ02, hidden validation, Release (never claimable
  from W1 tests). NO self-merge; requesting fresh independent exact-HEAD review.
