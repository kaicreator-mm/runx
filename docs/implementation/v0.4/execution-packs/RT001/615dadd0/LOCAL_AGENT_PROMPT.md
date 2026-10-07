# RT001 local Builder guidance (subordinate repository artifact)

This file is executor guidance only. Authority order: frozen PRD > frozen L2 > frozen DAG #108 > Task Pack W0-R1 §RT001 > `EXECUTION_CONTRACT.md` > this file. It is not a chat task trigger and grants nothing by itself; a Builder may act only under an emitted Builder dispatch on Issue #112 that names this pack.

1. Work in a separate worktree on `task/v0.4-RT001-runtime-revision-contract`. Read `MANIFEST.yaml`, `EXECUTION_CONTRACT.md`, `IMPLEMENTATION_MAP.md`, `TEST_MATRIX.yaml`, `FAILURE_MATRIX.yaml`, then Task Pack §RT001 and L2 §§3–5.
2. Do claim-time verification and record the classification. If not `PACK_CURRENT` (or an explicitly Controller-authorized rebind), stop.
3. Write the L3 matrix first, then the pure module, then tests named by matrix id, then the single `index.ts` export line.
4. Run the five gates on the final HEAD; save raw output as `.txt` under `verify/v0.4-rt001/<run-id>/` with `SHA256SUMS` over committed bytes.
5. Open one PR to `version/v0.4.0`, post an execution report on #112 (head/tree, commands/exits, counts, host identity, limits), and request the required independent review. Never self-review, merge, edit legacy contracts, or widen scope; route contradictions to #110.
