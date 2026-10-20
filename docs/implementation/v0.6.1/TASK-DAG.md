# runx v0.6.1 — Proposed Task DAG R1

Status: planning checkpoint only; 17 executable leaf concerns, 23 internal edges, topological DAG proven by the authoring graph builder (no cycle). Zero materialized native implementation Issues, zero native dependencies, zero READY dispatches. All leaf state=planned is proposal state, **not** GitHub live metadata. This is a traceable companion to TASK-PACKS.md; original TASKS.md CQ00–CQ11 remains parent draft/source, never a second execution status store.

## Graph (depends-on means completed upstream durable/merged result)

~~~text
PLANNING REVIEW / Product+L2 authority / controller admission
    |
   CQ00
    |---- CQ01 ----------------------------------------------.
    |---- CQ02 --------------------------.                   |
    |---- CQ03A -> CQ03B -> CQ04 --------+-------------------|
    |---- CQ05A -> CQ05B -> CQ05C -----+ |                   |
                                    |   | |                  |
                                    v   | v                  |
                                  CQ06A | CQ09 <-------------- CQ02
                                    |   |                      |
                                  CQ06B |                      |
                                 /    \ |                      |
                              CQ07A  CQ08                     |
                                |      |                      |
                              CQ07B    |                      |
                                \______|______________________|
                                       |
                            CQ10 (all listed predecessors)
                                       |
                                     CQ11
~~~

The drawing is schematic; the unambiguous authority is the dependency table below. CQ09 requires both CQ02 and CQ05C, and CQ10 requires CQ01,CQ02,CQ04,CQ06B,CQ07B,CQ08,CQ09.

| Leaf ID | blocked-by leaf IDs | proposed state | lane |
| --- | --- | --- | --- |
| CQ00 | planning approval | planned | first after approval |
| CQ01 | CQ00 | planned | docs / quality |
| CQ02 | CQ00 | planned | docs / quality |
| CQ03A | CQ00 | planned | Store |
| CQ03B | CQ03A | planned | Store |
| CQ04 | CQ03B | planned | Store |
| CQ05A | CQ00 | planned | Admin / contracts |
| CQ05B | CQ05A | planned | Admin / contracts |
| CQ05C | CQ05B | planned | Admin / contracts |
| CQ06A | CQ05C | planned | Admin / contracts |
| CQ06B | CQ06A | planned | Admin / contracts |
| CQ07A | CQ06B | planned | Admin / contracts |
| CQ07B | CQ07A | planned | Admin / contracts |
| CQ08 | CQ06B | planned | Admin / contracts |
| CQ09 | CQ02, CQ05C | planned | Admin / contracts |
| CQ10 | CQ01, CQ02, CQ04, CQ06B, CQ07B, CQ08, CQ09 | planned | docs / quality |
| CQ11 | CQ10 | planned | closure |

## Source, ownership, and collision decisions

- Issue #556: planning only; this DAG must be independently reviewed before acceptance. Source audit main@ab0ba869. Implementation base resolves JIT at each task from current version/v0.6.1 integration HEAD, never inherited from that audit SHA.
- Integration: proposed Version Branch Mode; planning PR to main, then version/v0.6.1 created by controller after approval, implementation task/fix PRs target version branch, eventual release PR targets main only after version qualification.
- CQ00: Web owns portable real-product baseline harness, local validator owns Linux nonroot baseline/performance execution; CQ11 owns integrated/full closure. They cannot report other party's NOT_RUN step as PASS.
- CQ03A/B and CQ05A/B/C and CQ06A/B and CQ07A/B split original oversized parent CQ03/CQ05/CQ06/CQ07 by atomic concern. Physical file overlap is serialized by edges, not fake parallelism. CQ02 and CQ03A and CQ05A can start separately only after CQ00/approval and dependency admission; avoid concurrent claims on shared integration branch without real JIT rebinding.
- #549: overlapping open PR implements an OCI query with redundant columns, not the CQ04 JSON-authority/LIMIT2 oracle. Conditional CQ04 source disposition and architecture decision before materialization/READY; never assume #549 PASS or merge automatically. #553 cross-package import changes must be reconsidered for CQ02.
- Review Policy and validation authority per leaf in TASK-PACKS.md; critical Claude review checkpoints and provenance in PLANNING-GATE.md; full test/rollback matrix in VALIDATION.md. Parent CQ IDs are grouping labels; materialize **leaf** native Issues and native dependencies; no guessed issue IDs here.
- When actual Product/L2 decisions require different permission/API/SQL shape, freeze or amend this proposed DAG first. Execution-time dependency changes need recorded controller decisions and native update; never silently edit this static frozen graph as if it were live status.

## Materialization/recovery plan (future, not authorized by this PR)

1. Independent planning Review required, resolve all material findings on exact planning PR SHA.
2. Controller confirms integration source/branch, v4.14 active adoption, Product and L2 authority; if needed, records separate architecture disposition. Current native Issue search and branch state must be rechecked.
3. Create version branch and planned native Issues one per leaf, referring to exact TASK-PACKS.md section and current frozen plan commit. Use ads/github/v3 work_item profile type:task for each new body, with risk/review/validation ownership/acceptance and current integration branch. Do not duplicate whole pack into body.
4. Write 23 native blocked_by edges and read them back, rejecting cycles or absent source. Metadata STATE is not the gate status. Sub-issues, comments and prose do not substitute for native blocked_by.
5. Per leaf only when dependencies and contract/authorization current: record admitted role claim, build JIT Execution Pack exact-base-bound and optionally dispatch READY. For first leaf CQ00, remember its local validator is a distinct role, not a ChatGPT Web fabricated test.
6. After all leaves integrated CQ11 executes exact current release matrix and local source install/rollback; independent integrated review and controller verdict. No premature main merge/tag.

## Planning verification assertions

- Set IDs exactly: CQ00, CQ01, CQ02, CQ03A, CQ03B, CQ04, CQ05A, CQ05B, CQ05C, CQ06A, CQ06B, CQ07A, CQ07B, CQ08, CQ09, CQ10, CQ11.
- No self-loop, duplicate node, dangling predecessor or cycle.
- Exactly 17 nodes and 23 directed edges; each leaf has a matching Task Pack, review and gate, owner and write-set restriction.
- Source-diff policy on planning PR: only .dev-standard/VERSION, .dev-standard/PROJECT_OVERRIDES.md, docs/implementation/v0.6.1/**. Product src/test/lock/CI/workflow/root tooling untouched.
- Product test / benchmark / Source-Deploy Gate: NOT_RUN at planning stage. Planning Review: NOT_RUN until another context actually posts on exact PR HEAD.
