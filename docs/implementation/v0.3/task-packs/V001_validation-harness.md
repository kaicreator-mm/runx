# Task Pack — V001 Failure-focused validation harness

Status: **PRE-FREEZE / PLANNED**

## Identity
- Task ID: `V001`
- Version: `v0.3`
- Lane: `validation`
- Integration target: `version/v0.3.0`
- Planning DAG: `docs/TASK-DAG-v0.3.md`
- L3: `docs/implementation/v0.3/l3/V001_validation-harness.md`
- Authorities: current verification assets, defects #1–#10, research scenarios #12/#25

## Goal
Provide reusable deterministic failure fixtures and evidence schemas for concern/release validation without pretending local fixtures prove real-cloud E2/E3 behavior.

## Dependencies / activation
- May be refined in parallel with #12/#25.
- Final scenario oracles must absorb the adopted U-01/U-08 dispositions before V001 completes.
- This pack remains PRE-FREEZE until the Task DAG is frozen/materialized.

## Allowed write set
- test fixtures/harnesses and validation/evidence schemas;
- deterministic fault-injection utilities;
- validation docs directly describing evidence fields and scenario ownership.

## Forbidden scope
- production behavior changes merely to make tests pass;
- fake evidence presented as real provider/network validation;
- copying a suspected #12/#25 verdict before executable evidence is adopted;
- hidden weakening of existing assertions;
- release judgement.

## Acceptance
- deterministic scenarios cover provider timeout/transient state/restart/security/network;
- scenarios cover assignment redelivery, stale result, ambiguous dispatch/no-replay after #25 authority exists;
- evidence records exact relevant identities and evidence scope/strength without secrets;
- fixtures distinguish simulated/local evidence from real E2/E3/release evidence;
- scenarios are reusable by Task/Version validation without duplicating product semantics.

## Required gates
- clean-checkout focused test suite;
- deterministic repeated-run behavior;
- schema/helper validation for evidence identities and scope;
- secret-leak negative assertions;
- review recommended.

## Validation ownership
This Task owns harness correctness only; #12/#25 and VAL001 own the corresponding architecture/release truth.

## Review policy / risk
- Review: `recommended`
- Risk: `medium`

## L3 / model routing
- Compact L3: **READY** at `docs/implementation/v0.3/l3/V001_validation-harness.md`.
- Preferred executor: lower-cost/local coding model; `F1_BOUNDED_IMPLEMENTATION`.
- Strong/L2 authority only needs to revise the affected oracle when #12/#25 resolves; the Builder does not decide architecture/Gate meaning.

## Merge / execution
- Merge target: `version/v0.3.0`
- JIT branch + exact-base Execution Pack only after final DAG freeze and READY admission; no claim of E2/E3 PASS from local fixtures.