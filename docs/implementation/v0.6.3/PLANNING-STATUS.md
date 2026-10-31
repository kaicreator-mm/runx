# runx v0.6.3 — Planning Status / Controller Actions R0

Baseline: `main@b9e0c953d9bfd5834315012426fd8e10c21bdd7c` | target: `version/v0.6.3` | tracker: [#631](https://github.com/kaicreator-mm/runx/issues/631).
**DRAFT / NOT FROZEN.** No Product, L2, DAG, Review, Validation, Release, native Task Claim or cloud-effect PASS is implied.

## Current readback

- main exact: `b9e0c953d9bfd5834315012426fd8e10c21bdd7c`; integration branch `version/v0.6.3` created at same SHA; planning branch `planning/v0.6.3-l2-dag-r0` created at same SHA.
- Product tracker #631 (amended), scoped products #632 MCP, #633 Agent, #634 image, #635 Admin P1, #636 lease P1; independent E3 #637 BLOCKED.
- Current project ADS pin: 4.14.0; latest standards source read: 4.18.0 `326aaf5b0188b53cb0ed5c38752a9e299e3f9efd`. A separate pin-upgrade PR is required and is not implicitly active.
- main Woodpecker push #121 and manual #122 reported failure. Existing `.woodpecker/v06-release-regression.yaml` and its in-step branch guard only accept `main` / `version/v0.6.2` for pushes, not `version/v0.6.3`; P00 must repair the version branch qualification without reducing test coverage. Failure root causes still UNKNOWN: the job redirects stdout/stderr to a host `/tmp/runx-ci-<number>.log` that this GitHub-only context cannot read. Source-only planning cannot infer root cause or release eligibility.
- No v0.6.3 code PR or current accepted Claim was observed at planning baseline.

## Workflow next actions (not automatic permissions)

1. Independently review #631 Product Amendment on its exact Issue content and approve explicit Product Freeze by authorized owner; resolve #637 textual whole-parent dependency cycle.
2. Independently review Architecture AD-1–AD-9, especially authoritative NodeImageRevision/operation ownership, AgentTask crash-consistency and private SSH evidence; record L2 Freeze only after conditions met.
3. Independently review Task DAG + Packs, validate real per-file write conflicts, version source currentness and required gates; freeze candidate DAG then materialize Task Issues + **native GitHub blocked_by**, with live readback.
4. JIT Task Claims on each READY task, source builders WEB-first; no source writes without current Claim. B01, B02, C01, M01, A01, A02, P00 are roots and can execute in parallel after valid admission.
5. Perform baseline Woodpecker repair diagnosis and target-gated issue PRs; E3 requires granted cloud/model budget and exact hardware. No main merge/tag until independent closure.

This file reports planning progress, NOT code completion, Review PASS, Product/L2/DAG Freeze or release approval.
