# verify/v0.5.1-u03 — Issue #253 E2 evidence (U03 atomic Revision–Job–reference)

Research evidence for `H-U03` on branch `research/v0.5.1-atomic-job-revision-claim`
(ISOLATED_EXECUTABLE_RESEARCH_NOT_PRODUCTION; branch is forbidden to merge).

- `REPORT-u03-atomic-job-revision-claim.md` — terminal report: scenario/actual
  matrix, real-vs-fake, verdict, proven/NOT-proven, candidate interface shape.
- `raw/vitest-u03-fixture-verbose.txt` — verbose vitest transcript of
  `packages/control-plane/test/research-u03-atomic-job-binding.test.ts`
  (29/29 passed) against real `RuntimeRevisionService` + real `SqliteStore`
  (`node:sqlite`) + real `JobService`.
- `raw/vitest-cp-regression-full.txt` — full control-plane regression
  (`vitest run --project @ecf/control-plane`): 590 passed / 32 skipped, 0 failed.
- `raw/tsc-control-plane.txt`, `raw/tsc-workspace-root.txt` — typecheck outputs (exit 0).
- `raw/versions.txt` — exact tool versions.
- `SHA256SUMS` — sha256 over the committed evidence file bytes; blob SHAs are
  recorded in the terminal report (exact git blob ids).

Baseline: `version/v0.5.1@eecb1d7229d7be6308ca165f1468ec8adebbb48c`
(main `d0e4dc6aa364b75a2ca9c87c5ec1b204a07fe2d6` untouched; PR #245 and the
version branch read-only).
