# Task Pack — N002 Real network enforcement implementation

Status: **PRE-FREEZE / BLOCKED_ON_N001**

## Identity
- Task ID: `N002`
- Version: `v0.3`
- Lane: `network-core`
- Integration target: `version/v0.3.0`
- Planning checkpoint: `adfe6901d16586ff7c61fc717699c503f9e2aef2`
- Authority: frozen N001 contract and adopted #12 evidence

## Goal
Implement the real worker/regional egress enforcement boundary exactly as frozen by N001, including policy currentness/readiness, metadata blocking, egress classes, accounting/action semantics and fail-closed recovery.

## Dependencies / activation
- **Blocked on N001**.
- Production mechanism must correspond to the boundary proven/adopted from #12.

## Allowed write set
- network/gateway implementation selected by N001;
- narrowly required control-plane/worker integration for policy binding/currentness;
- tests/config/migrations/evidence wiring required by N001.

## Forbidden scope
- changing N001 contract during implementation without amendment;
- weakening fail-closed behavior to pass tests;
- unrelated scheduler/provider/CI changes;
- claiming hostile multi-tenant isolation.

## Acceptance
- egress class and metadata deny match frozen contract;
- byte/cost threshold action matches frozen contract and is idempotent under report retry;
- stale/missing policy cannot make Runtime READY or begin execution when contract forbids it;
- enforcer restart/unavailability follows proven fail-closed behavior;
- evidence binds exact job/lease/policy/enforcer identity without secrets;
- direct-IP/DNS bypass cases in scope are closed.

## Required gates
- focused unit/integration/adversarial tests;
- repeated E2 local/integration failure cases;
- repeated real E3 tuple matching #12 before release;
- required independent review.

## Validation ownership
Concern owns implementation-focused validation; version closure owns exact-candidate E3/release tuple.

## Review policy / risk
- Review: `required`
- Risk: `critical`

## L3 / model routing
- L3: **REQUIRED**, derived from N001 and #12.
- Strong/Web provides contract seed/failure oracle; repository mechanics may be delegated to a bounded coding/Local Builder.
- Agent freedom: `F1_BOUNDED_IMPLEMENTATION`.

## Merge / execution
- Merge target: `version/v0.3.0`
- JIT branch + exact-base Execution Pack only after N001 is merged/current.
