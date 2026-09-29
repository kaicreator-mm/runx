# runx / ECF v0.3 — Canonical Product / Scope Authority

Status: **FROZEN PRODUCT/SCOPE AUTHORITY FOR v0.3**  
Established: 2026-09-29  
Repository: `kaicreator-mm/runx`  
Integration branch: `version/v0.3.0`  
Planning baseline: `main@a6e38788bc3dbbdce2534bb4bed0ca02bc9867b5`  
Standard: `kaicreator-mm/ai-development-standard v4.0.0@88aa35a6ac6ceec859c7c1d9114828873842c0c5`

## 0. Provenance

The repository references a frozen `ephemeral-compute-fabric-prd-v0.2-frozen.md` and a requested `docs/TASK-BREAKDOWN-PROMPT-v0.3.md`, but neither artifact is present in the repository at the v0.3 planning baseline. Issue #11 records that no recoverable in-repository source for those missing artifacts was found.

Therefore this document is **not a reconstruction of a missing historical PRD**. It is a newly established v0.3 Product/Scope authority derived conservatively from:

- the currently implemented ECF product surface documented in `README.md` and `docs/ARCHITECTURE.md`;
- the current repository contracts and production-learning evidence;
- `docs/L2-ARCHITECTURE-EVIDENCE-v0.3.md`;
- `docs/L2-ARCHITECTURE-EVIDENCE-v0.3-RESEARCH-ADDENDUM-2026-09-29.md`;
- the v0.3 hardening Task DAG;
- resolved production-learning Issues #1–#10;
- the explicit rule that missing chat/prompt history is not product authority.

This authority intentionally chooses the smallest scope consistent with the implemented product. New feature semantics are not inferred merely because adjacent systems implement them.

## 1. Product intent

v0.3 is a **production-hardening and release-qualification release** for the existing Ephemeral Compute Fabric, not a platform re-write or a new execution product.

The product outcome is:

> Applications and CI integrations can submit bounded ephemeral Jobs to a small ECF control plane, consume fixed capacity first, acquire elastic Aliyun/Tencent capacity when required, execute through private outbound workers, collect evidence/artifacts, and reclaim owned resources safely with truthful security, failure and release semantics.

The primary v0.3 objective is to turn already-implemented capability into a release candidate whose security, recovery, durability, provider lifecycle, worker bootstrap, network enforcement and validation claims are backed by executable evidence.

## 2. v0.3 user/operator outcomes

A successful v0.3 release SHALL let an operator:

1. run Generic Jobs through the existing Control Plane / Scheduler / Lease / Node Agent flow;
2. consume fixed-pool capacity before elastic Spot and bounded on-demand fallback according to existing policy;
3. use the existing Aliyun ECS and Tencent CVM provider paths with deterministic mutation identity and safe cleanup;
4. run normal workers without public inbound exposure, using outbound agent control channels;
5. use the Woodpecker integration as an adapter over ECF capacity rather than as the owner of ECF lifecycle semantics;
6. identify the exact Job/attempt/assignment/lease/runtime-image/node-image evidence associated with execution to the extent supported by the frozen v0.3 contract;
7. restart the single-active control plane without silently losing required owned-resource/image-registry state after v0.3 hardening tasks are complete;
8. bootstrap and expose the admin/control-plane surface without relying on reusable default administrative credentials;
9. observe truthful PASS/FAIL/BLOCKED validation rather than infer release readiness from unit-test or PR success alone.

## 3. In scope

### 3.1 Existing ECF product semantics

- Generic Job submission/status/cancel/log/artifact flow;
- fixed-pool-first placement;
- elastic Spot placement and explicitly allowed on-demand fallback;
- Aliyun and Tencent provider lifecycle support already present in the repository;
- write-ahead Lease intent, deterministic provider operation identity, epoch fencing, deadman/reaper/sweeper recovery;
- outbound private Node Agent topology;
- immutable Runtime digest and NodeImage revision evidence;
- Storage interfaces already implemented by the current product;
- Woodpecker 3.18 integration lane;
- admin/operator surface required to operate the current product.

### 3.2 v0.3 hardening concerns

- secure/fail-closed admin bootstrap and exposure behavior;
- restart-reconcilable ownership for break-glass EIP/resource lifecycle;
- durable/reconstructable NodeImage registry activation state;
- explicit single-active SQLite operational/recovery boundary;
- Woodpecker 3.18 adapter/bootstrap invariants;
- reproducible worker-image provenance/bootstrap evidence;
- failure-focused validation fixtures/evidence schemas;
- real per-job network hard-gate behavior if #12 proves/adopts a production mechanism;
- assignment-delivery/fencing repair only if #25 proves current behavior violates the required v0.3 execution invariant;
- integration, exact-SHA release validation and Version Closure.

## 4. Explicit product decisions

### 4.1 Control-plane HA / multi-active

**NO — not required for v0.3.**

v0.3 is intentionally single-active. The current local SQLite persistence model may be hardened for single-active correctness, restart and recovery, but v0.3 MUST NOT claim active-active or multi-writer HA.

The `Store` abstraction remains an extension seam. A future version may adopt Postgres or another persistence architecture if a future frozen Product authority requires multi-node HA.

### 4.2 Hostile / untrusted multi-tenant execution

**NO — not required for v0.3.**

Docker-socket / trusted worker capacity is explicitly a trusted execution boundary. v0.3 MUST NOT claim hostile-code sandbox isolation or secure multi-tenant containment.

microVM/gVisor/Kata/Firecracker-class isolation requires a future Product + Architecture decision and separate executable security evidence.

### 4.3 Persistent Environment / Workspace / Snapshot

**NO — not required for v0.3.**

Persistent workspace identity, pause/resume, snapshot/fork, distributed snapshot storage and generalized environment portability remain future research under Issue #24.

### 4.4 Exactly-once Job execution

**NO — not a v0.3 guarantee.**

Generic Job semantics remain at-least-once. Automatic retry remains allowed only for work whose declared side-effect policy permits it. External side effects MUST NOT become automatically replayable merely to simplify recovery.

Issue #25 may require a narrower assignment-delivery/fencing repair so one immutable assignment is not accidentally duplicated by protocol ambiguity. Such a repair does not create a general exactly-once guarantee.

### 4.5 Re-platforming

**NO — not in scope for v0.3.**

Do not replace ECF with Kubernetes, Nomad, an upstream CI autoscaler, a generic serverless platform, E2B, DSec, AgentENV, or another scheduler/runtime solely because external research demonstrates mature patterns.

External systems may provide architecture evidence; adoption still requires a runx-specific frozen decision.

## 5. Explicit out of scope

Unless a new Product amendment is explicitly approved, v0.3 excludes:

- active-active/multi-active control plane;
- Postgres migration for HA purposes;
- hostile multi-tenant sandboxing;
- Firecracker/KVM or generalized microVM backend;
- persistent Workspace/Environment/Snapshot/Fork/Pause/Resume product semantics;
- distributed filesystem/image-stack adoption such as 3FS/EROFS/OverlayBD/ublk;
- DAMON/high-density sandbox overcommit optimization;
- new cloud providers beyond the existing Aliyun/Tencent scope;
- rewriting Node Agent in Go/Rust;
- replacing the control plane with Kubernetes/Nomad/another general scheduler;
- replacing ECF lifecycle authority with Woodpecker/GitHub/GitLab autoscaling semantics;
- generalized exactly-once execution;
- unrelated admin/UI feature expansion;
- performance/scale claims not backed by release evidence.

## 6. Required architecture/research gates

The following Stage-2 gates remain mandatory before full v0.3 L2/Task DAG freeze:

1. **R001 / Issue #12** — resolve real per-job network hard-gate UNKNOWN U-01 with E3 evidence and adopt the result into L2;
2. **R002 / Issue #25** — resolve assignment-redelivery / duplicate-execution UNKNOWN U-08 with E2 evidence and adopt the result into L2.

The Product scope decision in this file resolves the former HA scope UNKNOWN: v0.3 does not require multi-active control-plane semantics.

Static landscape research #13–#24 is evidence input, not an automatic release gate. A research item becomes blocking only when a specific current material UNKNOWN is explicitly elevated into L2.

## 7. Required release concerns

Subject to the exact outcome of #12 and #25, the v0.3 release DAG SHALL cover:

- S001 secure admin bootstrap/exposure;
- D001 restart-reconcilable break-glass EIP/resource ownership;
- D002 NodeImage registry durability/reconstruction;
- D003 single-active SQLite boundary/recovery;
- W001 Woodpecker 3.18 adapter/bootstrap hardening;
- I001 worker-image provenance/bootstrap reproducibility;
- V001 failure-focused validation harness/evidence schema;
- N001/N002 network contract + production enforcement when #12 is adopted;
- E001/E002 only if #25 proves a production execution-delivery change is required;
- INT001 integration convergence;
- exact-SHA release validation;
- truthful documentation reconciliation and Version Closure.

## 8. Release blockers / required gates

A v0.3 candidate is not release-qualified while any applicable item below remains unsatisfied:

- #12 architecture evidence and any resulting network implementation path;
- #25 architecture evidence and any resulting execution-delivery repair path;
- required security/auth bootstrap validation;
- required provider ownership/reconciliation validation;
- required persistence/restart/recovery validation;
- required worker-image/bootstrap validation where release behavior changes;
- required Woodpecker integration validation;
- Aliyun/Tencent lifecycle and private-worker critical journeys assigned to release validation;
- real network hard-gate tuple required by the adopted network architecture;
- all `review:required` concerns have valid review evidence;
- exact candidate SHA passes the version-level Validation Tuple set;
- documentation and release claims match observed evidence;
- no Task/PR PASS is substituted for Release PASS.

An unavailable required real-environment gate is `BLOCKED`, not implicitly waived, unless higher-authority Product/Release policy explicitly records an allowed waiver.

## 9. Acceptance criteria

v0.3 Product/Scope is satisfied only when:

1. current ECF Generic Job semantics remain compatible unless an explicit frozen v0.3 contract says otherwise;
2. fixed-pool/elastic provider lifecycle remains explainable and ownership-safe;
3. provider mutations remain idempotent/reconcilable and cleanup is ownership guarded;
4. no reusable `admin/admin`-class bootstrap default remains in supported deployment behavior;
5. operator-owned state required for safe restart is durable or deterministically reconstructable;
6. single-active SQLite limitations are explicit and operationally enforced/tested;
7. worker image/bootstrap provenance is reproducible enough to identify what executed;
8. Woodpecker 3.18 integration behavior required by the release is regression-covered;
9. the adopted network architecture is proven by its required real-boundary evidence and implemented consistently;
10. assignment-delivery ambiguity cannot bypass the declared side-effect/retry authority for the tested failure model;
11. required local and real-environment validation results are bound to exact candidate identity;
12. final docs do not claim HA, hostile multi-tenancy, exactly-once execution, all-cloud coverage, or scale/performance properties not proven by the release evidence.

## 10. Relationship to the implemented v0.2/current baseline

v0.3 is a **successor hardening release** over the current v0.2-derived TypeScript implementation.

It preserves the existing product shape:

```text
Generic Job / Woodpecker
        -> Control Plane
        -> Scheduler / Lease / Evidence
        -> Fixed Pool or Aliyun/Tencent capacity
        -> outbound Node Agent
        -> Runtime / Storage / Network boundary
```

The version may strengthen fail-closed behavior, durability, reconciliation, evidence, bootstrap, network enforcement and execution fencing where required by frozen v0.3 architecture. It MUST NOT silently convert those hardening changes into unrelated product expansion.

## 11. Amendment rule

Changing any of the following requires an explicit Product/Architecture amendment rather than an implementation shortcut:

- v0.3 requiring multi-active HA;
- v0.3 requiring hostile multi-tenant isolation;
- introducing persistent Environment/Workspace/Snapshot semantics;
- changing the Generic Job replay/side-effect contract;
- adding new cloud-provider product support;
- replacing ECF's control-plane/runtime architecture;
- removing a required release blocker/gate.

Implementation Agents and lower-cost models do not have authority to make those amendments.