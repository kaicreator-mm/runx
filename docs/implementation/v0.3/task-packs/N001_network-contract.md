# Task Pack — N001 Network enforcement contract and evidence model

Status: **PRE-FREEZE / BLOCKED_ON_R001**

## Identity
- Task ID: `N001`
- Version: `v0.3`
- Lane: `network-contract`
- Integration target: `version/v0.3.0`
- Product/Scope: `docs/PRD-v0.3-SCOPE-AUTHORITY.md`
- Planning DAG: `docs/TASK-DAG-v0.3.md`
- Authorities: #12 E3 result, ADR-006, external evidence #13/#20/#21

## Goal
Freeze the production network-enforcement contract and evidence model from project-local E3 evidence, including policy revision/currentness, readiness ordering, counters/actions and fail-closed failure semantics.

## Dependencies / activation
- Product/scope prerequisite is satisfied.
- **Blocked only on #12 / R001**.
- #12 result must be adopted into L2 before this Task can become READY.

## Allowed write set
- network policy/enforcement contracts and schemas;
- contract/adversarial tests;
- architecture/contract docs required to freeze the proven mechanism.

## Forbidden scope
- production gateway/worker implementation owned by N002;
- using DSec/E2B/Cloudflare evidence as a substitute for runx #12 E3;
- hostile multi-tenant isolation claims;
- unrelated provider/job semantics.

## Acceptance
- policy revision and enforcement assignment/currentness identity are explicit;
- execution/readiness ordering matches the mechanism actually proven by #12;
- metadata deny, egress class and byte/cost action semantics are explicit;
- enforcement component unavailable/stale policy behavior is fail-closed as proven;
- evidence schema binds job/lease/policy/enforcer identity and action without secrets;
- compatibility/migration impact is explicit.

## Required gates
- contract/schema tests;
- adversarial policy-currentness/readiness tests;
- negative/failure oracle matching #12;
- required independent review.

## Validation ownership
N001 owns contract correctness; N002 owns implementation validation; #12 remains architecture evidence; VAL001 owns release truth.

## Review policy / risk
- Review: `required`
- Risk: `critical`

## L3 / model routing
- L3: **REQUIRED**.
- Preferred authority: Strong/Web architecture/security model prepares semantic/interface seed.
- Agent freedom: `F3_ARCHITECTURE_REQUIRED` while contract is being frozen.

## Merge / execution
- Merge target: `version/v0.3.0`
- No JIT branch or Execution Pack until #12 is closed, its result is adopted into L2, and Task DAG materialization admits N001 as READY.