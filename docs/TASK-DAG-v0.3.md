# Task DAG — runx / ECF v0.3

Status: **DRAFT / PARTIAL-L2 / PRE-FREEZE — REFINED 2026-09-29**  
Planning baseline: `main@a6e38788bc3dbbdce2534bb4bed0ca02bc9867b5`  
Integration branch: `version/v0.3.0`  
Primary L2: `docs/L2-ARCHITECTURE-EVIDENCE-v0.3.md`  
L2 research addendum: `docs/L2-ARCHITECTURE-EVIDENCE-v0.3-RESEARCH-ADDENDUM-2026-09-29.md`  
Standard: `v4.0.0@88aa35a6ac6ceec859c7c1d9114828873842c0c5`

## 0. Freeze / materialization rule

This DAG is intentionally **not yet a fully frozen execution DAG**.

Three Stage-2 prerequisites now remain unresolved:

1. product/scope authority restoration — Issue #11;
2. real network hard-gate architecture evidence — E3 Research Demo Issue #12;
3. assignment redelivery / ambiguous execution evidence — E2 Research Demo Issue #25.

The third prerequisite was added after source-level Task-DAG refinement found a material failure-semantics UNKNOWN in the current assignment protocol. `SqliteStore.nextAssignment()` may redeliver a delivered assignment while the Job is still `Acquiring`, while the Agent runner currently queues every received assignment. Issue #25 exists to prove whether the current protocol already prevents duplicate underlying execution/effects or requires a repair.

Rules before final freeze:

- new product semantics MUST NOT be invented before #11 establishes scope authority;
- network production Tasks MUST NOT be READY before #12 resolves U-01 and L2 adopts the result;
- execution-delivery/fencing production changes MUST NOT be invented before #25 resolves U-08 and L2 adopts the result;
- static research #13–#24 may refine architecture questions, but is non-blocking unless a finding is explicitly elevated into a material current UNKNOWN;
- future Environment/Workspace/Snapshot work in #24 is outside the v0.3 release DAG unless #11 explicitly brings it into scope.

Issues #11, #12 and #25 are already materialized because they are Stage-2 prerequisite work. Remaining implementation rows are planning contracts until L2 and this DAG are frozen.

## 1. Planning DAG

| Task | Issue | Lane | Depends On | Parallel | Risk | Input / Reference | Output | Acceptance | Model / Executor | Required Validation | Review Policy | Status |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| **G001 Restore canonical v0.3 scope/PRD authority** | #11 | governance | — | with R001/R002 | High planning | missing prompt/PRD facts; current README/Architecture | canonical v0.3 scope authority + required L2 amendments | goals/scope/out-of-scope/HA/isolation/release gates explicit; provenance preserved | high-capability Web/planner | docs consistency against current repo | recommended | OPEN |
| **R001 E3 real network hard-gate Research Demo** | #12 | network-research | — | with G001/R002 | High | L2 U-01; real private worker/gateway path; #13/#20/#21 evidence | exact-SHA Research Demo report + KEEP/ADAPT/DROP | real allow/deny/metadata/budget/restart/current-policy scenarios; What NOT proven | Local/Build Host + high-capability reviewer | E3 real environment | required evidence review | OPEN |
| **R002 E2 assignment redelivery / duplicate-execution Research Demo** | #25 | execution-research | — | with G001/R001 | Critical semantics | L2 addendum U-08; CP assignment store/gateway; AgentLoop/JobRunner; #13/#19/#21/#22 | exact-SHA Research Demo report + PASS/FAIL/BLOCKED + architecture routing | delayed/lost Preparing, duplicate delivery, restart/ambiguity scenarios prove one immutable assignment cannot silently create duplicate execution/effect | strong coding/research model + independent reviewer | E2 real protocol/integration with deterministic effect counter | **required evidence review** | OPEN |
| **S001 Remove unsafe admin bootstrap default and add exposure fail-closed guard** | planned | security | frozen ADR-010; final scope freeze | with D001/D002/D003/W001/I001/V001 | High | `packages/admin/src/users.ts`, CP/admin auth config, Issue #9 | secure bootstrap secret flow + regression tests + operator docs | no reusable `admin/admin`; first-use secret random or explicit; public bind cannot silently start insecure; no secret logging | strong coding model | focused auth/session/API tests + bind/config integration | **required** | PLANNED |
| **D001 Make break-glass EIP ownership restart-reconcilable** | planned | provider-durability | frozen ADR-003/010; final scope freeze | with S001/D002/D003/W001/I001/V001 | High | provider SSH/EIP lifecycle + known review limitation; #15/#16 patterns | durable or reconstructable EIP ownership and safe close/reconcile | restart cannot silently orphan owned EIP; foreign resources protected; recovery evidence inspectable | strong coding model | unit/focused integration; real-provider tuple at release | **required** | PLANNED |
| **D002 Persist/reconcile NodeImage registry activation state** | planned | control-plane-durability | frozen ADR-007/010; final scope freeze | with S001/D001/D003/W001/I001/V001 | Medium-High | node-image registry/admin flow; #16 reconciliation patterns | durable image revision registry + restart reconstruction | active revision survives restart or deterministically reconstructs; stale/unknown revision fails closed | coding model | SQLite reopen/restart integration + registry tests | **required** | PLANNED |
| **D003 Enforce single-active SQLite operational boundary and recovery path** | planned | control-plane-durability | **G001 confirms no HA requirement** + ADR-005 | with other hardening lanes after freeze | High | `Store`, `SqliteStore`, operations docs | explicit single-active guard + backup/reopen/recovery behavior + docs | second active deployment prevented or explicitly unsupported; recovery tested; no false HA claim | strong coding model | separate-process SQLite reopen/lock/recovery local evidence | **required** | BLOCKED_ON_G001 |
| **W001 Harden Woodpecker 3.18 adapter invariants and bootstrap contract** | planned | woodpecker | ADR-007; final scope freeze | with hardening lanes | Medium-High | `packages/woodpecker`; Issues #6/#7; current 3.18 behavior | version-adapter tests/guards + deterministic bootstrap checks | labels/registration/PATCH/env/max-workflows/rollback semantics regression-covered | coding model + local execution agent | local Woodpecker 3.18 stack + focused tests | recommended | PLANNED |
| **I001 Make Alpine worker image provenance/bootstrap reproducible** | planned | image-platform | ADR-008; final scope freeze | with hardening lanes | Medium-High | image scripts/manifests; Issues #1/#4/#5/#8 | reproducible manifest/provenance + deterministic bootstrap validation | exact base/image inputs recorded; root/SSH/agent/no-public-IP assumptions tested; image revision traceable | Local/Build Host | shell/static checks + real Aliyun boot smoke | required if release behavior changes; otherwise recommended | PLANNED |
| **V001 Prepare failure-focused validation harness and evidence schemas** | planned | validation | frozen ADRs + U-01/U-08 scenario definitions | with hardening/research | Medium | current tests/VERIFICATION; defects #1–#10; #12/#25 scenarios | reusable deterministic fixtures + release evidence schema | covers provider timeout/transient state/restart/security/network plus assignment redelivery, stale result, ambiguous dispatch/no-replay; exact identities preserved | lower-cost coding model acceptable; strong review | clean-checkout local tests; does not claim E3 PASS itself | recommended | PLANNED |
| **E001 Freeze execution-delivery/fencing contract** | conditional | execution-contract | **R002 resolved + result adopted into L2** | serialize with competing execution-contract edits | High/Critical if activated | #25 result + #13/#19/#21/#22 | either `NO_CHANGE_REQUIRED` or frozen assignment/execution identity + dedupe/fencing/recovery contract | distinguishes assignment redelivery, successor retry, ambiguous start, stale result, and optional runtime-incarnation identity without claiming general exactly-once | high-capability architecture model | contract/adversarial tests | **required if activated** | CONDITIONAL_ON_R002 |
| **E002 Implement execution-delivery/fencing repair** | conditional | execution-core | **E001 only if E001 requires production change** | disjoint from N002 where possible | Critical if activated | frozen E001 contract | focused CP/Agent/store/runner implementation + regressions | same immutable assignment cannot create duplicate effect; external side-effect policy cannot be bypassed by delivery ambiguity; stale execution fenced | strong coding model + Build Host/local integration | focused fault-injection integration matching #25 + full relevant tests | **required if activated** | CONDITIONAL_ON_E001 |
| **N001 Freeze network enforcement contract/evidence model** | planned | network-contract | **G001 + R001 resolved/adopted into L2** | no parallel competing network-contract edits | High | updated ADR-006 + #12 result + #13/#20/#21 | contract for policy revision, enforcement readiness/events/counters/outcome | contract matches proven mechanism; enforcement bound/current before Runtime READY where supported; fail-closed semantics explicit | high-capability model | contract/unit/adversarial tests | **required** | BLOCKED_ON_G001_R001 |
| **N002 Implement real network enforcement boundary** | planned | network-core | N001 | internal parallelism only on disjoint files | Critical | frozen N001 contract + proven E3 mechanism | production gateway/worker/CP enforcement implementation | egress class, metadata deny, byte/cost action and failure behavior match frozen contract; evidence complete | strong coding model + Build Host | focused tests + repeated E3 tuple matching R001 boundary | **required** | BLOCKED_ON_N001 |
| **INT001 Converge production wiring/config/migrations** | planned | integration | S001,D001,D002,D003,W001,I001,N002,V001 fixtures + **R002 execution gate closed (E002 if activated)** | serialize central composition | Critical | all accepted contracts/implementations | dependency-complete candidate on `version/v0.3.0` | no duplicate config authorities; migrations/startup coherent; execution/network gates closed; full local suite green | high-capability integration model | `pnpm typecheck`; `pnpm test`; startup/restart/failure CJ | **required** | BLOCKED |
| **VAL001 Exact-SHA release-candidate validation** | planned | validation | INT001 | provider tuples may execute in parallel | Critical release | dependency-complete candidate exact SHA | Validation Tuple evidence set | Aliyun/Tencent lifecycle, private worker, network hard gate, Woodpecker, restart/reconciliation, auth/bootstrap, and activated execution-delivery CJs truthfully PASS/FAIL/BLOCKED | Local/Build Host validators | real required tuples; no validation-dispatch code modification | NOT_APPLICABLE | BLOCKED |
| **C001 Documentation reconciliation + Version Closure** | planned | closure | VAL001 + required Reviews | after evidence complete | High release | exact candidate + validation/review evidence | truthful README/Architecture/Operations/Verification + closure result | stale claims removed; research/future ADR boundaries explicit; Release Qualification aggregates required gates; Task PASS != Release PASS | high-capability Web/controller | docs consistency + Release Standard checklist | recommended for docs; closure is controller decision | BLOCKED |

## 2. Dependency graph

```text
Stage-2 prerequisites (parallel)

G001 #11 --------------------------+
                                   |
R001 #12 ----------------------+   |
                               |   |
R002 #25 ----+                 |   |
             |                 |   |
             +--> if PASS -----|---|------------------+
             |                 |   |                  |
             +--> if change --> E001 -> E002 ---------+--> EXECUTION GATE CLOSED
                               |                      |
G001 + R001 ------------------> N001 -> N002 ---------+
                                                      |
S001 -------------------------------------------------+
D001 -------------------------------------------------+
D002 -------------------------------------------------+
G001 -> D003 -----------------------------------------+
W001 -------------------------------------------------+
I001 -------------------------------------------------+
V001 -------------------------------------------------+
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

- G001, R001 and R002 are intentionally parallel Stage-2 work.
- R002 PASS may close the execution gate without E001/E002 production change if L2 concludes current identities/protocol are sufficient and only regression coverage is needed.
- R002 FAIL does not automatically authorize a code patch. L2 first decides whether the defect is narrow assignment dedupe or a broader Execution/RuntimeInstance identity problem; E001 then freezes the contract.
- D003 specifically waits for G001 because HA/multi-active product requirements would reopen persistence architecture.
- N001 is the convergence point for product scope + executable network evidence.
- S001/D001/D002/W001/I001/V001 are known hardening/validation concerns whose design can be refined now, but Task Issues/branches wait for final DAG freeze.
- INT001 owns shared composition convergence; upstream lanes should avoid competing edits to central config, DB schema and composition roots.

## 3. Research sidecar routing — #13 to #24

These Issues are evidence-producing research, not automatically release Tasks.

| Issue | Research | v0.3 routing | Blocking? |
|---|---|---|---|
| #13 | Cloudflare Computer | feeds #12 egress-before-ready, #25/#19 execution ambiguity; future Workspace concepts -> #24 | only through explicitly elevated #12/#25 |
| #14 | Landscape index | research authority/index only | No |
| #15 | GARM | D001/D002/provider/pool reconciliation reference | No |
| #16 | Taskcluster Worker Manager | D001/D002/D003/V001 provision-vs-reconcile patterns | No |
| #17 | GitLab Fleeting | future PoolPolicy/capacity/reuse vocabulary | No |
| #18 | SkyPilot | infra failure != Job replay; provider eligibility/placement fallback | No, unless new current UNKNOWN is elevated |
| #19 | Nomad | allocation/execution identity evidence for U-08/#25/E001 | supports blocking #25, not independently blocking |
| #20 | E2B Runtime | #12 comparison + future hostile isolation/snapshot -> #24 | No |
| #21 | DSec | #12 network readiness, #25 execution lifetime, node-local admission candidate | #12/#25 only; NodeAdmission remains conditional |
| #22 | AgentENV | snapshot/runtime identity evidence -> #24; comparative input to #25 | No |
| #23 | vendor execution-fabric convergence | cross-system static evidence; extension-seam guidance | No |
| #24 | Environment/Workspace/Snapshot future ADR | explicitly outside v0.3 release scope unless #11 says otherwise | No |

### Conditional NodeAdmission route

DSec #21 strongly motivates cluster placement + node-local final admission, but current runx already has atomic Control Plane pool-ledger allocation and single-concurrency Agent execution. No production NodeAdmission Task is created yet.

If #21/source analysis proves a current safety/correctness defect caused by stale node observations or local resource pressure, the sequence is:

```text
material UNKNOWN
-> focused Research Demo if static evidence insufficient
-> L2 amendment
-> contract Task
-> implementation Task
```

Do not add a NodeAdmission feature solely because DSec uses one at much larger scale.

## 4. Maximum safe parallelism after freeze

After G001/R001/R002 resolve without contradicting the retained architecture, safe implementation lanes are approximately:

```text
Lane A: S001 security
Lane B: D001 break-glass reconciliation
Lane C: D002 node-image durability
Lane D: D003 SQLite operational boundary
Lane E: W001 Woodpecker adapter
Lane F: I001 image pipeline
Lane G: V001 validation harness
Lane H: N001 -> N002 network chain (serial at contract boundary)
Lane I: E001 -> E002 execution-delivery chain, only if #25 activates it
```

The number of lanes is not a target. Dispatch only when ownership/write-sets remain disjoint. Shared edits to contracts, central config, `packages/cli`, DB schema, agent gateway/runner protocol or deployment scripts require explicit coordination.

## 5. Review policy rationale

`required` is reserved for concerns matching high-risk triggers:

- security/auth/bootstrap (`S001`);
- destructive/external-resource recovery (`D001`);
- persistent state/data integrity (`D002`, `D003`);
- execution ambiguity/side-effect safety (`R002`, `E001`, `E002` if activated);
- network security/public contracts (`R001`, `N001`, `N002`);
- high-blast-radius convergence (`INT001`);
- release-affecting worker image changes (`I001` when candidate behavior changes).

`recommended` is used for medium-risk adapter/docs/test concerns where independent review adds value but is not automatically a merge blocker.

Validation remains mandatory regardless of Review Policy.

## 6. L3 recommendation

Create focused L3 Implementation Evidence before dispatch for:

- `S001` — bootstrap/exposure security semantics;
- `D001` — provider-resource ownership/reconciliation failure handling;
- `D003` — SQLite single-active locking/recovery;
- `E001/E002` if activated — assignment/execution identity, dedupe/no-replay and failure handling;
- `N001/N002` — network security/public contract and real enforcement;
- `INT001` — cross-package convergence.

L3 remains optional for W001/I001/V001 when the Task Issue plus frozen contracts/tests makes implementation unambiguous.

## 7. Final Task Issue materialization rule

When #11/#12/#25 resolve their authority/evidence roles:

1. update primary L2/addendum first with the exact research dispositions;
2. remove/resolve any conditional tasks that are no longer required;
3. freeze this Task DAG checkpoint;
4. materialize each required implementation row as one stable Task Issue contract;
5. encode blocked-by relations using GitHub Issue Dependencies when a capable executor is available — comments/textual mirrors are not canonical substitutes;
6. use JIT task branches from the then-current `version/v0.3.0` exact SHA;
7. do not create long-lived branches for queued production tasks;
8. dispatch Builder/Validator/Reviewer roles only from current GitHub facts;
9. preserve #24 and other future research outside the v0.3 release DAG unless product authority explicitly changes scope.

The current connector used for this planning session does not expose native Issue Dependency mutation, so this document does **not** claim that textual dependency edges are already the canonical live GitHub DAG.
