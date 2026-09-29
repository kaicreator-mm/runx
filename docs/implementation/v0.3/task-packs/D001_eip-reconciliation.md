# Task Pack — D001 Break-glass EIP reconciliation

Status: **PRE-FREEZE / PLANNED**

## Identity
- Task ID: `D001`
- Version: `v0.3`
- Lane: `provider-durability`
- Integration target: `version/v0.3.0`
- Planning checkpoint: `adfe6901d16586ff7c61fc717699c503f9e2aef2`
- Authorities: `docs/TASK-DAG-v0.3.md`, ADR-003/ADR-010, research #15/#16

## Goal
Make break-glass EIP ownership durable or deterministically reconstructable so control-plane/admin restart cannot silently orphan owned EIPs or delete foreign resources.

## Dependencies / activation
- Final scope authority #11 must not contradict current provider ownership/recovery semantics.

## Allowed write set
- provider/control-plane ownership metadata and reconciliation paths for break-glass EIP;
- focused persistence/restart/reconcile tests;
- operator recovery/evidence docs directly required by this concern.

## Forbidden scope
- general provider plugin re-platform;
- unrelated VM lifecycle redesign;
- destructive cleanup without positive ownership proof;
- network hard-gate redesign.

## Acceptance
- owned EIP identity is recoverable after process restart;
- reconciler distinguishes owned vs foreign/unproven resources;
- close/release is idempotent and ownership guarded;
- orphan/recovery state is inspectable in evidence/logs without credentials;
- provider timeout/unknown-state path observes before destructive rollback.

## Required gates
- unit/focused integration for write-ahead ownership and restart reconstruction;
- negative test for foreign-resource protection;
- timeout/partial-create reconciliation test;
- real-provider tuple at version validation;
- required independent review.

## Validation ownership
Concern owns deterministic reconciliation tests; version closure owns real-provider tuple.

## Review policy / risk
- Review: `required`
- Risk: `high`

## L3 / model routing
- L3: **REQUIRED before dispatch**.
- Strong/Web prepares ownership invariants, state transitions, failure matrix and negative oracle.
- Bounded Builder may implement repository mechanics after L3/Execution Pack.
- Agent freedom: `F1_BOUNDED_IMPLEMENTATION`.

## Merge / execution
- Merge target: `version/v0.3.0`
- JIT branch + exact-base Execution Pack only when READY.
