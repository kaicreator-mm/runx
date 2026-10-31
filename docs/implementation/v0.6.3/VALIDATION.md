# runx v0.6.3 — Validation & Release Matrix R0

Baseline: `main@b9e0c953d9bfd5834315012426fd8e10c21bdd7c` | target: `version/v0.6.3` | tracker: [#631](https://github.com/kaicreator-mm/runx/issues/631).
**DRAFT / NOT FROZEN.** No Product, L2, DAG, Review, Validation, Release, native Task Claim or cloud-effect PASS is implied.

| Gate | Owner | Input/candidate | Observable result | Current state |
|---|---|---|---|---|
| P00 baseline CI | independent CI diagnosis | main `b9e0c953d9bfd5834315012426fd8e10c21bdd7c` | Woodpecker push #121/manual #122 failure root cause and explicit baseline decision | FAIL observed / diagnosis NOT_RUN |
| source concern tests | Task Builder + Woodpecker | exact Task PR HEAD | typecheck+targeted unit, negative tests, no fake E3 | NOT_RUN |
| independent source review | distinct Reviewer | exact PR HEAD, Task Pack and write set | P0/P1/P2 + pass/block, unchanged SHA | NOT_RUN |
| V01 Woodpecker E3 | authorized Cloud/CI Validator | exact integrated SHA, Cell configRevision | 2 real private clone/registry/idle cycles, no leftovers; #635/#636 regression | NOT_RUN |
| V02 MCP E3 | authorized MCP/Cloud Validator | exact integrated SHA, MCP SDK version | real initialize/list/call, image/worker/SSH/release, orphan sweeper, no secrets | NOT_RUN |
| V03 / #637 Tally E3 | authorized Agent/NFS/Cloud Validator | exact integrated SHA, official image digest | real Tally worker A destroyed, B restore local WAL snapshot from Cell NFS, actual resume, crash negative, no leftovers | BLOCKED / NOT_RUN |
| version integration | Controller + independent Reviewer | final exact version SHA and CI | regression matrix, release notes, evidence ledger, no current P0/P1 | NOT_RUN |
| release | Release authority | approved exact version SHA | explicit main/tag/release decision | NOT_RUN |

## Required real-environment proof and costs

Real-cloud tests are never silently enabled by planning. Record exact image/instance/EIP/SG, config revision, test times, provider costs/VM duration, backend/labels, command exit codes, no-public ingress, before/after instance census. Temporary resources zero residual; long-lived registered images/NFS explicitly exempt from deletion.

CI applicability observation on main@b9e0c953: `.woodpecker/v06-release-regression.yaml` selects `push` on `main` and `version/v0.6.2`, plus manual; its in-script branch guard also refuses `version/v0.6.3`. P00 must implement and validate both v0.6.3 branches when legitimately claimed. Pipeline #121/#122 actual failing command remains UNKNOWN without protected host `/tmp/runx-ci-<number>.log`; pipeline website not accessible from this environment. Do not fabricate cause or source PASS.

No GitHub Actions: existing self-hosted Woodpecker only. CI can validate source but never substitute for private Cell routing or paid E3.
