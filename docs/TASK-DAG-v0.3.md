# Task DAG — runx / ECF v0.3

Status: **DRAFT / PARTIAL-L2 / PRE-FREEZE — R002 ADOPTED; R001 R1 PENDING**  
Planning baseline: `main@a6e38788bc3dbbdce2534bb4bed0ca02bc9867b5`  
Integration branch: `version/v0.3.0`  
Product/Scope: `docs/PRD-v0.3-SCOPE-AUTHORITY.md`  
Primary L2: `docs/L2-ARCHITECTURE-EVIDENCE-v0.3.md`  
L2 research addendum: `docs/L2-ARCHITECTURE-EVIDENCE-v0.3-RESEARCH-ADDENDUM-2026-09-29.md`  
Task Pack registry: `docs/implementation/v0.3/TASK_PACKS.json`  
Stage-2 controller: `docs/implementation/v0.3/STAGE2-CLOSEOUT-CONTROLLER.md`  
Standard: `v4.0.0@88aa35a6ac6ceec859c7c1d9114828873842c0c5`

## 0. Freeze / materialization rule

This DAG is not yet a fully frozen execution DAG.

### Completed Stage-2 authority

- **G001 / #11 DONE** — canonical v0.3 Product/Scope authority exists.
- **R002 / #25 DONE / FAIL ADOPTED** — exact E2 evidence proved duplicate execution of one immutable assignment under delayed `Preparing`; Fresh Independent review #27 returned PASS with `CLASSIFICATION=NARROW_DELIVERY_DEDUPE`, `L2_ADOPTION=APPROVE_FAIL`, `E001_ROUTE=ACTIVATE_NARROW_CONTRACT`.
- U-08 is `RESOLVED / FAIL / NARROW_DELIVERY_DEDUPE` in the L2 addendum.
- **E001 is ACTIVE** as architecture/contract work; E002 remains blocked until E001 contract freeze.

### Remaining Stage-2 blocker

R001 / #12 has returned a real-environment E3 `FAIL`, but review attempt #28 stopped at independence preflight and performed no technical review. Fresh Independent rereview is **#29**.

Final Task DAG freeze requires:

```text
#29 FINAL=PASS
-> adopt R001/#12 result into L2
-> activate/shape N001
-> resolve final Stage-2 architecture dependencies
-> freeze Task DAG + Task Packs
-> materialize implementation Task Issues
```

Before final freeze:

- network production Tasks MUST NOT be READY before #29 approves exact R001 evidence and L2 adopts it;
- E001 may proceed as architecture-contract preparation because R002 is already independently adopted;
- E002 MUST NOT start before E001 contract freeze/review;
- static research #13–#24 remains non-blocking unless explicitly elevated;
- Environment/Workspace/Snapshot #24 remains outside v0.3 scope.

## 1. Planning DAG

| Task | Issue | Lane | Depends On | Risk | Output / Acceptance | Model / Executor | Validation | Review | Status |
|---|---|---|---|---|---|---|---|---|---|
| **G001 Restore canonical v0.3 scope/PRD authority** | #11 | governance | — | High planning | canonical scope authority | high-capability planner | docs consistency | recommended | **DONE** |
| **R001 E3 network hard-gate Research Demo** | #12 | network-research | — | Critical | exact E3 FAIL evidence exists; adoption waits #29 | Local/Build Host + reviewer | real E3 | required | **EXECUTED / ADOPTION_BLOCKED_ON_#29** |
| **R001-R1 Fresh Independent rereview** | #29 | evidence-review | R001 evidence | Critical | independently approve/block exact R001 evidence | NEW high-capability READ-ONLY | exact evidence review | required | **OPEN** |
| **R002 E2 assignment-redelivery Research Demo** | #25 | execution-research | — | Critical | adopted FAIL counterexample | research executor + reviewer | E2 protocol/failure | required | **DONE / ADOPTED_FAIL** |
| **S001 Admin bootstrap fail-closed hardening** | planned | security | Product/ADR-010 | High | no reusable default; explicit bootstrap; public bind fail-closed | strong contract + bounded builder | focused auth/config | required | PLANNED |
| **D001 Break-glass EIP restart reconciliation** | planned | provider-durability | Product/ADR-003/010 | High | owned EIP survives restart/reconcile; foreign protected | strong contract + bounded builder | focused + provider tuple | required | PLANNED |
| **D002 NodeImage registry durability** | planned | control-plane-durability | Product/ADR-007/010 | High | durable registry/active revision; stale/unknown fail closed | lower-cost after fixed contract/tests | SQLite reopen/migration | required | PLANNED |
| **D003 Single-active SQLite boundary/recovery** | planned | control-plane-durability | `HA=NO`/ADR-005 | High | second active fails closed; recovery proven | strong contract + bounded builder | separate-process lock/reopen | required | PLANNED |
| **W001 Woodpecker 3.18 adapter hardening** | planned | woodpecker | Product/ADR-007 | Medium | labels/API/env/max-workflows/rollback regression-covered | lower-cost preferred | focused + local WP profile | recommended | PLANNED |
| **I001 Reproducible Alpine worker image** | planned | image-platform | Product/ADR-008 | High | trusted base/checksum/manifest/bootstrap traceability | Local/lower-cost mechanics | build + provider smoke | conditional required | PLANNED |
| **V001 Failure-focused validation harness** | planned | validation | adopted R002 + final R001 | Medium | reusable deterministic fixtures/evidence schema; no false E3 | lower-cost preferred | clean-checkout deterministic | recommended | **PLANNED_R002_ORACLE_ADOPTED** |
| **E001 Narrow assignment delivery/dedupe/fencing contract** | not yet materialized | execution-contract | **R002 adopted via #27** | Critical | duplicate same immutable assignment is idempotent; redelivery != retry; no external replay; restart boundary explicit | Strong/Web architecture model | contract/adversarial oracle | **required** | **ACTIVE_CONTRACT** |
| **E002 Execution-delivery repair** | not yet materialized | execution-core | **E001 frozen + reviewed** | Critical | same immutable assignment cannot create second execution/effect | strong seed + bounded builder | exact R002 fault injection | **required** | **BLOCKED_ON_E001** |
| **N001 Network enforcement/readiness/evidence contract** | planned | network-contract | **#29 PASS + R001 L2 adoption** | Critical | metadata deny/policy revision/readiness/budget/fail-closed contract | Strong architecture model | contract/adversarial | **required** | **BLOCKED_ON_#29** |
| **N002 Real network enforcement implementation** | planned | network-core | N001 frozen | Critical | production enforcement matches N001 + repeated E3 | strong seed + Local/bounded builder | focused + repeated E3 | **required** | BLOCKED_ON_N001 |
| **INT001 Production wiring/config/migrations convergence** | planned | integration | S001,D001,D002,D003,W001,I001,V001,N002,E002(if activated) | Critical | coherent dependency-complete candidate | Strong integration plan + bounded builder | typecheck/test/CJ | **required** | BLOCKED |
| **VAL001 Exact-SHA release-candidate validation** | planned | validation | INT001 | Critical release | exact provider/network/WP/restart/auth/execution tuples | Local/Build Host | real tuples | N/A | BLOCKED |
| **C001 Documentation reconciliation + Version Closure** | planned | closure | VAL001 + reviews | High release | truthful docs + closure; Task PASS != Release PASS | high-capability controller | release checklist | recommended docs | BLOCKED |

## 2. Dependency graph

```text
R002 #25 FAIL + #27 PASS
          |
          v
       E001 ACTIVE
          |
          v
       E002 (after E001 freeze)
          |
          +------------------------------------+
                                               |
R001 #12 executed FAIL -> #29 rereview -> N001 -> N002
                                               |
S001 ------------------------------------------+
D001 ------------------------------------------+
D002 ------------------------------------------+
D003 ------------------------------------------+
W001 ------------------------------------------+
I001 ------------------------------------------+
V001 ------------------------------------------+
                                               v
                                            INT001
                                               |
                                               v
                                            VAL001
                                               |
                                               v
                                             C001
```

- #29 is the **only remaining Stage-2 evidence-adoption blocker** for final DAG freeze.
- #28 is closed as a blocked review attempt caused by independence failure; it did not technically invalidate R001 evidence.
- E001 may proceed as architecture-contract work while #29 runs.
- N001 remains unactivated until #29 approves R001 and L2 adopts U-01 disposition.

## 3. E001 contract boundary

R002 + #27 support a narrow contract, not a generalized runtime-identity layer:

```text
same immutable assignment_id (+ consistent job/attempt/lease/epoch)
-> duplicate delivery idempotent at Agent admission
-> MUST NOT enqueue/start a second execution

redelivery != retry authority
successor execution requires explicit retry/recovery authority
external side-effect policy stays fail-closed
stale attempt/epoch fences remain authoritative
no general exactly-once guarantee
```

Authorities:

- Task Pack: `docs/implementation/v0.3/task-packs/E001_execution-delivery-contract.md`
- L3: `docs/implementation/v0.3/l3/E001_execution-delivery-contract.md`
- Research oracle: `research/v0.3-assignment-delivery@7890632fa5c2d8567d0b9579dfc9acdb41c116b3:packages/node-agent/test/assignment-redelivery.research.test.ts`

Restart-before-start and restart-after-possible-start remain explicit boundary cases; E001 must classify them truthfully.

## 4. Research sidecar routing — #13 to #24

| Issue | v0.3 routing | Blocking? |
|---|---|---|
| #13 Cloudflare Computer | execution ambiguity/network readiness comparison; future workspace -> #24 | No |
| #14 landscape | research index | No |
| #15 GARM | D001/D002/provider reconciliation | No |
| #16 Taskcluster | provision-vs-reconcile reference | No |
| #17 GitLab Fleeting | future pool/capacity vocabulary | No |
| #18 SkyPilot | infra failure != Job replay; placement | No |
| #19 Nomad | challenge E001 identity boundary only | No |
| #20 E2B | network comparison + future isolation/snapshot | No |
| #21 DSec | R001 network readiness + conditional node admission | only through R001 |
| #22 AgentENV | runtime/snapshot comparison -> #24 | No |
| #23 vendor convergence | extension seams | No |
| #24 Environment/Workspace/Snapshot | outside v0.3 | No |

No NodeAdmission production Task is created solely by analogy; a current defect must first be proven/elevated.

## 5. Safe parallelism after final freeze

```text
A S001 security
B D001 EIP reconciliation
C D002 NodeImage durability
D D003 SQLite single-active
E W001 Woodpecker
F I001 image pipeline
G V001 validation harness
H E002 after E001 freeze
I N001 -> N002 after R001 adoption
```

Shared edits to contracts, central config, `packages/cli`, DB schema, agent gateway/runner protocol or deployment scripts require explicit coordination.

## 6. L3 / model routing

Prepared L3:

- `S001` → `docs/implementation/v0.3/l3/S001_admin-bootstrap.md`
- `D001` → `docs/implementation/v0.3/l3/D001_eip-reconciliation.md`
- `D002` → `docs/implementation/v0.3/l3/D002_node-image-durability.md`
- `D003` → `docs/implementation/v0.3/l3/D003_sqlite-single-active.md`
- `W001` → `docs/implementation/v0.3/l3/W001_woodpecker-adapter.md`
- `I001` → `docs/implementation/v0.3/l3/I001_worker-image.md`
- `V001` → `docs/implementation/v0.3/l3/V001_validation-harness.md`
- `E001` → `docs/implementation/v0.3/l3/E001_execution-delivery-contract.md`

N001/N002, E002 and INT001 require post-contract/final-freeze L3 or JIT Execution Packs.

Lower-cost models are used only after Task Pack/contract/tests bind their freedom. Exact-base implementation maps/test/failure matrices belong to JIT Execution Packs generated when implementation Tasks become READY.

## 7. Final Task Issue materialization rule

When #29 resolves the remaining R001 evidence-adoption gate:

1. adopt exact R001 disposition into L2/addendum if review permits;
2. activate/finalize N001 assumptions;
3. record E001 contract status and E002 activation requirement;
4. freeze this Task DAG checkpoint;
5. revision/freeze applicable Task Packs/registry;
6. materialize one stable GitHub Task Issue per required concern;
7. encode native Issue Dependencies when capability exists;
8. create JIT implementation branches only when READY;
9. generate exact-base Execution Pack at that point;
10. keep #24/future research outside v0.3 release DAG.

No textual dependency edge is claimed as native GitHub dependency unless actually created.

Task PASS is not Release PASS. Version Closure remains downstream of INT001, exact-SHA VAL001, required reviews, Critical Journeys and release qualification.