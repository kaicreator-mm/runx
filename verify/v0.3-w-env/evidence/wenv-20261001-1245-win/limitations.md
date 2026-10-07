# Limitations / honest boundaries

- Local deterministic Windows evidence only. No real Woodpecker 3.18.1
  server/agent journey, no elastic cloud runtime, no pool node execution is
  claimed by this bundle — the behavioral claims are the source-level
  admission rejection + renderer structure proven by the unit tests.
- One full-suite invocation in this bundle's commands.tsv exited 0
  (73/73 files). An earlier unrecorded invocation on the same tree hit the
  already-registered D003 store-single-active T08 fail-closed timing flake
  (#92 P3 backlog); it is unrelated to the W-ENV write set and passed on the
  recorded rerun.
- The vitest run rewrites one gateway-config snapshot with CRLF churn on
  Windows; content is identical (--ignore-cr-at-eol empty) and the file was
  restored before committing evidence.
- No #79 docs and no #80 auth/RBAC scope; no N002/I001 absorption.
