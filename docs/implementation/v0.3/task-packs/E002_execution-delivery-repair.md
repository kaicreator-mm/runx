# Task Pack — E002 Execution-delivery / fencing repair

Status: **PRE-FREEZE / CONDITIONAL_ON_E001**

## Identity
- Task ID: `E002`
- Version: `v0.3`
- Lane: `execution-core`
- Integration target: `version/v0.3.0`
- Planning checkpoint: `adfe6901d16586ff7c61fc717699c503f9e2aef2`
- Authorities: frozen E001 contract if activated; #25 counterexample/evidence

## Goal
Implement the minimum production repair required by E001 so one immutable assignment cannot silently produce duplicate execution/effects and delivery ambiguity cannot bypass external-side-effect safety.

## Dependencies / activation
- **Dormant unless E001 freezes a production change.**
- No implementation is allowed from external-project analogy alone.

## Allowed write set
- control-plane assignment delivery/store/gateway logic required by E001;
- node-agent dispatch/runner dedupe/fencing logic required by E001;
- focused migrations/tests/evidence needed for the contract.

## Forbidden scope
- network enforcement work;
- unrelated scheduler/provider redesign;
- generalized exactly-once claim;
- broader Runtime/Workspace platform work.

## Acceptance
- same immutable assignment identity cannot create a second underlying effect under E001 fault cases;
- explicit retry/successor execution remains possible only under authorized attempt/execution semantics;
- external-side-effect jobs are never silently replayed because a transport outcome is ambiguous;
- stale result/update is rejected/fenced as frozen by E001;
- recovery behavior is observable and regression-covered.

## Required gates
- focused fault-injection integration matching #25;
- duplicate delivery and lost/delayed status tests;
- restart/stale result/no-replay negatives;
- full relevant local tests;
- required independent review.

## Validation ownership
Concern owns focused E2 implementation validation; version closure owns candidate-level execution journey.

## Review policy / risk
- Review: `required`
- Risk: `critical`

## L3 / model routing
- L3: **REQUIRED** and should derive directly from frozen E001.
- Strong/Web prepares semantic/interface seed and negative oracle.
- Preferred implementation: lower-cost/strong coding Builder under `F1_BOUNDED_IMPLEMENTATION` once Execution Pack is current.
- Agent freedom: `F1_BOUNDED_IMPLEMENTATION`.

## Merge / execution
- Merge target: `version/v0.3.0`
- JIT branch + exact-base Execution Pack only after E001 completion.
