# Task DAG — runx / ECF v0.3

Status: **DRAFT / PARTIAL-L2**  
Planning baseline: `main@a6e38788bc3dbbdce2534bb4bed0ca02bc9867b5`  
Integration branch: `version/v0.3.0`  
L2: `docs/L2-ARCHITECTURE-EVIDENCE-v0.3.md`  
Standard: `v4.0.0@88aa35a6ac6ceec859c7c1d9114828873842c0c5`

## 0. Freeze / materialization rule

This DAG is intentionally **not yet a fully frozen execution DAG** because L2 has two unresolved prerequisites:

- product/scope authority restoration: Issue #11;
- network hard-gate architecture evidence: Research Demo Issue #12.

Under the pinned standard, network production Tasks must not be marked READY until #12 resolves U-01 and L2 adopts the result. New product-semantic Tasks must not be invented until #11 establishes scope authority.

Issue #11 and #12 are already materialized because they are Stage-2 prerequisite work. Remaining rows are planning contracts and should be materialized into Task Issues + GitHub Issue Dependencies only after their authoritative prerequisites are satisfied.

## 1. Planning DAG

| Task | Issue | Lane | Depends On | Parallel | Risk | Input / Reference | Output | Acceptance | Model / Executor | Required Validation | Review Policy | Code Baseline | Status |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| G001 Restore canonical v0.3 scope/PRD authority | #11 | governance | — | with R001 | High planning | missing prompt/PRD facts; current README/Architecture | canonical v0.3 scope authority + any required L2 amendments | goals/scope/out-of-scope/HA/isolation/release gates explicit; provenance preserved | high-capability Web/planner | docs consistency against current repo | recommended | integration branch | OPEN |
| R001 E3 real network hard-gate Research Demo | #12 | network-research | — | with G001 | High | L2 U-01; real private worker/gateway path | exact-SHA Research Demo report + KEEP/ADAPT/DROP | real allow/deny/metadata/budget/failure scenarios; What NOT proven; exact identities | Local/Build Host + high-capability reviewer | E3 real environment | required evidence review | isolated research branch from fixed baseline | OPEN |
| S001 Remove unsafe admin bootstrap default and add exposure fail-closed guard | planned | security | G001 only if restored scope changes admin semantics; otherwise current A10 | with D001/D002/D003/W001/I001 | High | `packages/admin/src/users.ts`, CP/admin auth config, Issue #9 | secure bootstrap secret flow + regression tests + operator docs | no reusable `admin/admin`; first-use secret random or explicit; public bind cannot silently start insecure; no secret logging | strong coding model | focused auth/session/API tests + bind/config integration | **required** | JIT from current integration SHA | PLANNED |
| D001 Make break-glass EIP ownership restart-reconcilable | planned | provider-durability | frozen ADR-003/010 | with S001/D002/D003/W001/I001 | High | provider SSH/EIP lifecycle + review known limitation | durable or reconstructable EIP ownership and safe close/reconcile | admin/CP restart cannot orphan an EIP without detectable/recoverable ownership; foreign resources protected | strong coding model | unit/focused integration; real-provider tuple at release | **required** | JIT | PLANNED |
| D002 Persist/reconcile NodeImage registry activation state | planned | control-plane-durability | frozen ADR-007/010 | with S001/D001/D003/W001/I001 | Medium-High | node image registry/admin REST/current image flow | durable image revision registry + restart reconstruction | active revision survives restart or is deterministically reconstructed; stale/unknown revisions fail closed | coding model | SQLite reopen/restart integration + image registry tests | **required** | JIT | PLANNED |
| D003 Enforce single-active SQLite operational boundary and recovery path | planned | control-plane-durability | G001 confirms no HA requirement; ADR-005 | with S001/D001/D002/W001/I001 | High | `Store`, `SqliteStore`, operations docs | explicit single-active guard + backup/reopen/recovery behavior + docs | second active writer/deployment is prevented or explicitly unsupported; local-disk requirement clear; recovery tested; no false HA claim | strong coding model | separate-process SQLite reopen/lock/recovery E3-local | **required** | JIT | BLOCKED_ON_G001 |
| W001 Harden Woodpecker 3.18 adapter invariants and bootstrap contract | planned | woodpecker | ADR-007; current Issue #6/#7 evidence | with S001/D001/D002/D003/I001 | Medium-High | `packages/woodpecker`, CP launcher/bootstrap, Woodpecker 3.18 facts | version-adapter tests/guards + deterministic bootstrap checks | labels/agent registration/PATCH replacement/env names/max-workflows/rollback semantics regression-covered; bootstrap syntax validated | coding model + local execution agent | local Woodpecker 3.18 stack + focused tests | recommended | JIT | PLANNED |
| I001 Make Alpine worker image provenance/bootstrap reproducible | planned | image-platform | ADR-008; Issues #1/#4/#5/#8 | with S001/D001/D002/D003/W001 | Medium-High | image scripts, manifests, node image contract | reproducible manifest/provenance + deterministic bootstrap validation | exact base/image inputs recorded; scripts fail fast; root/SSH/agent service and no-public-IP assumptions tested; image revision traceable | Local/Build Host | shell/static checks + real Aliyun boot smoke | **required** if image changes release candidate; otherwise recommended | JIT | PLANNED |
| V001 Prepare failure-focused validation harness and evidence schemas | planned | validation | frozen ADRs; may start before N001/N002 | with hardening lanes | Medium | current tests/VERIFICATION + production defects #1–#10 | reusable scenarios for timeout/transient state/restart/security/network validation | deterministic fixtures; exact identity fields; no hidden weakening; does not claim real-cloud PASS by itself | lower-cost coding model acceptable; strong review | clean-checkout local tests | recommended | no branch if evidence-only; task branch if source changes | PLANNED |
| N001 Freeze network enforcement contract/evidence model | planned | network-contract | **G001 + R001 PASS/FAIL adopted into L2** | no parallel with competing network contract edits | High | updated ADR-006 + Research Demo result | contract for policy revision, enforcement assignment/events/counters/outcome | contract matches proven mechanism and fail-closed semantics; backward compatibility explicit | high-capability model | contract/unit/adversarial tests | **required** | JIT after dependencies | BLOCKED_ON_G001_R001 |
| N002 Implement real network enforcement boundary | planned | network-core | N001 | can parallel internally only on disjoint implementation files after contract freeze | Critical | frozen N001 contract + proven E3 mechanism | production gateway/worker/CP enforcement implementation | egress class, metadata deny, byte/cost action and failure behavior match frozen contract; evidence complete | strong coding model + Build Host | focused tests + repeated E3 tuple matching R001 boundary | **required** | JIT | BLOCKED_ON_N001 |
| INT001 Converge production wiring/config/migrations | planned | integration | S001,D001,D002,D003,W001,I001,N002 (+ V001 fixtures) | serialize central composition | Critical | all accepted upstream contracts/implementations | integrated candidate on `version/v0.3.0` | no duplicate configuration authorities; migrations/startup path coherent; full local suite green | high-capability integration model | `pnpm typecheck`; `pnpm test`; focused startup/restart CJ | **required** | integration branch convergence PR(s), one concern each | BLOCKED |
| VAL001 Exact-SHA release-candidate validation | planned | validation | INT001 | provider tuples may execute in parallel | Critical release | dependency-complete candidate exact SHA | Validation Tuple evidence set | required Aliyun/Tencent lifecycle, private worker, network hard gate, Woodpecker, restart/reconciliation, auth/bootstrap CJs truthfully PASS/FAIL/BLOCKED | Local/Build Host validators | real required tuples; no code modification in validation dispatch | NOT_APPLICABLE | exact candidate SHA | BLOCKED |
| C001 Documentation reconciliation + Version Closure | planned | closure | VAL001 plus required Reviews | after evidence complete | High release | exact candidate + validation/review evidence | truthful README/Architecture/Operations/Verification + closure result | stale claims removed; release qualification aggregates required gates; Task PASS not confused with Release PASS | high-capability Web/controller | docs consistency + Release Standard checklist | recommended for docs; closure is controller decision | version branch | BLOCKED |

## 2. Dependency graph

```text
                 +--> S001 --------+
                 +--> D001 --------+
G001 (#11) ------+--> D002 --------+
   |             +--> D003 --------+
   |             +--> W001 --------+----+
   |             +--> I001 --------+    |
   |                                    |
   +----------------------+             |
                          v             |
R001 (#12) -----------> N001 -> N002 ---+--> INT001 -> VAL001 -> C001

V001 -----------------------------------+
```

Notes:

- G001 and R001 are intentionally parallel: network evidence can be collected against the existing frozen network contract while product authority is restored.
- D003 waits for G001 because HA/multi-active requirements would change its persistence decision.
- S001/D001/D002/W001/I001 are based on already-frozen current-system invariants and known defects; they do not depend on the unresolved network mechanism.
- N001 is the convergence point between product scope and executable network evidence.
- INT001 owns shared composition convergence; upstream lanes should avoid competing edits to central wiring until their contracts stabilize.

## 3. Maximum safe parallelism

After G001 establishes scope without contradicting the frozen current architecture, the safe working set is approximately:

```text
Lane A: S001 security
Lane B: D001 break-glass reconciliation
Lane C: D002 node-image durability
Lane D: D003 SQLite operational boundary
Lane E: W001 Woodpecker adapter
Lane F: I001 image pipeline
Lane G: V001 validation harness preparation
Lane H: R001/N001/N002 network chain (serial at contract boundaries)
```

The number of theoretical lanes is not a target. Dispatch only when ownership/write-sets remain disjoint. Shared edits to contracts, central config, `packages/cli` composition, DB schema or deployment scripts must be coordinated explicitly.

## 4. Review policy rationale

`required` is reserved for concerns matching the standard's risk triggers:

- security/auth/bootstrap (`S001`);
- destructive/external-resource recovery (`D001`);
- persistent state/data integrity (`D002`, `D003`);
- public/security network contracts and enforcement (`N001`, `N002`);
- high-blast-radius convergence (`INT001`);
- release-affecting worker image changes (`I001` when candidate behavior changes).

`recommended` is used for medium-risk integration/docs/test concerns where independent review adds value but is not automatically a merge blocker.

Validation remains mandatory regardless of Review Policy.

## 5. L3 recommendation

Create focused L3 Implementation Evidence before dispatch for:

- `S001` (security bootstrap/exposure semantics);
- `D001` (provider resource ownership/reconciliation failure handling);
- `D003` (SQLite locking/recovery behavior);
- `N001` / `N002` (security/public contract and real enforcement);
- `INT001` (cross-package convergence).

L3 is optional for W001/I001/V001 if the Issue contract plus existing tests/contracts make implementation unambiguous.

## 6. Task issue materialization rule

When G001/R001 resolve their blocking authority/evidence:

1. update L2 first if any Architecture Fact changes;
2. freeze this planning DAG checkpoint;
3. materialize each implementation row as one stable Task Issue contract;
4. encode blocked-by relations using GitHub Issue Dependencies — comments or sub-issues are not substitutes;
5. use JIT task branches from the then-current `version/v0.3.0` exact SHA;
6. do not create long-lived branches for queued tasks;
7. dispatch Builder/Validator/Reviewer roles only from current GitHub facts.

The current GitHub connector available to this planning session does not expose an Issue-Dependency mutation operation, so this document does **not** pretend textual `Depends On` entries are already the canonical live GitHub DAG.
