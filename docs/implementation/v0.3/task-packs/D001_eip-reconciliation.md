# Task Pack — D001 Break-glass EIP reconciliation

Status: **PRE-FREEZE / PLANNED**

## Identity
- Task ID: `D001`
- Version: `v0.3`
- Lane: `provider-durability`
- Integration target: `version/v0.3.0`
- Product/Scope: `docs/PRD-v0.3-SCOPE-AUTHORITY.md`
- Planning DAG: `docs/TASK-DAG-v0.3.md`
- Architecture: ADR-003 + ADR-010
- L3: `docs/implementation/v0.3/l3/D001_eip-reconciliation.md`
- Research references: #15/#16

## Goal
Make break-glass EIP ownership durable or deterministically reconstructable so control-plane/admin restart cannot silently orphan owned EIPs or delete foreign resources.

## Dependencies / activation
- Product/scope prerequisite is satisfied.
- This pack remains PRE-FREEZE until #12/#25 close the overall Stage-2 architecture gate and the Task DAG is frozen/materialized.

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
- provider timeout/unknown-state path observes before destructive rollback;
- allocation/association crash windows cannot silently create an untracked ECF-owned EIP.

## Required gates
- deterministic persistence/restart reconstruction tests;
- negative test for foreign-resource protection;
- allocate/associate partial-failure reconciliation tests;
- idempotent already-gone/retry tests;
- real-provider tuple at version validation;
- required independent review.

## Validation ownership
Concern owns deterministic reconciliation tests; version closure owns real-provider tuple.

## Review policy / risk
- Review: `required`
- Risk: `high`

## L3 / model routing
- L3: **READY** at `docs/implementation/v0.3/l3/D001_eip-reconciliation.md`.
- Strong/Web owns persistence authority, destructive ownership rules and failure matrix.
- Bounded Builder may implement repository mechanics only after the JIT Execution Pack binds the durable-store seam and exact tests.
- Agent freedom: `F1_BOUNDED_IMPLEMENTATION`.

## Merge / execution
- Merge target: `version/v0.3.0`
- JIT branch + exact-base Execution Pack only after final DAG freeze and READY admission.