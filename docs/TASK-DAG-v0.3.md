# Task DAG — runx / ECF v0.3

Status: **FROZEN / MATERIALIZABLE — STAGE-2 CLOSED 2026-09-29**  
Freeze source checkpoint: `version/v0.3.0@a2847c602a314a9b9dfc08ec1a17da96adadbc5f`  
Planning baseline: `main@a6e38788bc3dbbdce2534bb4bed0ca02bc9867b5`  
Integration branch: `version/v0.3.0`  
Product/Scope: `docs/PRD-v0.3-SCOPE-AUTHORITY.md`  
Primary L2: `docs/L2-ARCHITECTURE-EVIDENCE-v0.3.md`  
Adopted L2 addendum: `docs/L2-ARCHITECTURE-EVIDENCE-v0.3-RESEARCH-ADDENDUM-2026-09-29.md`  
Task Pack registry: `docs/implementation/v0.3/TASK_PACKS.json`  
Pinned standard: `v4.0.0@88aa35a6ac6ceec859c7c1d9114828873842c0c5`

## 0. Freeze authority

The Stage-2 architecture evidence gate is closed:

- `G001/#11` Product/Scope authority: DONE.
- `R002/#25`: E2 FAIL adopted via Fresh Independent #27; U-08 = `NARROW_DELIVERY_DEDUPE`.
- `R001/#12`: E3 FAIL adopted via Fresh Independent R1 #29; U-01 = `CURRENT_DEPLOYMENT_AND_MECHANISM_GAP` plus policy-binding/budget-enforcement gaps.

The earlier review attempts #28 and #30 stopped at independence preflight and are not technical findings. Current E001 contract rereview authority is #31. Current N001 contract review authority is #32.

This freeze fixes Task identity, ownership, dependency direction, model routing and review policy. Issue numbers and JIT execution-base SHAs are routing metadata and may be attached after freeze without reopening Task semantics.

## 1. Frozen implementation DAG

| Task | Lane | Depends On | Risk | Task Pack / L3 | Model / Freedom | Review | Frozen status |
|---|---|---|---|---|---|---|---|
| **S001** Admin bootstrap fail-closed | security | — | High | `task-packs/S001_admin-bootstrap.md`; `l3/S001_admin-bootstrap.md` | strong seed -> bounded builder / F1 | required | READY_FOR_MATERIALIZATION |
| **D001** Break-glass EIP restart reconciliation | provider-durability | — | High | `task-packs/D001_eip-reconciliation.md`; `l3/D001_eip-reconciliation.md` | strong seed -> bounded builder / F1 | required | READY_FOR_MATERIALIZATION |
| **D002** NodeImage registry durability | control-plane-durability | — | High | `task-packs/D002_node-image-durability.md`; `l3/D002_node-image-durability.md` | lower-cost after fixed contract/tests / F1 | required | READY_FOR_MATERIALIZATION |
| **D003** Single-active SQLite boundary/recovery | control-plane-durability | — | High | `task-packs/D003_sqlite-single-active.md`; `l3/D003_sqlite-single-active.md` | strong seed -> bounded builder / F1 | required | READY_FOR_MATERIALIZATION |
| **W001** Woodpecker 3.18 adapter hardening | woodpecker | — | Medium | `task-packs/W001_woodpecker-adapter.md`; `l3/W001_woodpecker-adapter.md` | lower-cost preferred / F1 | recommended | READY_FOR_MATERIALIZATION |
| **I001** Reproducible Alpine worker image | image-platform | — | High | `task-packs/I001_worker-image.md`; `l3/I001_worker-image.md` | Local/lower-cost mechanics / F1 | recommended; required if release behavior changes | READY_FOR_MATERIALIZATION |
| **V001** Failure-focused validation harness | validation | adopted R001+R002 oracles | Medium | `task-packs/V001_validation-harness.md`; `l3/V001_validation-harness.md` | lower-cost preferred / F1 | recommended | READY_FOR_MATERIALIZATION |
| **E001** Narrow assignment delivery/dedupe contract | execution-contract | R002 adopted | Critical | `task-packs/E001_execution-delivery-contract.md`; `l3/E001_execution-delivery-contract.md`; contract candidate | strong architecture / F3 | required | ACTIVE / AWAITING_#31 |
| **E002** Execution-delivery repair | execution-core | **E001 FROZEN** | Critical | `task-packs/E002_execution-delivery-repair.md`; JIT L3/Execution Pack after E001 | strong semantic seed -> bounded builder / F1 | required | BLOCKED_ON_E001 |
| **N001** Network enforcement/readiness/evidence contract | network-contract | R001 adopted | Critical | `task-packs/N001_network-contract.md`; `l3/N001_network-contract.md`; contract candidate | strong architecture/security / F3 | required | ACTIVE / AWAITING_#32 |
| **N002** Real network enforcement implementation | network-core | **N001 FROZEN** | Critical | `task-packs/N002_network-enforcement.md`; JIT L3/Execution Pack after N001 | strong seed -> Local/bounded builder / F1 | required | BLOCKED_ON_N001 |
| **INT001** Production wiring/config/migrations convergence | integration | S001,D001,D002,D003,W001,I001,V001,E002,N002 | Critical | `task-packs/INT001_integration.md`; JIT L3 after upstream contracts | strong integration plan -> bounded builder / F1 | required | BLOCKED |
| **VAL001** Exact-SHA release-candidate validation | validation | INT001 | Critical release | validation template / exact candidate SHA | Local/Build Host validators | N/A verifier separation | BLOCKED |
| **C001** Documentation reconciliation + Version Closure | closure | VAL001 + required reviews | High release | closure template | high-capability controller | closure decision | BLOCKED |

All task-pack paths above are relative to `docs/implementation/v0.3/`.

## 2. Frozen dependencies

```text
S001 -------------------------------+
D001 -------------------------------+
D002 -------------------------------+
D003 -------------------------------+
W001 -------------------------------+
I001 -------------------------------+
V001 -------------------------------+
                                     |
R002 adopted -> E001 -> E002 --------+
                                     +--> INT001 -> VAL001 -> C001
R001 adopted -> N001 -> N002 --------+
```

Rules:

- E002 cannot become READY until E001 exact contract candidate is Fresh Independently approved/frozen.
- N002 cannot become READY until N001 exact contract candidate is Fresh Independently approved/frozen.
- INT001 cannot start until all upstream implementation concerns are accepted/merged and contract gates are closed.
- VAL001 validates an exact dependency-complete candidate; it does not repair source.
- C001 cannot convert Task PASS into Release PASS without required validation/review/closure evidence.

## 3. Adopted execution oracle

R002 proved the current defect:

```text
same immutable assignment
+ delayed Preparing
+ continued heartbeat redelivery
-> second queue admission
-> second runtime execution/effect
```

E001/E002 must preserve:

- duplicate delivery idempotency at Agent admission;
- redelivery != retry authority;
- explicit successor authority for a new execution;
- stale attempt/epoch fences;
- `side_effects=external` no-auto-replay;
- no general exactly-once claim;
- no unproven cross-restart safety claim.

Exact research oracle: `research/v0.3-assignment-delivery@7890632fa5c2d8567d0b9579dfc9acdb41c116b3`.

## 4. Adopted network oracle

R001 proved the current production-intended path lacks decision-grade per-job hard-gate semantics:

- metadata reachable with HTTP 200 in the exercised real job context;
- no immutable policy revision/enforcer binding/currentness at admission;
- no packet-path byte/cost enforcement seam;
- shared gost path is not per-job hard enforcement and was unreachable in the exercise;
- private-topology timeout is not policy enforcement.

N001/N002 must establish:

- immutable policy revision;
- exact enforcer/currentness binding to job/lease/epoch;
- enforcement READY before runtime execution;
- non-overridable metadata deny;
- real packet-boundary class enforcement incl. DNS/direct-IP bypass closure;
- fail-closed missing/stale/unavailable enforcement;
- truthful byte/cost semantics;
- sanitized evidence binding policy/enforcer/action identity;
- repeated real E3 before release qualification.

Exact research authority: `research/v0.3-network-hard-gate@50e303f6fc1266d3c6b6543108029bf89b73bc2d`.

## 5. Parallel dispatch policy

After materialization, the following lanes may be dispatched concurrently when their current exact-base write sets remain disjoint:

```text
A S001
B D001
C D002
D D003
E W001
F I001
G V001
H E001 contract review -> E002 only after freeze
I N001 contract review -> N002 only after freeze
```

Shared contracts, central CLI/config, DB schema, agent gateway/runner protocol and deployment scripts require controller coordination. JIT task branches are created only when READY from the then-current integration SHA.

## 6. Model routing

Lower-cost models are preferred for bounded repository mechanics after contract/tests/reference packs are fixed. In particular D002, W001, V001 and substantial mechanics of I001 are suitable.

Strong/high-capability authority is required for E001/N001 contract semantics, critical integration planning, Fresh Independent reviews and closure decisions.

No Builder may infer missing product/architecture semantics from chat or external analogies.

## 7. Materialization rule

This frozen DAG now authorizes stable GitHub Task Issue creation for all listed concerns, including blocked downstream concerns. A Task Issue is routing/currentness metadata and MUST reference its Task Pack/L3/contract rather than duplicate those artifacts.

After materialization:

1. READY tasks receive a JIT branch from the current integration SHA;
2. exact-base Execution Pack is generated/bound at that time;
3. blocked tasks remain Issue-level planning objects only;
4. native GitHub dependencies are encoded only when the connected capability actually supports them; otherwise textual edges remain explicitly non-native;
5. Future ADR #24 and other research sidecars remain outside the v0.3 release DAG.

Task PASS is not Release PASS.