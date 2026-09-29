# Task DAG — runx / ECF v0.3

Status: **DRAFT / PARTIAL-L2 / PRE-FREEZE — SCOPE FROZEN 2026-09-29**  
Planning baseline: `main@a6e38788bc3dbbdce2534bb4bed0ca02bc9867b5`  
Integration branch: `version/v0.3.0`  
Product/Scope: `docs/PRD-v0.3-SCOPE-AUTHORITY.md`  
Primary L2: `docs/L2-ARCHITECTURE-EVIDENCE-v0.3.md`  
L2 research addendum: `docs/L2-ARCHITECTURE-EVIDENCE-v0.3-RESEARCH-ADDENDUM-2026-09-29.md`  
Task Pack registry: `docs/implementation/v0.3/TASK_PACKS.json`  
Stage-2 closeout controller: `docs/implementation/v0.3/STAGE2-CLOSEOUT-CONTROLLER.md`  
Standard: `v4.0.0@88aa35a6ac6ceec859c7c1d9114828873842c0c5`

## 0. Freeze / materialization rule

This DAG is intentionally **not yet a fully frozen execution DAG**.

G001 / Issue #11 is complete: canonical v0.3 Product/Scope authority now exists and explicitly freezes v0.3 as a production-hardening / release-qualification release with:

- no multi-active/HA requirement;
- no hostile multi-tenant sandbox requirement;
- no persistent Environment/Workspace/Snapshot requirement;
- no exactly-once Job guarantee;
- no re-platforming requirement.

Two Stage-2 executable architecture prerequisites remain unresolved:

1. real network hard-gate architecture evidence — E3 Research Demo Issue #12;
2. assignment redelivery / ambiguous execution evidence — E2 Research Demo Issue #25.

Rules before final freeze:

- frozen Product/Scope in `docs/PRD-v0.3-SCOPE-AUTHORITY.md` is authoritative; implementation must not expand it;
- network production Tasks MUST NOT be READY before #12 resolves U-01 and L2 adopts the result;
- execution-delivery/fencing production changes MUST NOT be invented before #25 resolves U-08 and L2 adopts the result;
- static research #13–#24 may refine architecture questions, but is non-blocking unless a finding is explicitly elevated into a material current UNKNOWN;
- future Environment/Workspace/Snapshot work in #24 is outside the v0.3 release DAG.

Issues #12 and #25 are already materialized because they are Stage-2 prerequisite work. Implementation Task Packs exist as PRE-FREEZE planning authority, but implementation Task Issues/branches wait for final L2 + Task DAG freeze.

## 1. Planning DAG

| Task | Issue | Lane | Depends On | Parallel | Risk | Input / Reference | Output | Acceptance | Model / Executor | Required Validation | Review Policy | Status |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| **G001 Restore canonical v0.3 scope/PRD authority** | #11 | governance | — | completed | High planning | missing prompt/PRD facts; current README/Architecture/L2 | `docs/PRD-v0.3-SCOPE-AUTHORITY.md` + L2 adoption | goals/scope/out-of-scope/HA/isolation/release gates/provenance explicit | high-capability Web/planner | docs consistency | recommended | **DONE** |
| **R001 E3 real network hard-gate Research Demo** | #12 | network-research | — | with R002 | High | L2 U-01; real private worker/gateway path; #13/#20/#21 evidence | exact-SHA Research Demo report + KEEP/ADAPT/DROP | real allow/deny/metadata/budget/restart/current-policy scenarios; What NOT proven | Local/Build Host + high-capability reviewer | E3 real environment | required evidence review | OPEN |
| **R002 E2 assignment redelivery / duplicate-execution Research Demo** | #25 | execution-research | — | with R001 | Critical semantics | L2 addendum U-08; CP assignment store/gateway; AgentLoop/JobRunner; #13/#19/#21/#22 | exact-SHA Research Demo report + PASS/FAIL/BLOCKED + architecture routing | delayed/lost Preparing, duplicate delivery, restart/ambiguity scenarios prove one immutable assignment cannot silently create duplicate execution/effect | strong coding/research model + independent reviewer | E2 real protocol/integration with deterministic effect counter | **required evidence review** | OPEN |
| **S001 Remove unsafe admin bootstrap default and add exposure fail-closed guard** | planned | security | frozen Product/Scope + ADR-010 | with D001/D002/D003/W001/I001/V001 after freeze | High | `packages/admin/src/users.ts`, CP/admin auth config, Issue #9 | secure bootstrap secret flow + regression tests + operator docs | no reusable `admin/admin`; first-use secret random or explicit; public bind cannot silently start insecure; no secret logging | strong contract + bounded builder | focused auth/session/API tests + bind/config integration | **required** | PLANNED |
| **D001 Make break-glass EIP ownership restart-reconcilable** | planned | provider-durability | frozen Product/Scope + ADR-003/010 | with hardening lanes after freeze | High | provider SSH/EIP lifecycle + known review limitation; #15/#16 | durable or reconstructable EIP ownership and safe close/reconcile | restart cannot silently orphan owned EIP; foreign resources protected; recovery evidence inspectable | strong contract + bounded builder | unit/focused integration; real-provider tuple at release | **required** | PLANNED |
| **D002 Persist/reconcile NodeImage registry activation state** | planned | control-plane-durability | frozen Product/Scope + ADR-007/010 | with hardening lanes after freeze | Medium-High | node-image registry/admin flow; #16 | durable image revision registry + restart reconstruction | active revision survives restart or deterministically reconstructs; stale/unknown revision fails closed | lower-cost after contract/tests fixed | SQLite reopen/restart integration + registry tests | **required** | PLANNED |
| **D003 Enforce single-active SQLite operational boundary and recovery path** | planned | control-plane-durability | frozen Product decision `HA=NO` + ADR-005 | with hardening lanes after freeze | High | `Store`, `SqliteStore`, operations docs | explicit single-active guard + backup/reopen/recovery behavior + docs | second active deployment prevented or explicitly unsupported; recovery tested; no false HA claim | strong contract + bounded builder | separate-process SQLite reopen/lock/recovery local evidence | **required** | PLANNED |
| **W001 Harden Woodpecker 3.18 adapter invariants and bootstrap contract** | planned | woodpecker | frozen Product/Scope + ADR-007 | with hardening lanes after freeze | Medium | `packages/woodpecker`; Issues #6/#7 | version-adapter tests/guards + deterministic bootstrap checks | labels/registration/PATCH/env/max-workflows/rollback semantics regression-covered | lower-cost preferred | local Woodpecker 3.18 stack + focused tests | recommended | PLANNED |
| **I001 Make Alpine worker image provenance/bootstrap reproducible** | planned | image-platform | frozen Product/Scope + ADR-008 | with hardening lanes after freeze | High | image scripts/manifests; Issues #1/#4/#5/#8 | reproducible manifest/provenance + deterministic bootstrap validation | exact base/image inputs recorded; root/SSH/agent/no-public-IP assumptions tested; revision traceable | Local/Build Host or lower-cost mechanics | shell/static checks + real Aliyun boot smoke | required if release behavior changes; otherwise recommended | PLANNED |
| **V001 Prepare failure-focused validation harness and evidence schemas** | planned | validation | frozen ADRs + U-01/U-08 scenario definitions | with research/hardening | Medium | current tests/VERIFICATION; defects #1–#10; #12/#25 | reusable deterministic fixtures + release evidence schema | provider timeout/transient state/restart/security/network + assignment redelivery/stale result/ambiguous dispatch/no-replay covered | lower-cost preferred | clean-checkout local tests; no false E3 claim | recommended | PLANNED |
| **E001 Freeze execution-delivery/fencing contract** | conditional | execution-contract | **R002 resolved + result adopted into L2** | serialize contract edits | Critical if activated | #25 + #13/#19/#21/#22 | `NO_CHANGE_REQUIRED` or frozen identity/dedupe/fencing/recovery contract | successor retry vs redelivery vs ambiguous start vs stale result explicit; no exactly-once claim | Strong architecture model | contract/adversarial tests | **required if activated** | CONDITIONAL_ON_R002 |
| **E002 Implement execution-delivery/fencing repair** | conditional | execution-core | **E001 only if production change required** | disjoint from N002 where possible | Critical if activated | frozen E001 | focused CP/Agent/store/runner repair + regressions | immutable assignment cannot create duplicate effect; external-side-effect policy not bypassed; stale execution fenced | strong seed + bounded builder | focused fault-injection matching #25 + relevant regression | **required if activated** | CONDITIONAL_ON_E001 |
| **N001 Freeze network enforcement contract/evidence model** | planned | network-contract | **R001 resolved/adopted into L2** | serialize network contract edits | Critical | ADR-006 + #12 + #13/#20/#21 | policy-revision/enforcement-readiness/events/counters/outcome contract | contract matches proven mechanism; enforcement bound/current before Runtime READY where supported; fail-closed explicit | Strong architecture model | contract/unit/adversarial tests | **required** | BLOCKED_ON_R001 |
| **N002 Implement real network enforcement boundary** | planned | network-core | N001 | internal parallelism only on disjoint files | Critical | frozen N001 + proven E3 mechanism | production gateway/worker/CP enforcement | egress class, metadata deny, byte/cost action/failure match frozen contract | strong seed + Local/Build Host/bounded builder | focused tests + repeated E3 tuple | **required** | BLOCKED_ON_N001 |
| **INT001 Converge production wiring/config/migrations** | planned | integration | S001,D001,D002,D003,W001,I001,N002,V001 + **R002 gate closed (E002 if activated)** | serialize central composition | Critical | all accepted upstream contracts/implementations | dependency-complete candidate on `version/v0.3.0` | no duplicate authorities; migrations/startup coherent; execution/network gates closed; full local suite green | Strong integration plan + bounded builder | `pnpm typecheck`; `pnpm test`; startup/restart/failure CJ | **required** | BLOCKED |
| **VAL001 Exact-SHA release-candidate validation** | planned | validation | INT001 | provider tuples may execute in parallel | Critical release | dependency-complete candidate exact SHA | Validation Tuple evidence set | Aliyun/Tencent lifecycle, private worker, network hard gate, Woodpecker, restart/reconciliation, auth/bootstrap and activated execution-delivery CJs truthfully PASS/FAIL/BLOCKED | Local/Build Host validators | real required tuples; no validation-dispatch source mutation | NOT_APPLICABLE | BLOCKED |
| **C001 Documentation reconciliation + Version Closure** | planned | closure | VAL001 + required Reviews | after evidence complete | High release | exact candidate + validation/review evidence | truthful docs + closure result | stale claims removed; research/future ADR boundaries explicit; Task PASS != Release PASS | high-capability Web/controller | docs consistency + Release checklist | recommended for docs; closure is controller decision | BLOCKED |

## 2. Dependency graph

```text
Stage-2 executable evidence (parallel)

R001 #12 ------------------------------> N001 -> N002 --------+
                                                               |
R002 #25 ----+                                                |
             +--> PASS / NO_CHANGE_REQUIRED ------------------+
             |                                                |
             +--> change required -> E001 -> E002 ------------+--> EXECUTION GATE CLOSED
                                                               |
S001 ----------------------------------------------------------+
D001 ----------------------------------------------------------+
D002 ----------------------------------------------------------+
D003 ----------------------------------------------------------+
W001 ----------------------------------------------------------+
I001 ----------------------------------------------------------+
V001 ----------------------------------------------------------+
                                                               v
                                                            INT001
                                                               |
                                                               v
                                                            VAL001
                                                               |
                                                               v
                                                             C001
```

Interpretation:

- G001/#11 is complete and no longer blocks the DAG.
- R001 and R002 are the only remaining Stage-2 architecture-evidence blockers.
- R002 PASS may close the execution gate without E001/E002 if L2 concludes current protocol is sufficient and only regression coverage is needed.
- R002 FAIL does not authorize a patch by itself; L2 first classifies the defect and E001 freezes the contract.
- N001 is now blocked only by R001/#12.
- D003 is no longer blocked: Product authority explicitly freezes `HA=NO` for v0.3, so single-active SQLite hardening is the selected architecture.
- S001/D001/D002/D003/W001/I001/V001 Task Packs may be refined now, but production Task Issues/branches still wait for final DAG freeze under Stage 2.5.
- INT001 owns shared composition convergence.

## 3. Research sidecar routing — #13 to #24

These Issues are evidence-producing research, not automatically release Tasks.

| Issue | Research | v0.3 routing | Blocking? |
|---|---|---|---|
| #13 | Cloudflare Computer | feeds #12 egress-before-ready, #25/#19 execution ambiguity; future Workspace -> #24 | only through #12/#25 |
| #14 | Landscape index | research authority/index | No |
| #15 | GARM | D001/D002/provider/pool reconciliation reference | No |
| #16 | Taskcluster Worker Manager | D001/D002/D003/V001 provision-vs-reconcile patterns | No |
| #17 | GitLab Fleeting | future PoolPolicy/capacity/reuse vocabulary | No |
| #18 | SkyPilot | infra failure != Job replay; provider eligibility/placement fallback | No unless elevated |
| #19 | Nomad | allocation/execution identity evidence for U-08/#25/E001 | supports #25 only |
| #20 | E2B Runtime | #12 comparison + future hostile isolation/snapshot -> #24 | No |
| #21 | DSec | #12 network readiness, #25 execution lifetime, node-local admission candidate | #12/#25 only; NodeAdmission conditional |
| #22 | AgentENV | snapshot/runtime identity -> #24; comparative #25 input | No |
| #23 | vendor execution-fabric convergence | cross-system static evidence; extension seams | No |
| #24 | Environment/Workspace/Snapshot future ADR | explicitly outside v0.3 Product scope | No |

### Conditional NodeAdmission route

DSec #21 strongly motivates cluster placement + node-local final admission, but current runx already has atomic Control Plane pool-ledger allocation and single-concurrency Agent execution. No production NodeAdmission Task is created solely by analogy.

If #21/source analysis proves a current safety/correctness defect caused by stale node observations or local resource pressure:

```text
material UNKNOWN
-> focused Research Demo if static evidence insufficient
-> L2 amendment
-> contract Task
-> implementation Task
```

## 4. Maximum safe parallelism after freeze

After R001/R002 resolve without contradicting the retained architecture, safe implementation lanes are approximately:

```text
Lane A: S001 security
Lane B: D001 break-glass reconciliation
Lane C: D002 node-image durability
Lane D: D003 SQLite operational boundary
Lane E: W001 Woodpecker adapter
Lane F: I001 image pipeline
Lane G: V001 validation harness
Lane H: N001 -> N002 network chain
Lane I: E001 -> E002 only if #25 activates it
```

Dispatch only when ownership/write-sets remain disjoint. Shared edits to contracts, central config, `packages/cli`, DB schema, agent gateway/runner protocol or deployment scripts require explicit coordination.

## 5. Review policy rationale

`required` is reserved for:

- security/auth/bootstrap (`S001`);
- destructive/external-resource recovery (`D001`);
- persistent state/data integrity (`D002`, `D003`);
- execution ambiguity/side-effect safety (`R002`, `E001`, `E002` if activated);
- network security/public contracts (`R001`, `N001`, `N002`);
- high-blast-radius convergence (`INT001`);
- release-affecting worker image changes (`I001` when candidate behavior changes).

`recommended` is used for medium-risk adapter/docs/test concerns. Validation remains mandatory regardless of Review Policy.

## 6. L3 / model-routing recommendation

Task Pack registry and per-task packs are authoritative planning inputs under `docs/implementation/v0.3/`.

Prepared focused/compact L3 Implementation Evidence is already durable for:

- `S001` — `docs/implementation/v0.3/l3/S001_admin-bootstrap.md`;
- `D001` — `docs/implementation/v0.3/l3/D001_eip-reconciliation.md`;
- `D002` — `docs/implementation/v0.3/l3/D002_node-image-durability.md`;
- `D003` — `docs/implementation/v0.3/l3/D003_sqlite-single-active.md`;
- `W001` — `docs/implementation/v0.3/l3/W001_woodpecker-adapter.md`;
- `I001` — `docs/implementation/v0.3/l3/I001_worker-image.md`;
- `V001` — `docs/implementation/v0.3/l3/V001_validation-harness.md`.

Post-research L3 remains required before dispatch for:

- `E001/E002` if activated — assignment/execution identity, dedupe/no-replay and failure handling;
- `N001/N002` — network security/public contract and real enforcement derived from #12 evidence;
- `INT001` — cross-package convergence after upstream contracts freeze.

Lower-cost models are preferred only after Task Pack/contract/tests bound their freedom. Exact-base implementation maps, test/failure matrices and semantic/interface seeds belong to the JIT Execution Pack generated when the Task becomes READY.

## 7. Final Task Issue materialization rule

Use `docs/implementation/v0.3/STAGE2-CLOSEOUT-CONTROLLER.md` as the deterministic closeout route when #12/#25 return evidence.

When both #12/#25 resolve their architecture-evidence roles with decision-grade evidence adopted into L2:

1. update L2/addendum with exact dispositions;
2. remove/resolve conditional E001/E002 if not required, or activate/freeze E001 before E002 if required;
3. update N001/N002 assumptions from the proven #12 result;
4. freeze this Task DAG checkpoint;
5. revision/freeze the applicable Task Packs and registry;
6. materialize each required implementation row as one stable Task Issue referencing its Task Pack;
7. encode blocked-by relations using GitHub Issue Dependencies when a capable executor is available;
8. create JIT task branches only when each Task becomes READY;
9. generate/bind exact-base Execution Pack at that point;
10. dispatch Builder/Validator/Reviewer only from current GitHub facts;
11. preserve #24 and other future research outside the v0.3 release DAG.

The current connector used for this planning session does not expose native Issue Dependency mutation, so this document does **not** claim textual dependency edges are already the canonical live GitHub DAG.