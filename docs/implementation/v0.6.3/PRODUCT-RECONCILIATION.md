# runx v0.6.3 — Product Reconciliation R0

Baseline: `main@b9e0c953d9bfd5834315012426fd8e10c21bdd7c` | target: `version/v0.6.3` | tracker: [#631](https://github.com/kaicreator-mm/runx/issues/631).
**DRAFT / NOT FROZEN.** No Product, L2, DAG, Review, Validation, Release, native Task Claim or cloud-effect PASS is implied.

## Authority and product line mapping

The canonical Product WHAT remains Issue #631, including its 2026-10-31 Product Amendment. This document is a checkpoint, not a second Product authority.

| Product line | Scope authority | Deliverable | Independent E3 |
|---|---|---|---|
| Cell + elastic Woodpecker | #631; production defects #635/#636 | one strict Cell/Worker/Runtime/Scaling effective config; proxy/SG/readiness/label scaling; correct standalone Admin and bounded lease reads | V01 |
| Standard MCP | #632 | official protocol client; create/status/list/release of pinned image and Worker; SSH public key/host-key trust; TTL sweeper | V02 |
| Recoverable ZCode for Tally | #633; image-size #634 | official verified AppImage headless runtime; local active SQLite WAL and NFS consistent snapshot; async AgentTask MCP | V03 and #637 |

## Decisions needed at Product review

- #631's old line “当前目标是统一配置与弹性 worker 生命周期” is scoped to **its Cell lane only**; the amended ADS closure criteria already expressly require all three lanes and #637. Treat as wording clarification, not a fourth Product scope.
- #637 must depend on **completed Cell implementation/E3 prerequisites**, not completion of the parent version tracker #631. The parent closes only after #637. No native version-task cycle shall be materialized.
- Standard MCP promises **resource orchestration**, not remote arbitrary shell. Agent's own SSH client is the shell owner. Cloud AK and DeepSeek keys never traverse MCP arguments.
- v0.6.3 acceptance is independent V01, V02, V03/#637 on exact candidate SHA plus integrated regression and release review. Prior ZCode AppImage/SSH tunnel proof is feasibility evidence only.
- #635 and #636 are P1 hot-path stability fixes and must not wait behind unrelated Agent Runtime work.

## Project standards transition

The **currently effective** repository pin is ADS 4.14.0 at `584512e8566408bed479192753c12a036309d277`. Latest checked standards repository main reports `VERSION=4.18.0`, SHA `326aaf5b0188b53cb0ed5c38752a9e299e3f9efd`; v4.19 Issues are prospective, NOT published normative authority. A distinct 4.18 adoption PR and its own checks/review must be integrated before dispatch uses it. This draft uses v4.18-compatible planning semantics provisionally; does not alter the pin itself.

## Product freeze

Status **PRODUCT_REVIEW_REQUIRED** due to new MCP and persistent Agent Task semantics. Only explicit Product-owner freeze against an exact reviewed subject establishes Product Freeze. This draft must not be merged and called Frozen solely on Builder judgment.
