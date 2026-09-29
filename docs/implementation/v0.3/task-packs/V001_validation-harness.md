# Task Pack — V001 Failure-focused validation harness

Status: **PRE-FREEZE / PLANNED**

## Identity
- Task ID: `V001`
- Version: `v0.3`
- Lane: `validation`
- Integration target: `version/v0.3.0`
- Planning checkpoint: `adfe6901d16586ff7c61fc717699c503f9e2aef2`
- Authorities: `docs/TASK-DAG-v0.3.md`, current verification assets, defects #1–#10, research scenarios #12/#25

## Goal
Provide reusable deterministic failure fixtures and evidence schemas for concern/release validation without pretending local fixtures prove real-cloud E3 behavior.

## Dependencies / activation
- May be refined in parallel with #12/#25.
- Final scenario set must absorb the adopted U-01/U-08 dispositions before completion.

## Allowed write set
- test fixtures/harnesses and validation/evidence schemas;
- deterministic fault-injection utilities;
- validation docs directly describing evidence fields and scenario ownership.

## Forbidden scope
- production behavior changes merely to make tests pass;
- fake evidence presented as real provider/network validation;
- hidden weakening of existing assertions;
- release judgement.

## Acceptance
- deterministic scenarios cover provider timeout/transient state/restart/security/network;
- scenarios cover assignment redelivery, stale result, ambiguous dispatch/no-replay;
- evidence records exact relevant identities without secrets;
- fixtures distinguish simulated/fake evidence from real E2/E3 evidence;
- scenarios are reusable by Task/Version validation without duplicating product semantics.

## Required gates
- clean-checkout focused test suite;
- deterministic repeated-run behavior;
- schema/fixture validation;
- review recommended.

## Validation ownership
This Task owns harness correctness only; #12/#25 and VAL001 own the corresponding architecture/release truth.

## Review policy / risk
- Review: `recommended`
- Risk: `medium`

## L3 / model routing
- L3: `NOT_APPLICABLE` unless validation semantics become ambiguous.
- Preferred executor: lower-cost coding model; tests/contract/reference scenarios are fixed by this pack and adopted research.
- Agent freedom: `F1_BOUNDED_IMPLEMENTATION`.

## Merge / execution
- Merge target: `version/v0.3.0`
- JIT branch + exact-base Execution Pack when READY; no claim of E3 PASS from local fixtures.
