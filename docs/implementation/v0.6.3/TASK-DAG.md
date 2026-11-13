# runx v0.6.3 — Parallel Task DAG Candidate R0

Baseline: `main@b9e0c953d9bfd5834315012426fd8e10c21bdd7c` | target: `version/v0.6.3` | tracker: [#631](https://github.com/kaicreator-mm/runx/issues/631).
**DRAFT / NOT FROZEN.** No Product, L2, DAG, Review, Validation, Release, native Task Claim or cloud-effect PASS is implied.

This is a **planning graph**. Native GitHub `blocked_by` readbacks and accepted current Task Claims are the **only live execution authority** after freeze/materialization; this table is not a second scheduler. Do not materialize a dependency from #637 to whole-version #631 (closure cycle).

## Nodes and edges

| ID | Lane | Concern | blocked_by (source-task IDs) | Risk review |
|---|---|---|---|---|
| P00 | bootstrap | baseline-ci-failure-triage | none | recommended |
| B01 | stability | admin-provider-only-composition | none | required |
| B02 | stability | bounded-woodpecker-lease-hot-path | none | required |
| C01 | cell | typed-cell-effective-config | none | required |
| C02 | cell | network-proxy-cell-topology | C01 | required |
| C03 | cell | bootstrap-and-execution-readiness | C01, C02, B02 | required |
| C04 | cell | cell-label-aware-autoscaler | C01 | required |
| C05 | cell | admin-effective-config-and-lifecycle | C01, B01 | required |
| M01 | mcp | standard-mcp-protocol-token | none | required |
| M02 | mcp | cp-command-query-service-composition | M01, C01, C05 | required |
| M03 | mcp | image-operation-and-revision | M02, B02 | required |
| M04 | mcp | worker-lease-operations | M02, C02, C03 | required |
| M05 | mcp | ssh-trust-gateway | M04, C02 | required |
| M06 | mcp | orphan-worker-image-sweeper | M03, M04, M05 | required |
| A01 | agent | official-zcode-agent-image | none | required |
| A02 | agent | local-sqlite-nfs-snapshot-contract | none | required |
| A03 | agent | agent-task-mcp-operations | A01, A02, M03, M04 | required |
| A04 | agent | cell-private-agent-state-runtime | A02, A03, C02, C03, M05 | required |
| V01 | qualification | woodpecker-private-clone-e3 | B01, B02, C02, C03, C04, C05, P00 | required |
| V02 | qualification | standard-mcp-worker-ssh-e3 | M03, M04, M05, M06, C05 | required |
| V03 | qualification | zcode-tally-private-resume-e3 | A01, A02, A03, A04, V02, V01 | required |

**Totals:** 21 candidate nodes, 47 directed edges. All edges validated acyclic by authoring preflight; exact-path overlaps without a transitive dependency checked in preflight. The current source-task IDs are **planning IDs**, not materialized GitHub Issue numbers.

## Maximal independent workfront

Root tasks (no code-result dependency): P00, B01, B02, C01, M01, A01, A02. Do not serialize this set. B01 #635, B02 #636 and the MCP protocol M01 are independent. L2 decisions for other Tasks may be reviewed concurrently; implementing a dependent task waits for the declared code interface/merged baseline, not a sibling's rhetorical status.

## Source write ownership and invariants

- **B01 → C05** serializes `packages/cli/src/{compose,commands/admin}.ts` and preserves real single-active semantics.
- **B02 → M03 → A03** serializes Store contract/facade + ordered migrations (v5 terminal history/archive, then v6 durable image/AgentTask operation journal); the AgentTask is a consumer, not a second DB writer. Pagination in B02 and journal in M03 are one-writer-at-a-time.\n- **B02 → C03** serializes `packages/control-plane/src/woodpecker.ts`: bounded lease reads before bootstrap refactor.
- **C01 → C02/C03/C04/C05** guarantees one accepted config/plan type. Other workfront tasks B01/B02/M01/A01/A02/P00 have nonoverlapping authoritative write sets.
- **C05 → M02** means only after Admin/config composition lands can MCP bind CP in `packages/cli` without cross-version composition drift.
- **M01 → M02 → M03/M04** (plus **B02 → M03**) also serializes the shared pnpm lockfile; M02 adds a CLI workspace dependency and defines optional tool-port registration so M03/M04 need not modify central MCP composition concurrently. The image and Worker lanes remain parallel after their genuine prerequisites land. **M04 → M05**, **M03/M04/M05 → M06** serializes resource authority and cleanup.
- **A01/A02/M03/M04 → A03**, and **A03/C02/C03/M05 → A04** preserve the single AgentTask owner and Cell private ingress before E3.
- Every source task has only the named paths in TASK-PACKS.md. New modules in a declared concern may be proposed but not silently widen allowed write set. No shared catch-all utils or second Provider module.
- Review is required for source/high-risk paths in this plan (even though ADS default is risk-based); independent Reviewer exact PR SHA, Builder cannot self-review. Every validation is honest about environment and CI.

## Integration checkpoints

- Native DAG creation **requires Product + L2 + DAG freeze** and controller materialization. Not yet done.
- JIT Execution Pack and actual `DISPATCH_CLAIMED` currentness precede any source write. Version issue labels do not make a task READY.
- Task PRs go only to `version/v0.6.3`. No main merge, release tag, paid DeepSeek or cloud VM without separate release/E3 authority.
- #637 remains the one end-to-end E3 authority. V03 records its execution evidence and must NOT close #637 before E0–E4 are independently judged.
- Final source/CI/hidden/real-environment gates use final exact version HEAD; past main/other-branch PASS is not transferable.
