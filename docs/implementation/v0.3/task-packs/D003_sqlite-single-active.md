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

## Goal
Make the single-active SQLite deployment boundary explicit and enforceable, with deterministic reopen/backup/recovery behavior and no implicit HA claim.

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
- second active deployment/writer is prevented or deterministically rejected under supported deployment;
- local-disk/single-active requirement is explicit;
- reopen/recovery/backup path is tested;
- crash/restart does not silently corrupt or discard durable control state;
- documentation makes unsupported multi-active behavior explicit.

## Required gates
- separate-process single-active conflict test;
- reopen/recovery test;
- backup/restore or documented recovery-path evidence;
- required independent review.

## Validation ownership
Concern owns local durability/recovery evidence; version closure owns startup/restart Critical Journey.

## Review policy / risk
- Review: `required`
- Risk: `high`

## L3 / model routing
- L3: **REQUIRED before dispatch**.
- Strong/Web defines locking/recovery semantics and failure oracle.
- Bounded Builder implements once the Task becomes READY and its JIT Execution Pack is fixed.
- Agent freedom: `F1_BOUNDED_IMPLEMENTATION`.

## Merge / execution
- Merge target: `version/v0.3.0`
- No task branch or exact-base Execution Pack before final Task DAG freeze / READY admission.