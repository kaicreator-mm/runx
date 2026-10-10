# verify/v0.5.1-u01 — Issue #246 (U01) executable falsification evidence

- `REPORT-u01-revision-job-binding.md` — terminal report (`H-U01=FAIL`, case matrix,
  proven/NOT-proven, A-vs-B comparison, recommendation to #244).
- `raw/vitest-u01-fixture-verbose.txt` — raw vitest transcript (18/18 passed) with the exact
  command, runtime versions and branch/commit header.

Fixture under test: `packages/control-plane/test/research-u01-revision-job-binding.test.ts`
on branch `research/v0.5.1-revision-job-binding` (baseline `version/v0.5.1@9c5208f`).

Reproduce:

```bash
cd packages/control-plane
pnpm exec vitest run test/research-u01-revision-job-binding.test.ts --reporter=verbose
```

Research branch only — never merged; CJ02 and #242 release blockers unaffected.
