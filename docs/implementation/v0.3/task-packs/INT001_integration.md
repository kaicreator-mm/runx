# Task Pack — INT001 Production convergence

Status: **PRE-FREEZE / BLOCKED**

## Identity
- Task ID: `INT001`
- Version: `v0.3`
- Lane: `integration`
- Integration target: `version/v0.3.0`
- Planning checkpoint: `adfe6901d16586ff7c61fc717699c503f9e2aef2`
- Authorities: frozen upstream Task Packs/contracts and the final frozen v0.3 Task DAG

## Goal
Converge all accepted v0.3 hardening/network/execution changes into one coherent production composition/config/migration state without duplicate authorities or hidden compatibility gaps.

## Dependencies / activation
Requires completed/accepted S001, D001, D002, D003, W001, I001, N002, V001 fixtures and a closed R002 execution gate (`E002` only if activated).

## Allowed write set
- central composition/config/migration wiring required to integrate already-frozen upstream outputs;
- integration tests and startup/restart fixtures;
- integration docs needed to describe one authoritative configuration path.

## Forbidden scope
- redesigning upstream contracts during convergence;
- absorbing unresolved concerns rather than routing them back to the owning Task;
- broad refactors unrelated to integration correctness;
- release judgement or validation waiver.

## Acceptance
- one authoritative configuration path per concern;
- migrations/startup ordering are coherent and reversible/forward-safe as required;
- network and execution gates are integrated without bypass paths;
- no duplicate ownership for lease/image/network/execution state;
- full local typecheck/test suite is green on the stable candidate;
- startup/restart Critical Journeys pass locally before release validation.

## Required gates
- `pnpm typecheck`;
- `pnpm test`;
- focused startup/restart/failure Critical Journeys;
- configuration/migration consistency checks;
- required independent review.

## Validation ownership
INT001 owns integration-level local validation; VAL001 owns exact-SHA release-candidate validation.

## Review policy / risk
- Review: `required`
- Risk: `critical`

## L3 / model routing
- L3: **REQUIRED before dispatch**.
- Strong/Web integration model defines convergence map and conflict ownership.
- Local/coding Builder may execute mechanical wiring after the Execution Pack is exact-base-bound.
- Agent freedom: `F1_BOUNDED_IMPLEMENTATION`; architecture contradictions route upward.

## Merge / execution
- Merge target: `version/v0.3.0`
- Central convergence should serialize conflicting write sets.
- JIT branch + exact-base Execution Pack only after all dependency identities are current.
