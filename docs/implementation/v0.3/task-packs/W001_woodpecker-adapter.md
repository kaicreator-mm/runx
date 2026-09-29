# Task Pack — W001 Woodpecker 3.18 adapter hardening

Status: **PRE-FREEZE / PLANNED**

## Identity
- Task ID: `W001`
- Version: `v0.3`
- Lane: `woodpecker`
- Integration target: `version/v0.3.0`
- Planning checkpoint: `adfe6901d16586ff7c61fc717699c503f9e2aef2`
- Authorities: `docs/TASK-DAG-v0.3.md`, ADR-007, production-learning Issues #6/#7

## Goal
Harden Woodpecker 3.18 adapter/bootstrap invariants without moving Woodpecker-specific semantics into ECF core scheduling.

## Dependencies / activation
- #11 must not redefine the integration lane.
- No dependency on #12/#25 unless implementation touches their contracts.

## Allowed write set
- `packages/woodpecker/**` and directly-owned bootstrap/adapter tests;
- narrowly required launcher/config compatibility code;
- adapter-specific docs/fixtures.

## Forbidden scope
- generic Job/Lease semantics redesign;
- replacing ECF scaling with Woodpecker autoscaler;
- unrelated provider/network changes.

## Acceptance
- Woodpecker 3.18 labels/registration semantics are regression-covered;
- PATCH replacement semantics and expected environment names are enforced/tested;
- `max_workflows`/agent concurrency assumptions are explicit;
- bootstrap/rollback behavior is deterministic and failure-visible;
- no silent token/credential leakage.

## Required gates
- focused adapter/unit tests;
- deterministic bootstrap syntax/config checks;
- local Woodpecker 3.18 integration profile;
- version closure owns full CI Critical Journey.

## Validation ownership
Concern owns focused/local adapter validation; closure owns production-like end-to-end Woodpecker journey.

## Review policy / risk
- Review: `recommended`
- Risk: `medium`

## L3 / model routing
- L3: `NOT_APPLICABLE` unless a new adapter contract ambiguity appears.
- Preferred executor: lower-cost coding model / Local Builder after Execution Pack provides exact files/tests/reference cases.
- Agent freedom: `F1_BOUNDED_IMPLEMENTATION`.

## Merge / execution
- Merge target: `version/v0.3.0`
- JIT branch + exact-base Execution Pack at READY.
