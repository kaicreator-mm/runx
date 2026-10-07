# Task Pack — W001 Woodpecker 3.18 adapter hardening

Status: **PRE-FREEZE / PLANNED**

## Identity
- Task ID: `W001`
- Version: `v0.3`
- Lane: `woodpecker`
- Integration target: `version/v0.3.0`
- Product/Scope: `docs/PRD-v0.3-SCOPE-AUTHORITY.md`
- Planning DAG: `docs/TASK-DAG-v0.3.md`
- Architecture: ADR-007
- L3: `docs/implementation/v0.3/l3/W001_woodpecker-adapter.md`
- Production-learning inputs: Issues #6/#7

## Goal
Harden Woodpecker 3.18 adapter/bootstrap invariants without moving Woodpecker-specific semantics into ECF core scheduling.

## Dependencies / activation
- Product/scope prerequisite is satisfied.
- No architecture dependency on #12/#25 unless an implementation unexpectedly touches their contracts.
- This pack remains PRE-FREEZE until the overall Task DAG is frozen/materialized.

## Allowed write set
- `packages/woodpecker/**` and directly-owned bootstrap/adapter tests;
- narrowly required launcher/config compatibility code;
- adapter-specific docs/fixtures.

## Forbidden scope
- generic Job/Lease semantics redesign;
- replacing ECF scaling with Woodpecker autoscaler;
- unrelated provider/network changes;
- hiding upstream API drift by defaulting malformed responses to harmless-looking success.

## Acceptance
- target Woodpecker 3.18.1 queue/agent/registration behavior is represented by sanitized fixtures or local integration evidence;
- labels/registration semantics are regression-covered;
- expected agent environment names and `max_workflows=1` assumption are enforced/tested;
- version-sensitive API behavior and fallback paths are explicit;
- bootstrap/rollback behavior is deterministic and failure-visible;
- failed acquire returns reserved tokens/deletes ECF-created server-side agent records where applicable;
- no silent token/credential leakage.

## Required gates
- focused adapter/unit tests;
- deterministic bootstrap syntax/config checks;
- sanitized 3.18.1 API fixture checks;
- local Woodpecker 3.18.1 integration profile;
- version closure owns full CI Critical Journey.

## Validation ownership
Concern owns focused/local adapter validation; closure owns production-like end-to-end Woodpecker journey.

## Review policy / risk
- Review: `recommended`
- Risk: `medium`

## L3 / model routing
- Compact L3: **READY** at `docs/implementation/v0.3/l3/W001_woodpecker-adapter.md`.
- Preferred executor: lower-cost/local Builder with `F1_BOUNDED_IMPLEMENTATION` after the JIT Execution Pack pins exact Woodpecker 3.18.1 upstream revision, files/tests and local stack commands.
- Architecture/security escalation is required if the task unexpectedly changes credential authority or Generic Job/Lease semantics.

## Merge / execution
- Merge target: `version/v0.3.0`
- JIT branch + exact-base Execution Pack only after final DAG freeze and READY admission.