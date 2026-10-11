# RUN-LOG — C01-P2-01 / Issue #277 — run r1-20261010 (2026-10-10, Windows, node v24.21.0, pnpm 10.15.1)

Chronological, sanitized. Paths: `<worktree>` =
`kAiCreator/runx/runx-i277-builder` (worktree on PR branch
`task/v0.5.1-c01-p2-277`); `<baseline-witness>` = detached throwaway worktree
at `ac25a9e42e530f953806841b195e12a071fcfd0f` (created only for the fail-first
witness, never pushed).

1. Claimed #277 (single claimant), created the worktree at PR #278 HEAD:
   `git worktree add -b task/v0.5.1-c01-p2-277 <worktree> origin/task/v0.5.1-c01-p2-277`
   → HEAD `325ab287059d8bc1e765a84da7e25087812dff1b` verified == PR head OID.
2. Installed deps in `<worktree>`: `pnpm install --frozen-lockfile` → exit 0.
3. Audited candidate diff `ac25a9e..325ab28`: source change confined to
   `packages/contracts/src/job-from-revision.ts` (pre-parse reserved-own-key
   guard + re-validation in the canonical projection); test additions under
   the owned test file. No protected path touched.
4. Created `<baseline-witness>` at `ac25a9e` (`git worktree add --detach`),
   copied the FINAL test file in, `pnpm install --frozen-lockfile` → exit 0.
5. Fail-first witness, `<baseline-witness>`:
   `pnpm --filter @ecf/contracts test` → **exit 1, 8 failed / 289 passed (297)**
   — `test-fail-first-raw.txt`. All adversarial denial tests fail on the
   unfixed parent (hostile requests ACCEPTED there).
6. Baseline collision probe (`node --experimental-strip-types`, throwaway
   script): hostile request accepted; `fp(empty) == fp(hostile)` =
   `7e592a47…53747` ⇒ wrong same-key replay — `baseline-collision-probe.txt`.
7. Fixed-side probe in `<worktree>`: hostile request denied with typed
   `invalid_request`; `fp(empty)` byte-identical to baseline —
   `fixed-denial-probe.txt`.
8. Added 2 supplementary adversarial tests (nested execution-block strip path;
   #274 same-key zero-replay assertion). Re-ran fail-first with the final test
   file (step 5 numbers ARE the final-file run).
9. `<worktree>`: `pnpm --filter @ecf/contracts test` → exit 0,
   **297/297 passed** — `test-green-raw.txt`.
10. Guard-focused verbose: `pnpm exec vitest run --project @ecf/contracts -t "C01-P2-01" --reporter=verbose`
    → exit 0, 10 passed — `guard-focused-raw.txt`.
11. `pnpm --filter @ecf/contracts typecheck` → exit 0 — `typecheck-raw.txt`.
12. Frozen-identity checks (`git diff --exit-code ac25a9e..HEAD` on
    `application-api.ts` / `job.ts` / `packages/control-plane/**`, CONTRACT_BLOB
    equality, identity-version grep, K01 consumer grep) — `frozen-identity.txt`.
13. Workspace gate: `tools/task-check.sh` in `<worktree>` → exit 0,
    2103 passed / 86 skipped (2190) — `task-check-raw.txt`.
14. Committed test + evidence in ONE commit on
    `task/v0.5.1-c01-p2-277`, pushed to `origin` (same PR #278; no second PR).
    New HEAD/tree posted in the PR body update comment + terminal issue
    comment; new independent exact-HEAD review requested.
15. Merge: NOT performed (CONTROLLER_ONLY_AFTER_REVIEW). #274 stays blocked.

Sanitization: ANSI stripped; machine paths masked; logs otherwise verbatim.
