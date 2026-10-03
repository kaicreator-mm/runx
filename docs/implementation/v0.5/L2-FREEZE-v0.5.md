# runx v0.5 — L2 Architecture Freeze Record

Status: **FROZEN L2 AUTHORITY**  
Version target: `v0.5.0`  
Controller checkpoint: Issue `#164`  
Product controller: Issue `#137`  
Product Freeze: Issue `#156` → `PASS`  
Fresh L2 Re-Review: Issue `#163` → `PASS_FOR_L2_FREEZE`  
Pinned standard: `kaicreator-mm/ai-development-standard@88aa35a6ac6ceec859c7c1d9114828873842c0c5`

## 1. Frozen authority

```text
FROZEN_PRD_BLOB=43e4b685799aa2f6088101ba259c23c2562f5be9
PRODUCT_FREEZE_ISSUE=156
PRODUCT_FREEZE_SOURCE_HEAD=62c2560cf6378a2ca9af596081920ad97e4a08b3
REVIEWED_L2_PR=158
REVIEWED_L2_HEAD=479a8e8111019a51136b38185a7209580a89dbe6
REVIEWED_L2_TREE=71ff6093d40dcf2d2420c5864d88889e543978ec
REVIEWED_L2_BLOB=a5d2ccff33ca15e1564b7cc42666cccb86368830
L2_REVIEW_ISSUE=163
L2_REVIEW_RESULT=PASS_FOR_L2_FREEZE
L2_CHECKPOINT_HEAD=c66578a4716367fcf2b4392daa004311891575bd
L2_CHECKPOINT_BLOB=a5d2ccff33ca15e1564b7cc42666cccb86368830
V04_BASELINE_KIND=ACTIVE_INTEGRATION_HEAD
V04_BASELINE_HEAD=0306ea16549ac1497969f3fcff88de885c6ffdc0
V05_INTEGRATION_BRANCH=version/v0.5.0
V05_BRANCH_ROOT=0306ea16549ac1497969f3fcff88de885c6ffdc0
FORWARD_SYNC_GATE=REQUIRED_BEFORE_FIRST_V05_IMPLEMENTATION_MERGE
U1_U13=ALL_CLOSED
B1_ADS_DECISION_EVIDENCE_GAP=CLOSED
B2_TASK_DAG_LANE_HINTS_ABSENT=CLOSED
RESEARCH_REQUIRED=NO
```

The repository checkpoint at `c66578a4716367fcf2b4392daa004311891575bd` adopts the exact reviewed Product/L1/Product-Freeze/L2 objects onto the authoritative v0.5 integration line without semantic edits. The L2 blob is byte-identical to PR #158 exact reviewed successor HEAD.

## 2. Integration baseline and forward-sync gate

v0.4 is not an immutable/final release baseline at this checkpoint. Live `version/v0.4.0` is therefore used as the active successor root at exact HEAD `0306ea16549ac1497969f3fcff88de885c6ffdc0`.

Before the first v0.5 production implementation merge, the Controller MUST reconcile any later v0.4 changes into `version/v0.5.0`, re-evaluate affected Product/L2 currentness, and record the exact reconciled identities. No implementation merge may bypass this gate.

## 3. Frozen architecture boundaries

The frozen L2 remains bounded to cross-worker/replacement-worker/cold-cache, demand-driven shared immutable reuse for OCI/BuildKit, npm-compatible, and PyPI/pip-compatible lanes. Package managers/build backends remain resolver/build authority; same-worker reuse remains delegated where native mechanisms suffice; shared reuse is acceleration rather than correctness authority; Storage, Network, RuntimeRevision and Environment authorities are not duplicated.

Architecture non-goals/exclusions remain: Go/Cargo/Maven P0 expansion; Popular Index or predictive prefetch; generalized package resolver/mirror authority; second Worker/Environment lifecycle authority; DomainHarness/AI Runtime/LLM operations; v0.6 Service/Ingress; production implementation authorization; Release Qualification; and FastDev archival.

## 4. Amendment / reopen rule

Any architecture-semantic change to the exact frozen L2 — including identity/scope/security/failure semantics, admitted protocol seams, ownership boundaries, fallback behavior, storage authority, or Task-DAG lane/convergence constraints — requires an explicit L2 amendment/reopen and affected fresh independent review before downstream authority may rely on the successor. Moving branch tips or implementation choices do not amend this frozen authority.

## 5. Gate transition

```text
PRODUCT_STAGE=STAGE_1_COMPLETE
PRD_STATE=FROZEN
L2_STATE=FROZEN
L2_REVIEW=PASS_FOR_L2_FREEZE
TASK_DAG_STATE=READY_TO_START
IMPLEMENTATION_AUTHORIZATION=NO
FASTDEV_ARCHIVAL=NOT_AUTHORIZED
```

`TASK_DAG_STATE=READY_TO_START` authorizes only a separate Task DAG generation/review/freeze stage against the exact Frozen Product + Frozen L2 authority. It does not authorize Task Packs, Builder dispatch, production implementation, merge, release qualification, or archival.
