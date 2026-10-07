# Task Pack — D003 Single-active SQLite boundary and recovery

Status: **PRE-FREEZE / PLANNED**

## Identity
- Task ID: `D003`
- Version: `v0.3`
- Lane: `control-plane-durability`
- Integration target: `version/v0.3.0`
- Product/Scope: `docs/PRD-v0.3-SCOPE-AUTHORITY.md`
- Planning DAG: `docs/TASK-DAG-v0.3.md`
- Architecture: ADR-005 + L2 research addendum scope adoption
- L3: `docs/implementation/v0.3/l3/D003_sqlite-single-active.md`

## Goal
Make the single-active SQLite deployment boundary explicit and enforceable, with deterministic reopen/offline-backup/recovery behavior and no implicit HA claim.

## Dependencies / activation
- Product prerequisite is satisfied: v0.3 explicitly freezes `HA/multi-active = NO`.
- This pack remains PRE-FREEZE until #12/#25 close the overall Stage-2 architecture gate and the Task DAG is frozen/materialized.
- A later Product amendment requiring HA would supersede this pack and reopen A6.

## Allowed write set
- SQLite/store startup lock/guard/recovery behavior;
- local persistence configuration and focused operational docs;
- separate-process recovery/locking tests.

## Forbidden scope
- Postgres or distributed-store implementation without architecture amendment;
- pretending WAL provides multi-host HA;
- unrelated store/schema redesign.

## Acceptance
- file-backed Control Plane acquires a process-lifetime SQLite single-active lock before readiness;
- second active deployment/writer is deterministically rejected under supported deployment;
- local-disk/single-active requirement is explicit;
- clean reopen and abrupt-process recovery are tested;
- offline backup/restore path is tested/documented;
- crash/restart does not silently corrupt or discard committed control state;
- documentation makes unsupported multi-active/network-filesystem behavior explicit.

## Required gates
- separate-process single-active conflict test;
- orderly handover and abrupt-death reopen/recovery tests;
- offline backup/restore evidence;
- `:memory:` unit-test compatibility;
- required independent review.

## Validation ownership
Concern owns local durability/recovery evidence; version closure owns startup/restart Critical Journey.

## Review policy / risk
- Review: `required`
- Risk: `high`

## L3 / model routing
- L3: **READY** at `docs/implementation/v0.3/l3/D003_sqlite-single-active.md`.
- Strong/Web selected SQLite `locking_mode=EXCLUSIVE` as the v0.3 single-active admission direction and owns the failure oracle.
- Bounded Builder implements once the Task becomes READY and its JIT Execution Pack fixes the exact Node/sqlite behavior and test harness.
- Agent freedom: `F1_BOUNDED_IMPLEMENTATION`.

## Merge / execution
- Merge target: `version/v0.3.0`
- No task branch or exact-base Execution Pack before final Task DAG freeze / READY admission.