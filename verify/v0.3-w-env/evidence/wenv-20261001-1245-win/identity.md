# W-ENV (#96) validation evidence — Windows build host

- code head (gates ran at): 82af74cc8051a2618a66bf180774003a08fd530e
- code tree: 1b5b3e66c9b75dd47a4cf90a1d15e5db03bea180
- branch: task/v0.3-W-ENV-reserved-env (base version/v0.3.0 @ 5234b2d5c398f19ad727304bdbcc907a28be22a4)
- tracked-tree dirty files at gate time: 0 (EOL-only churn on
  packages/network/test/__snapshots__/gateway-config.test.ts.snap caused by
  the vitest run was content-identical per git diff --ignore-cr-at-eol and
  restored before this evidence commit; see limitations.md)
- host: Windows (Git Bash), pnpm 10.15.1, node 24+
- run id: wenv-20261001-1245-win
- gates (see commands.tsv + raw logs, all exit 0):
  pnpm install --frozen-lockfile; pnpm typecheck (workspace);
  pnpm --filter @ecf/control-plane test; pnpm --filter @ecf/woodpecker test;
  pnpm test (full: 73 files PASS)
