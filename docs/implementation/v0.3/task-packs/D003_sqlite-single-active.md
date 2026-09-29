# Task Pack — D003 Single-active SQLite boundary and recovery

Status: **PRE-FREEZE / BLOCKED_ON_G001**

## Identity
- Task ID: `D003`
- Version: `v0.3`
- Lane: `control-plane-durability`
- Integration target: `version/v0.3.0`
- Planning checkpoint: `adfe6901d16586ff7c61fc717699c503f9e2aef2`
- Authorities: `docs/TASK-DAG-v0.3.md`, ADR-005

## Goal
Make the single-active SQLite deployment boundary explicit and enforceable, with deterministic reopen/backup/recovery behavior and no implicit HA claim.

## Dependencies / activation
- **Blocked on #11** confirming v0.3 does not require HA/multi-active control plane.
- If #11 requires HA, this pack is superseded and architecture must reopen A6.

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
- Bounded Builder implements once scope and Execution Pack are fixed.
- Agent freedom: `F1_BOUNDED_IMPLEMENTATION`.

## Merge / execution
- Merge target: `version/v0.3.0`
- No task branch or Execution Pack while #11 is unresolved.
