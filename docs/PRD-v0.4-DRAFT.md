# runx / ECF v0.4 — Product Requirements Draft

Status: **DRAFT R2 / AWAITING FRESH INDEPENDENT ADVERSARIAL PRODUCT RE-REVIEW**  
Version target: `v0.4.0`  
Integration branch: `version/v0.4.0`  
Baseline: `v0.3.0` tag → `52428a2fdfac78abd11ed4f70525b49b9f71a49e`  
Pinned development standard: `kaicreator-mm/ai-development-standard v4.0.0@88aa35a6ac6ceec859c7c1d9114828873842c0c5`  
Product tracker: Issue #103  
R1 adversarial review: Issue #104 comment `5935821956` — `CHANGES_REQUIRED`, P0:0/P1:4/P2:2  
Date: 2026-10-02

> This document is a **successor PRD Draft, not Frozen Product Authority**. It repairs the product-level gaps identified by R1. L2 Architecture Evidence, Task DAG, implementation Task Packs and production implementation MUST NOT treat this document as Frozen until a fresh independent successor review returns `PASS_FOR_FREEZE` on the exact successor commit/tree/blob and the Product Controller records the Freeze checkpoint.

---

## 0. Provenance and completed v0.3 baseline

v0.4 starts from the completed and tagged v0.3 baseline, not from the historical default `main` branch.

v0.3 release-qualified the existing Ephemeral Compute Fabric shape:

```text
Generic Job / Woodpecker
        -> Control Plane
        -> Scheduler / Lease / Evidence
        -> Fixed Pool or Aliyun/Tencent capacity
        -> outbound Node Agent
        -> Runtime / Storage / Network boundary
```

v0.4 treats the following as **existing baseline capabilities**, not new Product work:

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
- existing admin Web UI, tenant isolation, viewer/operator/admin roles and machine APIs.

v0.4 is **not** another reliability-hardening release. It is a Product-capability release built on the qualified v0.3 foundation.

Existing research Issues #13, #19, #20, #21, #22, #23 and #24 remain architecture evidence inputs only. They do not automatically expand Product scope.

### 0.1 R1 repair summary

This successor Draft makes the following Product decisions in response to R1:

1. defines one explicit P0 `Workspace Root` saved-state boundary and minimum fidelity;
2. defines Save eligibility, serialization and current-checkpoint publication ordering;
3. makes normal `Release` a safe **Save-then-Release** operation and makes successful `Released` imply a valid current checkpoint;
4. extends v0.3 tenant/RBAC authorization semantics to Environment, Checkpoint, RuntimeRevision/build evidence and their UI/API actions;
5. adds bounded Job + Environment reuse acceptance for one RuntimeRevision;
6. defines logical Delete separately from optional/deferred physical GC.

These decisions intentionally avoid adding a generic snapshot platform, dirty-file tracker, background autosave requirement, new IAM system, Service/PaaS scope or advanced GC engine.

---

## 1. Product intent

### 1.1 Product Promise

> **A user can provide an existing project/build context containing a Dockerfile, have runx materialize it into an immutable OCI RuntimeRevision, create a persistent Environment from that runtime, execute work inside a defined Workspace Root, save that workspace, safely release compute resources, and later resume the same Environment on replacement compute with the saved workspace restored — with human management performed through the Web UI.**

Short form:

> **Dockerfile Runtime + Persistent Environment + Workspace Continuity + UI-first Management.**

### 1.2 Why v0.4 exists

v0.3 can run Generic Jobs when an immutable OCI runtime image already exists. Two Product gaps remain:

1. projects commonly already define their runtime with a Dockerfile, while runx currently expects the resulting immutable OCI image/digest to exist beforehand;
2. v0.3 Jobs are ephemeral; there is no first-class Environment whose user-visible workspace can survive compute release and later be resumed.

v0.4 closes those gaps without replacing the v0.3 execution fabric or inventing a competing image-definition language.

---

## 2. Governing Product principles

### P1 — Dockerfile / OCI is the runtime interoperability boundary

runx SHALL accept a user-provided Dockerfile/build context as a primary runtime-definition input and SHALL materialize it through a Dockerfile-compatible build backend into an immutable OCI image digest.

```text
Dockerfile + build context
        ↓
Dockerfile-compatible build backend
        ↓
immutable OCI image@sha256
        ↓
RuntimeRevision
```

runx SHALL NOT introduce a competing runx-specific image-definition DSL, Dockerfile parser authority or build engine for the same concern.

Prebuilt immutable OCI image/digest input remains supported.

### P2 — RuntimeRevision is reusable platform capability

A Dockerfile build result SHALL converge on a reusable `RuntimeRevision` identity that is not Environment-private.

```text
RuntimeRevision
   ├─ existing/new Generic Job consumption
   └─ v0.4 Environment consumption
```

The model MAY support future Service or other consumers, but Service/PaaS lifecycle is not v0.4 scope.

### P3 — Environment identity is independent from transient compute

```text
Environment identity != Worker / VM / Container / runtime-instance identity
```

An Environment remains durable when its active runtime is released or replaced.

### P4 — Workspace continuity, not generalized snapshotting

v0.4 saves and restores one defined `Workspace Root` for user work continuity. It does not promise process/memory snapshotting, arbitrary filesystem persistence, VM snapshots, live migration, portable block-volume orchestration or distributed filesystem semantics.

### P5 — UI for humans, API for machines

Human management operations introduced by v0.4 SHALL be available through the Web UI as the primary supported interface.

Equivalent new public Management CLI parity is **not required** when the Web UI fully covers the human workflow.

Stable Application APIs remain required for the Web UI, Agents, CI/automation and external integrations.

Existing v0.3 CLI behavior remains compatible; v0.4 does not require a new human CLI for Environment lifecycle.

### P6 — Reliability Delegation Principle

runx SHALL NOT duplicate reliability mechanisms already provided by the selected infrastructure/runtime/storage platform unless runx-specific semantic correctness cannot otherwise be preserved.

> **The platform is responsible for making the underlying mechanism run reliably; runx is responsible for making sure the correct runtime and the correct user state are authoritative.**

Platform-owned examples include build execution internals/layer cache, object durability/replication, VM/container mechanics, provider API transport retries, database primitives and network device mechanics.

runx retains semantic authority for:

- source/build identity → RuntimeRevision → exact OCI digest;
- current Environment runtime ownership;
- Workspace Root boundary;
- Checkpoint Environment membership/revision/digest/currentness;
- Save eligibility and current-checkpoint publication order;
- restore-before-READY;
- stale runtime/result rejection;
- authorization of new durable objects and mutations.

### P7 — Safe human lifecycle defaults

A normal human `Release` SHALL NOT silently discard workspace changes. In P0, Release is defined as **Save current Workspace Root, publish the new current Checkpoint, then release runtime compute**. If the Save cannot complete, Release fails and the active runtime remains allocated.

Background/periodic automatic checkpointing remains optional P1; Release-time Save is a P0 lifecycle guarantee, not a background autosave product.

---

## 3. Users, tenancy and authorization

### 3.1 Human operator / developer

A user should be able to:

1. create an Environment from an authorized project/build context containing a Dockerfile;
2. see build/materialization progress and actionable failure in the Web UI;
3. execute work inside the Environment;
4. understand which Workspace Root is saved by runx;
5. Save an explicit Checkpoint;
6. safely Release the runtime without silent workspace loss;
7. return later and Resume the Environment from its current Checkpoint;
8. inspect execution history and lifecycle state;
9. Delete an Environment with truthful logical-deletion/purge status.

### 3.2 Machine / integration caller

Authorized machine callers SHALL be able to invoke the same application-level capabilities through stable APIs without UI automation.

Machine credentials inherit role and tenant scope; machine APIs do not create a bypass around UI authorization semantics.

### 3.3 v0.4 authorization inheritance

v0.4 SHALL extend the existing v0.3 application authorization model rather than create a new IAM product.

At Product level:

- each Environment belongs to exactly one tenant;
- each Checkpoint belongs to the same tenant as its Environment;
- RuntimeRevision and build evidence produced from tenant-private source/build context are tenant-private by default;
- a non-admin caller may read only objects visible to its tenant;
- `viewer` remains read-only and cannot create/build/execute/save/release/resume/delete;
- `operator` may perform authorized mutations within its tenant;
- `admin` retains the deliberate cross-tenant administrative authority already provided by the v0.3 admin model;
- machine/API credentials are constrained by their resolved role + tenant scope;
- cross-tenant RuntimeRevision reuse is forbidden by default unless a future explicit sharing/public-image policy authorizes it;
- private source credentials, build secrets and retained checkpoint contents MUST NOT become visible merely because RuntimeRevision identity is reusable.

Exact enforcement middleware/schema/token mechanics are L2/implementation decisions.

---

## 4. P0 Product scope

### 4.1 Dockerfile → immutable RuntimeRevision

v0.4 SHALL materialize a project/build context into an immutable OCI runtime identity.

Required Product behavior:

- accept a Dockerfile path within an authorized build context;
- honor Dockerfile semantics through a Dockerfile-compatible backend, not runx reimplementation;
- honor `.dockerignore` as part of build-context semantics;
- support the minimum required build target/build-argument inputs exposed by the selected backend;
- record enough source/build identity to distinguish materially different inputs;
- capture the immutable result OCI image digest;
- persist a `RuntimeRevision` that binds build identity to result digest;
- fail without a READY RuntimeRevision if build/result publication is incomplete or ambiguous;
- continue to accept an existing immutable OCI image/digest as runtime input.

Conceptual Product identity:

```text
RuntimeRevision
  id
  tenant_id / visibility scope
  source_identity
  dockerfile_path
  build_context_identity
  build_definition_identity
  platform
  result_image_digest
  provenance/evidence reference
  created_at
```

Exact schema is L2 work.

### 4.2 Persistent Environment

v0.4 SHALL introduce a durable `Environment` object.

Minimum conceptual lifecycle:

```text
Create
→ Preparing/Building
→ Ready/Active
→ Saving
→ Ready/Active
→ Releasing
→ Released
→ Resuming/Restoring
→ Ready/Active
→ Deleted
```

Exact state names are L2 work, but Product semantics are:

- Environment identity survives runtime release/replacement;
- one Environment references one current RuntimeRevision in P0;
- one Environment has zero or one current active runtime owner;
- releasing compute does not delete Environment identity;
- successful `Released` implies a valid current Checkpoint produced by the Release transaction;
- stale prior runtime instances cannot regain authority after replacement;
- every Environment is tenant-owned and subject to §3.3 authorization.

### 4.3 Environment execution

A READY/ACTIVE Environment SHALL execute commands/work through the existing runx execution substrate.

Required behavior:

- execution occurs against the Environment's exact bound RuntimeRevision and current Workspace Root;
- stdout/stderr/result status are surfaced in UI/API;
- basic execution history is retained;
- each execution is bound to Environment + concrete runtime identity sufficient to reject stale result publication;
- v0.3 side-effect/retry authority remains in force; v0.4 does not introduce generalized exactly-once execution;
- Save/Release/Delete eligibility must respect active execution state as specified below.

A full browser IDE is not required.

### 4.4 P0 Workspace Root boundary and fidelity

Each Environment SHALL have exactly one **Workspace Root** in P0. It is the only writable user-work boundary guaranteed by v0.4 Save/Restore continuity.

The exact filesystem path/layout is selected by L2 and exposed clearly in UI/API, but the Product guarantee is fixed:

**Included in a successful Checkpoint:**

- directory structure beneath Workspace Root;
- regular-file contents and relative paths;
- symbolic links and their link targets;
- POSIX mode bits required for ordinary use, including executable-bit fidelity.

**Not guaranteed by P0:**

- filesystem content outside Workspace Root;
- process memory, process table, open descriptors or in-memory application state;
- runtime/container root filesystem mutations outside Workspace Root;
- external mounts or foreign/shared resources mounted beneath/around the runtime unless separately adopted by L2 as part of Workspace Root semantics;
- sockets, device nodes, FIFOs or other special runtime file types;
- UID/GID ownership identity, ACLs, extended attributes, hard-link identity, file timestamps or other metadata not explicitly adopted by L2.

A Save MUST NOT silently claim a complete Checkpoint while omitting an unsupported special entry inside the Workspace Root. P0 may reject the Save with an actionable unsupported-entry result; L2 may adopt a stronger supported representation, but may not silently weaken the Product guarantee.

UI and API SHALL identify the Workspace Root and state that paths outside it are not preserved by v0.4 continuity.

### 4.5 Save consistency and Checkpoint publication

Save is a Product transaction, not merely an object-store upload.

P0 eligibility and ordering:

1. Save is allowed only when the Environment has a current authoritative runtime and **no execution is RUNNING**.
2. Save is rejected/disabled while another Save, Restore/Resume or Release transition is in progress.
3. At most one Save publication for an Environment is active at a time.
4. A Save captures one coherent Workspace Root state according to the adopted L2 mechanism.
5. The captured artifact becomes a Checkpoint only after durable backing commit and integrity identity are complete.
6. The Environment's `current_checkpoint` advances only after the Checkpoint is durably recorded and only if Environment/runtime ownership/currentness still matches the Save operation.
7. Checkpoint revisions are monotonic for one Environment; an obsolete completion cannot replace a newer current Checkpoint.
8. A failed Save leaves the previous successful current Checkpoint unchanged.
9. Save failure does not release the runtime or claim saved/current success.

Conceptual Checkpoint identity:

```text
Checkpoint
  id
  tenant_id
  environment_id
  revision
  workspace_contract_version
  digest
  artifact_location/reference
  created_at
```

Exact transaction, locking, archive/CAS/object format and database mechanics are L2 decisions.

### 4.6 Release and Resume

#### Release — P0 safe lifecycle

Normal `Release` is defined as:

```text
Environment READY/ACTIVE and idle
→ Save Workspace Root
→ durable Checkpoint recorded
→ current_checkpoint advanced
→ release active runtime/compute
→ Environment RELEASED
```

Product rules:

- Release is rejected/disabled while an execution, Save, Resume/Restore or another Release is active;
- a Release that cannot successfully Save MUST fail and leave the runtime allocated/Environment not-Released;
- Release does not silently discard unsaved workspace state;
- successful Release always has a valid current Checkpoint, including an Environment that had never previously been manually Saved;
- a separate destructive "discard unsaved work and release" action is not P0;
- periodic/background automatic checkpointing remains P1 and is not required for Release semantics.

#### Resume — P0 normal target

Normal Resume always targets the Environment's **current Checkpoint**:

```text
RELEASED Environment
→ verify current Checkpoint reference exists and is eligible
→ allocate/select replacement runtime capacity
→ materialize exact RuntimeRevision
→ restore current Checkpoint into Workspace Root
→ verify digest/membership/current ownership
→ READY
```

Product rules:

- a normally Released Environment without a current Checkpoint is an invalid/corrupt state, not an ordinary "never saved" state;
- if no valid current Checkpoint is available, Resume fails truthfully with a distinguishable `NO_VALID_CHECKPOINT`/equivalent result and does not become READY;
- a referenced-but-missing/corrupt/wrong-Environment Checkpoint fails as an invalid Checkpoint condition, distinct from an absent reference;
- P0 does not require browsing/restoring arbitrary historical Checkpoints; explicit historical rollback/Restore selection may be P1/future;
- Resume does not preserve former process/memory state.

### 4.7 Web Management UI

The Web UI is P0, not a post-implementation optional layer.

At minimum it SHALL provide:

**Environment List**
- tenant-visible Environments;
- human-readable state;
- whether compute is allocated;
- current Checkpoint summary;
- Open / Resume / Delete actions as authorized.

**Create Environment**
- authorized source/build context;
- Dockerfile path/selection;
- necessary build/resource/network inputs;
- build/materialization state and actionable failure.

**Environment Detail**
- Environment and RuntimeRevision state;
- explicit Workspace Root and what is/is not preserved;
- execution/terminal-style basic command surface;
- execution history;
- Save;
- safe Save-then-Release;
- Resume from current Checkpoint;
- Delete;
- basic resource/network settings required by the P0 journey.

UI controls SHALL reflect authorization and lifecycle eligibility rather than exposing actions that will predictably violate Product preconditions. The normal UI SHALL prefer Product concepts over Lease/provider internals.

### 4.8 Application API

v0.4 SHALL provide stable Application APIs sufficient for Web UI and machine integrations to perform the P0 lifecycle.

The API SHALL expose the same lifecycle outcomes and authorization semantics as the UI, including:

- tenant-scoped object access;
- role-scoped mutations;
- Save eligibility/conflict outcomes;
- Release as Save-then-Release;
- Resume current-Checkpoint success/failure distinctions;
- logical Delete/purge status.

Exact endpoints and transport/versioning are L2/contract decisions.

### 4.9 Delete semantics

Delete is distinct from storage GC.

P0 Product behavior:

- Delete is authorization-checked and serialized against execution/Save/Resume/Release transitions;
- if the Environment is idle but still has an active runtime, runx releases that runtime as part of Delete before completing logical deletion;
- logical deletion immediately prevents future execution/Save/Release/Resume for that Environment and removes it from normal tenant listings;
- runx-owned Checkpoints become unreferenced by that Environment after logical deletion;
- physical artifact purge MAY be deferred to retention/GC policy and SHALL be truthfully reported as pending/deferred when not complete;
- a RuntimeRevision that is still referenced by a Job, another Environment or another authorized consumer MUST NOT be physically deleted merely because one Environment was deleted;
- advanced reference-counting/GC optimization is not itself a P0 feature requirement; L2 must only preserve the above truth.

---

## 5. Primary v0.4 Critical Journey

The release-blocking user journey is:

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
execute work inside declared Workspace Root; create state A
        ↓
manual Save
        ↓
Checkpoint C1 durable/current
        ↓
execute additional work; create state B
        ↓
Release
        ↓
Release performs Save → Checkpoint C2 current, then releases compute
        ↓
Environment remains visible as RELEASED
        ↓
return later
        ↓
Resume
        ↓
replacement runtime + exact RuntimeRevision
        ↓
restore current Checkpoint C2
        ↓
Workspace Root contains state A + state B with required fidelity
        ↓
state outside Workspace Root is not claimed/restored
        ↓
execute additional work successfully
        ↓
PASS
```

This journey MUST be exercised through the Web UI on the exact candidate and corroborated by the same underlying Application API/state truth.

---

## 6. Required negative / semantic correctness journeys

At minimum v0.4 validation SHALL include:

1. **Build identity correctness** — materially changed source/build input cannot silently reuse an incompatible RuntimeRevision identity.
2. **Immutable runtime execution** — Job/Environment executes the bound OCI digest, not mutable tag drift.
3. **Build failure** — failed/ambiguous build/result publication cannot produce READY RuntimeRevision/Environment.
4. **Workspace boundary included state** — regular files/directories/symlinks/executable bit inside Workspace Root survive Save→Release→Resume.
5. **Workspace boundary excluded state** — state outside Workspace Root is not claimed as preserved; unsupported special entries inside Workspace Root cannot be silently omitted from a successful Checkpoint.
6. **Save during execution** — rejected/disabled while execution mutates the workspace.
7. **Overlapping Save** — second Save cannot race publication/current pointer.
8. **Failed Save publication** — previous current Checkpoint remains authoritative.
9. **Obsolete completion** — an older/stale Save completion cannot replace a newer current Checkpoint.
10. **Release after unsaved work** — Release saves the latest Workspace Root state before releasing compute.
11. **Release Save failure** — runtime remains allocated and Environment does not become RELEASED.
12. **No valid checkpoint on Resume** — truthful failure and no READY claim.
13. **Corrupt/missing/wrong-Environment Checkpoint** — restore refuses and Environment does not become READY.
14. **Stale runtime** — after R1 is replaced by R2, late result/mutation from R1 is rejected.
15. **Authorization: viewer mutation** — viewer cannot create/build/execute/save/release/resume/delete.
16. **Authorization: cross-tenant object access** — non-admin cannot read/mutate another tenant's Environment, Checkpoint, private RuntimeRevision/build evidence or execution history by guessed ID.
17. **Authorization: machine credential scope** — API token/credential cannot exceed its role + tenant scope.
18. **Delete truth** — logical deletion prevents future use even if physical artifact purge is deferred; shared RuntimeRevision remains if still referenced.
19. **UI truth** — UI reflects real build/save/release/resume/delete outcome and never reports optimistic success contrary to authoritative state.

These are bounded semantic correctness checks, not a mandate for exhaustive crash-timing, chaos, distributed scale or cross-provider portability testing.

---

## 7. RuntimeRevision reuse acceptance

Because RuntimeRevision is a P0 reusable platform identity rather than Environment-private state, v0.4 acceptance SHALL demonstrate at least one immutable RuntimeRevision/digest consumed by both:

```text
A. Generic Job path
B. Environment path
```

Both consumers must execute the same bound `image@sha256` identity. Existing prebuilt-image Generic Job input remains valid and does not require Dockerfile use.

This acceptance does not create a Service contract or generic consumer framework.

---

## 8. P1 / non-blocking candidates

The following MAY be implemented if isolated and must not block P0:

- periodic/background automatic checkpoint policy;
- checkpoint retention such as keep-latest-N;
- historical Checkpoint browsing/explicit rollback Restore;
- simple runx-owned unreferenced Checkpoint GC/purge automation;
- build cache reuse through the selected backend;
- rebuild/retry UX;
- richer multi-stage target selection UX;
- resource profile presets;
- Spot interruption UX that points users to a valid resumable state when one exists;
- advanced build/checkpoint/runtime diagnostics.

P1 absence is not Release FAIL unless an explicit Product amendment promotes an item.

---

## 9. Explicit out of scope

Unless explicitly amended before Freeze, v0.4 excludes:

- Docker Compose / multi-service application topology;
- general Service/PaaS deployment semantics;
- ingress/domain/TLS/rolling update/traffic migration/service autoscaling;
- Firecracker/KVM/microVM backend adoption;
- hostile/untrusted multi-tenant sandbox guarantees;
- memory snapshot, process snapshot or transparent process pause/resume;
- live migration;
- Environment fork/clone/branch lineage;
- generic first-class Persistent Volume product;
- arbitrary full-container/root-filesystem persistence guarantee;
- distributed filesystem adoption;
- 3FS/EROFS/OverlayBD/ublk adoption;
- cross-provider/cross-architecture checkpoint portability guarantee;
- advanced scheduler redesign/high-density packing;
- multi-active/HA control plane;
- multi-active Environment runtime ownership;
- generalized exactly-once Job execution;
- complex automatic reconciliation beyond runx semantic currentness needs;
- complete Web IDE;
- new public Management CLI parity;
- runx-specific image definition DSL;
- runx-owned Dockerfile parser/build engine;
- a new IAM/role system;
- destructive Release-without-Save workflow as a P0 requirement.

---

## 10. Security and trust boundary

v0.4 continues the v0.3 trusted-worker/trusted-authorized-project posture unless a later Product amendment explicitly changes it.

- Dockerfile build is arbitrary-code execution and MUST occur only for an authorized source/build context under the accepted trust boundary.
- v0.4 does not claim hostile Dockerfile isolation or hostile multi-tenant sandboxing.
- build/source credentials and secrets must not enter immutable images, logs, Issues or evidence contrary to existing credential policy.
- Environment/Checkpoint/RuntimeRevision access follows §3.3 tenant/RBAC semantics.
- existing v0.3 real network hard-gate requirements remain in force for runtime execution; v0.4 may not weaken them to simplify Environment lifecycle.

---

## 11. v0.3 compatibility requirements

v0.4 MUST preserve the accepted v0.3 baseline unless a separately authorized Product amendment says otherwise:

- existing Generic Job + prebuilt immutable OCI digest path;
- existing CLI behavior for v0.3 commands;
- immutable runtime identity;
- side-effect-aware retry/no-replay authority;
- assignment dedupe/fencing semantics;
- Provider/Lease/Worker ownership and cleanup truth;
- real network hard-gate and fail-closed admission;
- existing admin role/tenant semantics;
- release truth discipline (`Task PASS != Release PASS`).

Existing v0.3 evidence is baseline evidence only and is not automatically v0.4 Validation evidence.

---

## 12. Release acceptance

v0.4 Release Qualification must include at minimum:

1. exact-candidate Product/API/UI behavior bound to one candidate identity;
2. the full §5 Web UI Critical Journey on a real adopted Dockerfile-compatible build backend and real supported runtime path;
3. §6 negative/semantic journeys sufficient to prove workspace boundary, Save ordering, safe Release, Resume, stale-runtime rejection and authorization truth;
4. §7 Job + Environment RuntimeRevision reuse;
5. regression of accepted v0.3 baseline behaviors affected by v0.4 changes;
6. real-environment validation wherever v0.4 makes claims that local deterministic tests cannot prove;
7. documentation that accurately states Workspace Root coverage, excluded state, trust boundary and safe Release semantics;
8. no claim of Service/PaaS, hostile sandbox, generalized snapshot, HA or other excluded capability.

The exact validation profile and candidate-freeze mechanics are governed by ADS v4.0 and later L2/Task authority.

---

## 13. L2 Architecture questions intentionally not frozen here

The Product Draft does **not** preselect:

- local vs remote BuildKit/build backend topology;
- image registry/publication transport;
- exact RuntimeRevision DB schema;
- exact Workspace Root path/layout;
- archive vs CAS/tree/object-bundle checkpoint representation;
- object storage/provider for checkpoint bytes;
- transaction/locking implementation for Save publication;
- exact API endpoint/transport schema;
- runtime materialization internal state machine;
- physical GC algorithm;
- exact UI implementation technology.

L2 must select mechanisms that satisfy the Product semantics above. A technical option that cannot satisfy them creates an Architecture contradiction; it does not silently weaken the PRD.

---

## 14. Product Freeze gate

Current state:

```text
PRODUCT_STAGE=STAGE_1
PRD_STATE=DRAFT_R2
R1_RESULT=CHANGES_REQUIRED(P0:0,P1:4,P2:2)
R1_REPAIRS=CLAIMED_IN_THIS_SUCCESSOR_DRAFT
PRD_FREEZE=BLOCKED_ON_FRESH_INDEPENDENT_SUCCESSOR_REVIEW
L2_STATE=NOT_STARTED_AS_AUTHORITY
TASK_DAG_STATE=NOT_STARTED
IMPLEMENTATION_AUTHORIZATION=NO
```

A Fresh Independent high-capability READ-ONLY reviewer must rebind to this successor Draft exact commit/tree/blob and challenge at minimum:

```text
R1_F1_WORKSPACE_BOUNDARY
R1_F2_SAVE_CONSISTENCY_AND_PUBLICATION
R1_F3_RELEASE_RESUME_NO_CHECKPOINT_SEMANTICS
R1_F4_UI_API_RBAC_TENANT_AUTHORIZATION
R1_F5_RUNTIME_REVISION_JOB_ENV_REUSE
R1_F6_DELETE_VS_GC
PRODUCT_PROMISE_COHERENCE
P0_MINIMALITY
CRITICAL_JOURNEY_COMPLETENESS
V0_3_COMPATIBILITY
OUT_OF_SCOPE_STRENGTH
RELEASE_ACCEPTANCE_TESTABILITY
```

Only a successor `PASS_FOR_FREEZE` with no unresolved P0/P1 findings may advance this document to Frozen Product Authority.