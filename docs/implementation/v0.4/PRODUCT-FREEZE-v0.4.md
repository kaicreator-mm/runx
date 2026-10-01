# runx / ECF v0.4 — Product / Scope Freeze Record

Status: **FROZEN PRODUCT AUTHORITY**  
Version: `v0.4.0`  
Integration branch: `version/v0.4.0`  
Date: 2026-10-02  
Pinned standard: `kaicreator-mm/ai-development-standard@88aa35a6ac6ceec859c7c1d9114828873842c0c5`

## 1. Frozen Product subject

The Frozen Product / Scope authority for runx v0.4 is the exact PRD object reviewed in Product Review R2:

```text
PRD_PATH=docs/PRD-v0.4-DRAFT.md
PRD_COMMIT=935a57334ec3781323537b7ad16432fb50d64a5a
PRD_TREE=580bfb9d587d9889848fbf3c7067648875a91043
PRD_BLOB=9daa112560c7d93c8c8610a3823ce3bfa001c92c
V0_3_BASELINE_TAG=v0.3.0
V0_3_FINAL_COMMIT=52428a2fdfac78abd11ed4f70525b49b9f71a49e
```

The PRD blob itself is intentionally not edited merely to replace its `DRAFT R2` header. Editing that file after exact-object review would create a successor blob that Product Review R2 did not review. This Freeze Record promotes the exact reviewed blob above to Frozen Product Authority without changing any Product semantics.

Downstream L2 Architecture Evidence, Task DAG, Task Packs and implementation MUST bind this exact Product authority unless a formal Product amendment/reopen supersedes it.

## 2. Review chain

### R1 — changes required

- Issue: `#104`
- Terminal comment: `5935821956`
- Reviewed commit: `85e5486ad8db98404b137536372dfd29dfadf353`
- Result: `CHANGES_REQUIRED`
- Findings: `P0:0, P1:4, P2:2, P3:0`
- Required repairs:
  1. Workspace saved-state boundary;
  2. Save consistency and Checkpoint publication ordering;
  3. Release / Resume / no-checkpoint behavior;
  4. UI/API role and tenant authorization;
  5. RuntimeRevision Job + Environment reuse acceptance;
  6. Delete vs deferred physical GC semantics.

### R2 — PASS_FOR_FREEZE

- Issue: `#105`
- Terminal comment: `5936401982`
- Reviewed commit: `935a57334ec3781323537b7ad16432fb50d64a5a`
- Reviewed tree: `580bfb9d587d9889848fbf3c7067648875a91043`
- Reviewed PRD blob: `9daa112560c7d93c8c8610a3823ce3bfa001c92c`
- Result: `PASS_FOR_FREEZE`
- Findings: `P0:0, P1:0, P2:0, P3:0`
- R1 F1–F6: all `CLOSED`
- Fifteen Product challenge dimensions: all `PASS`

The reviewer did not modify the PRD, code or branch content while acting as reviewer.

## 3. Frozen Product Promise

> A user can provide an existing project/build context containing a Dockerfile, have runx materialize it into an immutable OCI RuntimeRevision, create a persistent Environment from that runtime, execute work inside a defined Workspace Root, save that workspace, safely release compute resources, and later resume the same Environment on replacement compute with the saved workspace restored — with human management performed through the Web UI.

Short form:

```text
Dockerfile Runtime
+ Persistent Environment
+ Workspace Continuity
+ UI-first Management
```

## 4. Frozen P0 boundaries

The exact PRD governs details. The frozen high-level boundaries are:

1. Dockerfile/build context -> immutable OCI `RuntimeRevision`, while prebuilt immutable OCI remains supported.
2. `RuntimeRevision` is reusable by Generic Job and Environment and is not Environment-private.
3. Persistent `Environment` identity is independent from transient Worker / VM / Container / runtime instance.
4. One explicit P0 Workspace Root is the saved-state boundary; process/memory/arbitrary rootfs state is excluded.
5. Save is an idle, serialized, coherent Checkpoint publication operation with monotonic currentness.
6. Normal P0 Release is **Save-then-Release**; successful `Released` implies a valid current Checkpoint.
7. Resume restores the current Checkpoint to replacement compute and must verify correctness before READY.
8. Web UI is the primary human management surface; stable Application API serves UI + machine integrations; no new public Management CLI parity requirement.
9. Environment / Checkpoint / tenant-private RuntimeRevision and build evidence inherit v0.3 tenant + viewer/operator/admin authorization semantics; machine credentials obey the same role+tenant scope.
10. Reliability mechanisms already owned by infrastructure are delegated, while runx retains Product semantic correctness and currentness authority.
11. Logical Delete is separate from optional/deferred physical GC; shared RuntimeRevision state must not be purged while still referenced.

## 5. Frozen release-level Product Critical Journey

```text
Existing project/build context
-> Dockerfile
-> Create Environment in Web UI
-> materialize immutable RuntimeRevision / OCI digest
-> allocate runtime
-> Environment READY
-> execute work in Workspace Root
-> Save checkpoint
-> continue work
-> Release (Save-then-Release creates current checkpoint)
-> compute released; Environment remains
-> return later
-> Resume on replacement runtime
-> restore current checkpoint
-> verify saved workspace state
-> continue execution
-> PASS
```

Required negative/authorization Product journeys are those frozen in the exact PRD.

## 6. Explicit scope exclusions preserved

The Frozen PRD does not authorize Docker Compose/multi-service topology, Service/PaaS deployment, ingress/TLS/rolling update/autoscaling, microVM/Firecracker, hostile multi-tenant sandbox guarantees, memory/process snapshot, live migration, Environment fork/clone, generic Persistent Volume, distributed filesystem, cross-provider snapshot portability, advanced scheduler redesign, high-density packing, HA/multi-active, generalized exactly-once, complex automatic reconciliation, full Web IDE, public Management CLI parity, or a runx-specific Dockerfile/image DSL/parser/build engine.

## 7. Gate transition

```text
PRODUCT_STAGE=STAGE_1_COMPLETE
PRD_STATE=FROZEN
PRODUCT_AUTHORITY_COMMIT=935a57334ec3781323537b7ad16432fb50d64a5a
PRODUCT_AUTHORITY_BLOB=9daa112560c7d93c8c8610a3823ce3bfa001c92c
PRODUCT_REVIEW_R2=PASS_FOR_FREEZE
L2_STATE=READY_TO_START
TASK_DAG_STATE=NOT_STARTED
IMPLEMENTATION_AUTHORIZATION=NO
```

Product Freeze does **not** authorize implementation by itself. The next authoritative stage is L2 Architecture Evidence, including disposition of material architecture UNKNOWNs and executable Research Demo only where static/existing evidence is insufficient.

Any material Product-semantic change after this checkpoint requires explicit Product amendment/reopen and affected re-review before downstream authority may rely on the successor.
