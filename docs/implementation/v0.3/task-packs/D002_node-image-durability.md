# Task Pack — D002 NodeImage registry durability

Status: **PRE-FREEZE / PLANNED**

## Identity
- Task ID: `D002`
- Version: `v0.3`
- Lane: `control-plane-durability`
- Integration target: `version/v0.3.0`
- Product/Scope: `docs/PRD-v0.3-SCOPE-AUTHORITY.md`
- Planning DAG: `docs/TASK-DAG-v0.3.md`
- Architecture: ADR-007 + ADR-010
- L3: `docs/implementation/v0.3/l3/D002_node-image-durability.md`
- Research reference: #16

## Goal
Persist/reconstruct NodeImage registry/activation state so the active immutable image revision survives restart and stale/unknown revisions fail closed.

## Dependencies / activation
- Product/scope prerequisite is satisfied.
- This pack remains PRE-FREEZE until #12/#25 close the overall Stage-2 architecture gate and the Task DAG is frozen/materialized.

## Allowed write set
- NodeImage registry/storage/activation paths;
- schema/migration needed only for image registry durability;
- restart/reopen tests and operator docs for image activation.

## Forbidden scope
- worker image build pipeline changes owned by I001;
- provider lifecycle redesign;
- generalized artifact/workspace registry;
- automatic activation of unverified images;
- config and SQLite acting as co-equal mutable authorities.

## Acceptance
- mutable runtime NodeImage state is durable Control Plane state;
- config `nodeImages`/active id seeds an empty durable registry once, then durable state remains authoritative;
- active revision and revision payloads survive restart;
- stale/unknown active revision fails closed rather than falling back silently;
- same revision id + same content is idempotent, while same id + different content conflicts;
- activation cannot durably point at an unregistered revision;
- migration/reopen behavior is deterministic and backward compatible with supported state.

## Required gates
- file-backed SQLite reopen/restart integration;
- first-start config seed/migration test;
- stale-config-does-not-rollback test;
- stale/unknown revision negative tests;
- revision identity-conflict and activation-atomicity tests;
- required independent review.

## Validation ownership
Concern-owned local durability validation; version closure owns real worker/image Critical Journey.

## Review policy / risk
- Review: `required`
- Risk: `high`

## L3 / model routing
- L3: **READY** at `docs/implementation/v0.3/l3/D002_node-image-durability.md`.
- Authority model is frozen: SQLite is mutable runtime authority; config is bootstrap seed only when durable registry is empty.
- Preferred implementation: lower-cost/local coding model after JIT Execution Pack maps exact Store/schema/registry/tests.
- Agent freedom: `F1_BOUNDED_IMPLEMENTATION`.

## Merge / execution
- Merge target: `version/v0.3.0`
- Create JIT branch and exact-base Execution Pack only after final DAG freeze and READY admission.