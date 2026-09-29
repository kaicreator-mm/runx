# Task Pack — D002 NodeImage registry durability

Status: **PRE-FREEZE / PLANNED**

## Identity
- Task ID: `D002`
- Version: `v0.3`
- Lane: `control-plane-durability`
- Integration target: `version/v0.3.0`
- Planning checkpoint: `adfe6901d16586ff7c61fc717699c503f9e2aef2`
- Authorities: `docs/TASK-DAG-v0.3.md`, ADR-007/ADR-010, reconciliation research #16

## Goal
Persist or deterministically reconstruct NodeImage registry/activation state so the active immutable image revision survives restart and stale/unknown revisions fail closed.

## Dependencies / activation
- Final scope authority #11 must not contradict current immutable NodeImage model.

## Allowed write set
- NodeImage registry/storage/activation paths;
- schema/migration needed only for image registry durability;
- restart/reopen tests and operator docs for image activation.

## Forbidden scope
- worker image build pipeline changes owned by I001;
- provider lifecycle redesign;
- generalized artifact/workspace registry;
- automatic activation of unverified images.

## Acceptance
- active revision survives restart or is reconstructed from an authoritative durable source;
- stale/unknown revision fails closed;
- activation/currentness evidence is inspectable;
- migration/reopen behavior is deterministic and backward compatible with supported state.

## Required gates
- SQLite reopen/restart integration;
- stale/unknown revision negative tests;
- migration/schema tests if persistence changes;
- required independent review.

## Validation ownership
Concern-owned local durability validation; version closure owns real worker/image Critical Journey.

## Review policy / risk
- Review: `required`
- Risk: `high`

## L3 / model routing
- L3: **RECOMMENDED / compact**, required if schema/public activation semantics change.
- Preferred implementation: lower-cost/coding model after contract/tests are fixed.
- Agent freedom: `F1_BOUNDED_IMPLEMENTATION`.

## Merge / execution
- Merge target: `version/v0.3.0`
- Create JIT branch and exact-base Execution Pack only at READY.
