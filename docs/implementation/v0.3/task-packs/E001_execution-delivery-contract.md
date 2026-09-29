# Task Pack — E001 Execution-delivery / fencing contract

Status: **PRE-FREEZE / CONDITIONAL_ON_R002**

## Identity
- Task ID: `E001`
- Version: `v0.3`
- Lane: `execution-contract`
- Integration target: `version/v0.3.0`
- Planning checkpoint: `adfe6901d16586ff7c61fc717699c503f9e2aef2`
- Authorities: #25 result when available; L2 research addendum U-08; research #13/#19/#21/#22

## Goal
If #25 proves a current correctness gap, freeze the minimum execution-delivery/fencing contract needed to distinguish redelivery, successor retry, ambiguous start and stale result without claiming general exactly-once execution.

## Dependencies / activation
- **Dormant until #25 resolves and its result is adopted into L2.**
- If #25 PASS shows current identities/protocol are sufficient, close this Task as `NO_CHANGE_REQUIRED` / superseded without implementation.

## Allowed write set
- execution/assignment public/internal contract definitions;
- contract tests/adversarial oracle;
- L2/contract docs required to freeze the adopted semantics.

## Forbidden scope
- implementation repair owned by E002;
- redesign unrelated Job semantics;
- introduce RuntimeInstanceIdentity solely by analogy to external projects;
- claim exactly-once Job execution.

## Acceptance
- contract names the immutable execution/delivery identities actually required by #25 evidence;
- duplicate redelivery vs explicit retry/successor execution are unambiguous;
- ambiguous-start/no-replay behavior for external side effects is explicit;
- stale attempt/epoch/execution result authority is explicit;
- backward compatibility and migration impact are documented;
- negative/adversarial oracle is defined for E002.

## Required gates
- contract/schema tests;
- adversarial state-transition tests/oracle;
- required independent review.

## Validation ownership
E001 owns contract correctness; E002 owns implementation behavior; VAL001 owns release-level journey.

## Review policy / risk
- Review: `required`
- Risk: `critical` if activated.

## L3 / model routing
- L3: **REQUIRED**.
- Preferred authority: Strong/Web architecture model.
- Agent freedom: `F3_ARCHITECTURE_REQUIRED` for contract formation; after freeze, mechanics may be delegated under E002.

## Merge / execution
- Merge target: `version/v0.3.0`
- No implementation branch/Execution Pack until #25 activates this task and L2 is amended.
