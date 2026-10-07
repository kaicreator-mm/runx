# ENV001 local Builder guidance (subordinate repository artifact)

This file is executor guidance only. Authority order: frozen PRD > frozen L2 > frozen DAG #108 > Task Pack W0-R1 §ENV001 > `EXECUTION_CONTRACT.md` > this file. It is not a chat task trigger and grants nothing by itself; a Builder may act only under an emitted Builder dispatch on Issue #113 that names this pack.

1. Work in a separate worktree on `task/v0.4-ENV001-environment-contract`. Read `MANIFEST.yaml` (note `serialized_slot`), `EXECUTION_CONTRACT.md`, `IMPLEMENTATION_MAP.md`, `TEST_MATRIX.yaml`, `FAILURE_MATRIX.yaml`, then Task Pack §ENV001 and L2 §§4, 6, 8.
2. Claim-time verification; stop unless `PACK_CURRENT` or a Controller-recorded rebind applies.
3. Phase A: L3 matrices, pure module, tests by matrix id — never touch `index.ts`, never import RT001.
4. Wait for the Controller's rebind record on #113 after RT001 merges. Phase B: integrate that base, add the single export line after RT001's, run the five gates on the final HEAD, save raw `.txt` output + `SHA256SUMS` under `verify/v0.4-env001/<run-id>/`.
5. Open/ready one PR to `version/v0.4.0`, post an execution report on #113, request the required independent review. Never self-review, merge, edit legacy contracts, or widen scope; route contradictions to #110.
