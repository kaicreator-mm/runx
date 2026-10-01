# runx / ECF v0.4 — Product Requirements Draft

Status: **DRAFT / AWAITING FRESH INDEPENDENT ADVERSARIAL PRODUCT REVIEW**  
Version target: `v0.4.0`  
Integration branch: `version/v0.4.0`  
Baseline: `v0.3.0` tag → `52428a2fdfac78abd11ed4f70525b49b9f71a49e`  
v0.3 release candidate lineage: `bd4237ffe68d4059b8aed3b0c2bb4a3702e653dc` / tree `f0edcdb5e52ec6d764ce88a9d1b20a640e15b9ab`  
Pinned development standard inherited from v0.3: `kaicreator-mm/ai-development-standard v4.0.0@88aa35a6ac6ceec859c7c1d9114828873842c0c5`  
Date: 2026-10-01

> This document is a **PRD Draft, not Frozen Product Authority**. It may be amended by the required product-level adversarial review. L2 Architecture Evidence, Task DAG, implementation Task Packs and production code MUST NOT treat this document as frozen until an explicit post-review freeze checkpoint is recorded.

---

## 0. Provenance and baseline

v0.4 starts from the completed v0.3 release baseline, not from the historical `main` branch.

v0.3 established and release-qualified the existing Ephemeral Compute Fabric product shape:

```text
Generic Job / Woodpecker
        -> Control Plane
        -> Scheduler / Lease / Evidence
        -> Fixed Pool or Aliyun/Tencent capacity
        -> outbound Node Agent
        -> Runtime / Storage / Network boundary
```

The final v0.3 tag records Release Qualification PASS after the VAL001 defect-found → bounded repair → fresh review → VAL002 re-validation cycle. v0.4 therefore treats the following as existing baseline capabilities rather than new product work:

- Generic Job submission/execution/status/log/artifact flow;
- fixed-pool-first placement and elastic Aliyun/Tencent capacity;
- immutable OCI runtime digest semantics;
- durable NodeImage revision authority;
- outbound private Worker / Node Agent execution path;
- assignment redelivery dedupe/fencing under the accepted v0.3 contract;
- real per-job network hard gate on the accepted Linux worker path;
- storage/artifact/cache interfaces already present;
- Woodpecker adapter lane;
- single-active control-plane persistence/recovery boundary;
- admin Web UI and machine APIs already present.

v0.4 is **not** another reliability-hardening release. It is a product-capability release built on the now-qualified v0.3 foundation.

Relevant existing research inputs include runx Issues #13, #19, #20, #21, #22, #23 and #24. Those issues are architecture evidence inputs; they do not automatically expand v0.4 scope.

---

## 1. Product intent

### 1.1 Product Promise

> **A user can provide an existing project/build context containing a Dockerfile, have runx materialize it into an immutable OCI RuntimeRevision, create a persistent Environment from that runtime, execute work, save the workspace, release compute resources, and later resume the same Environment on replacement compute and continue working — with human management performed through the Web UI.**

Short form:

> **Dockerfile Runtime + Persistent Environment + Workspace Continuity + UI-first Management.**

### 1.2 Why v0.4 exists

v0.3 can run Generic Jobs when an immutable OCI runtime image is already available. This leaves two important product gaps:

1. users/projects commonly already express their runtime environment through a Dockerfile, but runx currently expects the resulting OCI image/digest to exist beforehand;
2. v0.3 Jobs are ephemeral; there is no first-class product loop in which a user can retain an Environment/workspace while releasing the underlying compute and later resume work.

v0.4 closes those gaps without replacing the v0.3 execution fabric or inventing a competing image-definition language.

---

## 2. Governing product principles

### P1 — Dockerfile / OCI is the runtime interoperability boundary

runx SHALL accept user-provided Dockerfile/build context as a primary runtime-definition input and SHALL materialize the result into an immutable OCI image digest.

```text
Dockerfile + build context
        ↓
Dockerfile-compatible build backend
        ↓
immutable OCI image@sha256
        ↓
RuntimeRevision
```

runx SHALL NOT introduce a competing runx-specific image-definition DSL for the same concern.

Prebuilt immutable OCI images remain supported.

### P2 — RuntimeRevision is reusable platform capability

Dockerfile build output SHALL converge on a reusable `RuntimeRevision` identity that is not owned exclusively by Environment.

The product model must permit the same RuntimeRevision concept to be consumed by:

```text
v0.4: Job / Environment
future: Service or other runtime consumers
```

v0.4 does not implement the future Service product.

### P3 — Environment identity is independent from transient compute

```text
Environment identity != Worker / VM / Container / Runtime instance identity
```

A Runtime may be released or replaced while the Environment remains a valid durable product object.

### P4 — Workspace continuity, not a generalized snapshot platform

v0.4 SHALL provide the minimum checkpoint/save/restore semantics needed for Environment continuity.

It SHALL NOT silently expand this into generalized VM/process snapshots, live migration, portable block-volume orchestration or distributed filesystem authority.

### P5 — UI for humans, API for machines

Human management operations introduced by v0.4 SHALL be available through the Web UI as the primary supported interface.

Equivalent new public Management CLI commands are **not required** when the UI fully covers the human workflow.

Stable application APIs remain required for:

- the Web UI itself;
- Agents and automation;
- CI/integration callers;
- future external systems.

Existing v0.3 CLI behavior is not removed by this decision; v0.4 simply does not require duplicating every new Environment-management action in a public CLI.

### P6 — Reliability Delegation Principle

runx SHALL NOT duplicate reliability mechanisms already provided by the selected infrastructure/runtime/storage platform unless runx-specific semantic correctness cannot otherwise be preserved.

In short:

> **The platform is responsible for making things run reliably; runx is responsible for making sure the correct thing is running and the correct state is being resumed.**

Examples delegated to underlying platforms where available:

- image build execution mechanics and layer/cache implementation;
- object/storage durability and replication;
- VM/container process mechanics;
- provider API availability/retries where provider SDK/platform semantics already own them;
- database transaction primitives;
- base network device/routing mechanics.

runx retains semantic authority for:

- which RuntimeRevision was built from which source/build identity;
- which runtime instance currently owns an Environment;
- which Checkpoint belongs to which Environment;
- which Checkpoint/revision is current;
- whether restore is complete before READY;
- rejection of stale runtime/result mutation after replacement;
- exact OCI digest actually executed.

---

## 3. Primary users and outcomes

### 3.1 Human operator / developer

A user should be able to:

1. create an Environment from an existing project/build context with a Dockerfile;
2. see build progress/failure in the Web UI;
3. enter the resulting Environment and execute work;
4. inspect current Environment/runtime/workspace state without understanding Lease/NodeImage/internal provider details;
5. save the current workspace;
6. release the runtime/compute while retaining the Environment;
7. return later, resume the Environment, restore the workspace, and continue execution;
8. delete an Environment and its runx-owned retained state subject to retention/GC policy.

### 3.2 Machine / integration caller

An authorized machine caller should be able to invoke the same application-level capabilities through stable APIs without requiring UI automation.

Machine integration is not the same as exposing a human-oriented CLI for every management function.

---

## 4. P0 product scope

### 4.1 Runtime materialization: Dockerfile → RuntimeRevision

v0.4 SHALL support materializing a project/build context into an immutable OCI runtime identity.

Required product behavior:

- accept a Dockerfile path within an authorized build context;
- honor Dockerfile semantics through a Dockerfile-compatible build backend rather than runx reimplementation;
- support `.dockerignore` behavior as part of build-context semantics;
- support the minimum required multi-stage target and build-argument inputs exposed by the chosen backend;
- record enough source/build identity to distinguish materially different builds;
- capture the resulting immutable OCI image digest;
- create/persist a `RuntimeRevision` that binds build identity to result digest;
- fail without creating a READY RuntimeRevision if build/result publication/materialization is incomplete or ambiguous;
- continue to accept an already-existing immutable OCI image/digest as a valid runtime source.

Product-level conceptual shape:

```text
RuntimeRevision
  id
  source_identity
  dockerfile_path
  build_context_identity
  build_definition_identity
  platform
  result_image_digest
  provenance/evidence reference
  created_at
```

Exact schema is L2/implementation work, not frozen by this Draft.

#### Non-goal inside this capability

runx does not own Dockerfile language evolution, AST semantics, layer graph execution or build-cache engine internals. Those belong to the selected Dockerfile-compatible build backend.

### 4.2 Persistent Environment

v0.4 SHALL introduce a persistent `Environment` product object.

Minimum lifecycle:

```text
Create
→ Preparing/Building
→ Ready/Active
→ Released
→ Resuming/Restoring
→ Ready/Active
→ Deleted
```

Exact state vocabulary may be refined in L2, but the following semantics are product requirements:

- Environment identity survives runtime release/replacement;
- an Environment may reference one current RuntimeRevision;
- an Environment may have zero or one current active runtime owner under v0.4 semantics;
- releasing compute does not delete the Environment;
- resume may allocate replacement compute;
- stale prior runtime instances must not regain authority after replacement;
- deletion must distinguish runx-owned retained state from foreign/shared external resources.

### 4.3 Environment execution

A READY/ACTIVE Environment SHALL allow execution of commands/work through the existing runx execution substrate.

Minimum product behavior:

- execute in the Environment's current runtime/workspace;
- surface stdout/stderr/result status in the UI;
- retain basic Environment execution history;
- bind each execution to the Environment and concrete runtime identity sufficient to reject stale result publication;
- preserve v0.3 side-effect/retry authority rather than inventing exactly-once execution.

A full browser IDE is not required.

### 4.4 Workspace Checkpoint: Save / Restore

v0.4 SHALL support checkpointing the Environment workspace to durable backing and restoring it later.

Minimum conceptual identity:

```text
Checkpoint
  id
  environment_id
  revision
  digest
  artifact_location/reference
  created_at
```

Required behavior:

- Save creates a durable checkpoint identity only after the selected backing mechanism reports successful durable commit according to the adopted L2 contract;
- the Environment records which checkpoint/revision is current;
- Restore verifies the selected checkpoint before READY;
- a corrupt, missing, wrong-Environment or otherwise ineligible checkpoint fails closed;
- a failed restore does not claim Environment READY;
- replacement runtime restoration must not permit stale prior runtime mutation to become current.

The exact checkpoint representation is an L2 decision.

### 4.5 Release / Resume

Release and Resume are first-class user actions.

Release SHALL:

- stop/release the active compute/runtime according to product policy;
- retain the Environment durable identity;
- retain the current durable workspace checkpoint when one exists;
- make the resulting state obvious in the UI.

Resume SHALL:

```text
Environment
→ allocate/select runtime capacity
→ materialize exact RuntimeRevision
→ restore selected/current checkpoint
→ verify runx semantic ownership/currentness
→ READY
```

Resume is not required to preserve the exact former process/memory state.

### 4.6 Web Management UI

The Web UI is a P0 product surface for v0.4, not a post-implementation optional layer.

At minimum provide:

#### Environment List

- existing Environments;
- human-readable lifecycle state;
- whether compute is currently allocated;
- current/last saved checkpoint summary;
- primary next action such as Open / Resume / Delete.

#### Create Environment

- select/provide authorized source/build context;
- select Dockerfile path when needed;
- configure only necessary build/resource/network inputs;
- show build/materialization state and actionable failure.

#### Environment Detail

- Environment state;
- RuntimeRevision identity in human-readable form;
- runtime allocated/released state;
- checkpoint/current-save state;
- execution/terminal-style basic command surface;
- execution history;
- Save;
- Release Runtime;
- Resume Environment;
- Delete;
- basic resource/network configuration required by the supported journey.

The normal UI SHALL prefer product concepts (`Running`, `Released`, `Saving`, `Restoring`, `Ready`, `Restore failed`) over internal implementation vocabulary such as Lease epoch or provider-operation token. Advanced diagnostics may expose deeper evidence without making it mandatory user knowledge.

### 4.7 Application API

v0.4 SHALL have stable application APIs sufficient for the Web UI and machine integrations to perform the P0 lifecycle.

The API is a machine contract, not a requirement that humans operate runx through raw REST calls.

Exact endpoints, transport shapes and versioning are L2/contract decisions.

---

## 5. Primary Critical Journey

The following is the primary v0.4 user/release journey:

```text
Existing project / authorized build context
        ↓
Dockerfile selected/detected
        ↓
Create Environment in Web UI
        ↓
Dockerfile build/materialization
        ↓
immutable RuntimeRevision / OCI digest
        ↓
allocate runtime capacity
        ↓
Environment READY
        ↓
execute work; create observable workspace state A
        ↓
Save
        ↓
checkpoint C1 durable/current
        ↓
Release Runtime
        ↓
compute removed/released; Environment remains visible
        ↓
return later
        ↓
Resume Environment
        ↓
replacement runtime allocated
        ↓
exact RuntimeRevision materialized
        ↓
checkpoint C1 restored and verified
        ↓
workspace state A still exists
        ↓
execute additional work successfully
        ↓
PASS
```

This journey is a release-level blocker for v0.4.

---

## 6. Required negative / semantic correctness journeys

At minimum v0.4 validation SHALL include:

1. **Build identity correctness** — materially changed source/build input cannot silently reuse an incompatible RuntimeRevision identity.
2. **Immutable runtime execution** — Environment/runtime executes the bound OCI digest, not a mutable tag drift.
3. **Build failure** — failed/ambiguous build or result publication cannot produce READY RuntimeRevision/Environment.
4. **Corrupt checkpoint** — restore refuses and Environment does not become READY.
5. **Missing checkpoint** — resume/restore fails truthfully.
6. **Wrong Environment checkpoint** — cross-Environment checkpoint misuse is rejected.
7. **Stale runtime** — after runtime R1 is replaced by R2, late mutation/result from R1 is rejected as stale.
8. **Restore failure** — replacement runtime cannot become READY until restore/currentness checks pass.
9. **Release persistence** — releasing compute does not delete Environment/current durable checkpoint.
10. **UI journey truth** — UI state reflects real build/save/release/resume outcomes rather than optimistic success.

These are semantic correctness checks, not a mandate for exhaustive crash-timing/chaos coverage.

---

## 7. P1 / non-blocking candidates

The following MAY be implemented in v0.4 if they remain isolated and do not block the P0 journey:

- automatic checkpoint policy;
- checkpoint retention such as keep-latest-N;
- simple runx-owned unreferenced checkpoint GC;
- build cache reuse exposed through the underlying build backend;
- rebuild/retry UX;
- richer multi-stage target selection UX;
- resource-profile presets;
- Spot interruption UX that directs a user toward a valid resumable state when available;
- advanced diagnostics for build/checkpoint/runtime evidence.

P1 absence is not Release FAIL unless a later explicit Product amendment promotes an item to P0.

---

## 8. Explicit out of scope

Unless this PRD is explicitly amended before freeze, v0.4 excludes:

- Docker Compose / multi-service application topology;
- general Service deployment product semantics;
- ingress/domain/TLS/rolling-update/traffic migration/service autoscaling;
- Firecracker/KVM/microVM backend adoption;
- hostile/untrusted multi-tenant sandbox guarantees;
- memory snapshot or transparent process snapshot;
- transparent process pause/resume;
- live migration;
- Environment fork/clone/branch lineage;
- generic first-class Persistent Volume product;
- distributed filesystem adoption;
- 3FS/EROFS/OverlayBD/ublk platform adoption;
- cross-provider or cross-architecture snapshot portability guarantees;
- advanced scheduler redesign;
- high-density packing/overcommit platform work;
- multi-active/HA control plane;
- multi-active Environment runtime ownership;
- generalized exactly-once Job/Execution guarantees;
- complex automatic reconciliation beyond minimum runx semantic correctness;
- exhaustive crash-timing/chaos matrix;
- full Web IDE / VS Code clone / graphical Git client;
- public Management CLI parity for the new Environment lifecycle;
- a runx-specific image-definition DSL replacing Dockerfile;
- a runx-owned Dockerfile parser/build engine that competes with the selected Dockerfile frontend/backend.

Future `RuntimeRevision → Service` is intentionally left as a successor product direction, not v0.4 scope.

---

## 9. Compatibility and migration requirements

### 9.1 Preserve v0.3 Generic Job behavior

Existing v0.3 Generic Job semantics SHALL remain compatible unless an explicit v0.4 contract amendment states otherwise.

In particular:

- immutable OCI digest execution remains valid;
- prebuilt image/digest Jobs remain valid;
- v0.3 side-effect-aware retry/fencing semantics remain authoritative;
- v0.3 network hard-gate requirements are not weakened;
- v0.3 Provider/Lease/Worker ownership remains the lower execution substrate.

### 9.2 Dockerfile support is additive

Conceptually:

```text
v0.3 caller:
  prebuilt image@digest
        ↓
  runx execution

v0.4 additional path:
  Dockerfile + build context
        ↓
  RuntimeRevision image@digest
        ↓
  same runx execution substrate
```

The Dockerfile path SHALL converge into the immutable runtime identity rather than bypass it.

### 9.3 Existing CLI

Existing v0.3 CLI commands are not removed by v0.4 Product scope. However, new Environment management features need not acquire equivalent public CLI commands when the Web UI and machine API satisfy their intended users.

---

## 10. Security and trust boundary

v0.3's trusted-worker boundary remains in force unless a future Product/Architecture amendment changes it.

Dockerfile build steps can execute arbitrary build-time commands. Therefore v0.4 P0 SHALL NOT claim hostile-tenant Dockerfile isolation merely because Dockerfile input is supported.

The Product/L2 path must explicitly preserve:

- no secret material committed into source/image/provenance logs;
- authorized source/build-context access;
- safe credential handling for registry/object storage/build dependencies;
- immutable output identity;
- existing runtime network hard-gate requirements where applicable;
- truthful distinction between trusted project code and hostile multi-tenant sandbox guarantees.

If hostile/untrusted Dockerfile execution becomes a requirement, it requires an explicit Product amendment and separate architecture/security evidence.

---

## 11. Release blockers and required gates

A v0.4 release candidate is not release-qualified while any applicable item below is unsatisfied:

1. PRD is explicitly Frozen after the required Fresh Independent adversarial Product Review;
2. L2 Architecture Evidence resolves material UNKNOWNs required by the frozen Product scope;
3. Dockerfile/build-context → immutable RuntimeRevision flow passes its adopted real backend validation;
4. Environment identity survives runtime release/replacement;
5. Save/Release/Resume/Restore/Continue primary Critical Journey passes through the Web UI on one exact candidate identity;
6. required stale-runtime and checkpoint-integrity negatives pass;
7. existing v0.3 Generic Job/runtime/network behavior required by compatibility has affected/full regression evidence;
8. required Reviews/Validation are bound to exact candidate identity according to the pinned development standard and project overrides;
9. final documentation matches actual supported Dockerfile/Environment/Checkpoint/UI semantics and preserves explicit non-goals;
10. Version Closure / Release Qualification explicitly separates Task/PR PASS from Release PASS.

---

## 12. Acceptance criteria

v0.4 Product scope is satisfied only when all P0 statements below are true:

1. A user can provide an authorized project/build context containing a Dockerfile without rewriting it into a runx-specific image format.
2. runx can materialize that Dockerfile through the adopted Dockerfile-compatible backend into an immutable OCI digest and persist a RuntimeRevision identity.
3. A RuntimeRevision can be used to create a persistent Environment.
4. A user can execute useful work inside the Environment and observe output/history through the Web UI.
5. A user can Save the workspace and obtain a durable current Checkpoint.
6. A user can Release the runtime/compute without deleting the Environment.
7. A user can later Resume the Environment on replacement compute, restore the saved workspace and continue execution.
8. A stale prior runtime cannot overwrite or publish current Environment state after replacement.
9. A corrupt/missing/ineligible checkpoint cannot cause a false READY state.
10. The full Dockerfile → Build → Environment → Work → Save → Release → Resume → Restore → Continue journey passes on an exact release candidate through the Web UI.
11. Machine integrations can drive the P0 lifecycle through stable application APIs without requiring UI automation.
12. v0.4 does not claim Compose/multi-service, Service/PaaS, hostile multi-tenancy, microVM, memory snapshot, live migration, HA, generalized exactly-once or other explicitly excluded capabilities.

---

## 13. Architecture questions intentionally deferred to L2

The PRD fixes product outcomes and boundaries, but does **not** pre-select the following mechanisms:

- local BuildKit daemon vs remote builder vs worker-side build topology;
- exact Dockerfile frontend/backend invocation method;
- registry/result publication strategy and image retention;
- source/build-context acquisition mechanism and credential flow;
- checkpoint representation: archive, CAS/tree, object bundle, provider-native mechanism or other;
- checkpoint backing storage/provider;
- exact Environment/Checkpoint/RuntimeRevision DB schema;
- exact internal materialization state machine;
- exact application API endpoint/transport shapes;
- exact runtime allocation/provider policy for resumed Environments;
- checkpoint retention/GC implementation;
- build-cache storage strategy.

L2 MUST decide these using the frozen Product constraints and existing research. Research findings may change architecture candidates; they do not expand Product scope without an explicit PRD amendment.

---

## 14. Required Product-level adversarial review before Freeze

This Draft SHALL receive a **Fresh Independent, high-capability, READ-ONLY adversarial Product Review** before being marked Frozen.

The reviewer must challenge at least:

```text
PRODUCT_PROMISE_COHERENCE
P0_MINIMALITY
CRITICAL_JOURNEY_COMPLETENESS
DOCKERFILE_OCI_BOUNDARY
RUNTIME_REVISION_REUSABILITY
ENVIRONMENT_IDENTITY_BOUNDARY
CHECKPOINT_SEMANTICS
UI_FIRST_MANAGEMENT
API_MACHINE_BOUNDARY
RELIABILITY_DELEGATION
V0_3_COMPATIBILITY
SECURITY_TRUST_BOUNDARY
OUT_OF_SCOPE_STRENGTH
FUTURE_SERVICE_EXTENSIBILITY
RELEASE_ACCEPTANCE_TESTABILITY
```

Mandatory adversarial questions include:

- Does Dockerfile support accidentally become a new build platform or duplicate BuildKit/Dockerfile semantics?
- Does Environment accidentally become generic VM management?
- Does Checkpoint accidentally become a generalized snapshot/volume platform?
- Does UI scope accidentally become a full Web IDE?
- Is RuntimeRevision sufficiently generic to serve future consumers without making Service a v0.4 feature?
- Does Reliability Delegation incorrectly delegate runx-owned semantic correctness such as stale-runtime fencing/current-checkpoint authority?
- Does any P1 item secretly become necessary for the P0 Critical Journey?
- Can the primary Critical Journey be validated without inventing unspecified product semantics?
- Does any v0.4 requirement weaken a v0.3 security/runtime/network/retry invariant?

The reviewer may return:

```text
PASS_FOR_FREEZE
CHANGES_REQUIRED
BLOCKED
```

A PASS must bind the exact PRD Draft blob/commit being reviewed. If the Draft changes materially after review, the affected review must be repeated.

---

## 15. Freeze rule

This Draft becomes `FROZEN PRODUCT/SCOPE AUTHORITY FOR v0.4` only after:

1. Fresh Independent adversarial Product Review returns `PASS_FOR_FREEZE` on the exact Draft identity;
2. all blocking P0/product-boundary findings are resolved;
3. the reviewed document is checkpointed on `version/v0.4.0`;
4. the freeze record names the exact PRD blob/commit and v0.3 baseline;
5. any accepted Product amendments are incorporated before freeze.

After Freeze, normal L2/implementation work may change architecture mechanisms but SHALL NOT silently change Product Promise, P0, Critical Journey, out-of-scope boundaries or release acceptance semantics.

---

## 16. Planned next sequence

```text
PRD Draft (this document)
        ↓
Fresh Independent adversarial Product Review
        ↓
Draft repair if required
        ↓
PRD / Product Scope Freeze
        ↓
L2 Architecture Evidence
        ↓
Architecture UNKNOWN disposition / Research Demo only where required
        ↓
L2 Freeze
        ↓
Task DAG
        ↓
Task Issues / Task Packs / JIT Execution Packs
        ↓
Implementation + Review + Validation
        ↓
Integration / exact-SHA release validation
        ↓
Version Closure / Release Qualification
```
