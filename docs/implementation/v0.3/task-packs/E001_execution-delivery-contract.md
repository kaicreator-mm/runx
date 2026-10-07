# Task Pack — E001 Execution-delivery / fencing contract

Status: **FROZEN-DAG TASK / CONTRACT_CANDIDATE_AWAITING_R1_#31**

## Identity
- Task ID: `E001`
- Version: `v0.3`
- Lane: `execution-contract`
- Integration target: `version/v0.3.0`
- Product/Scope: `docs/PRD-v0.3-SCOPE-AUTHORITY.md`
- Planning DAG: `docs/TASK-DAG-v0.3.md`
- Architecture authority: `docs/L2-ARCHITECTURE-EVIDENCE-v0.3-RESEARCH-ADDENDUM-2026-09-29.md` U-08
- R002 authority: #25 + Fresh Independent #27 comment `5893973353`
- L3: `docs/implementation/v0.3/l3/E001_execution-delivery-contract.md`
- Contract candidate: `docs/implementation/v0.3/contracts/E001-assignment-delivery-contract.md`
- Candidate checkpoint: `15ac77e4daf37850a3234aeaf6a63cd0988a8534`
- Contract blob: `bbeca1b970e9eaed55887fd3b0eed69aa7d9c9c1`
- Prior review #30: BLOCKED at independence preflight; no merits review
- Current required Fresh Independent review: **#31**

## Activation
U-08 is adopted as `RESOLVED / FAIL / NARROW_DELIVERY_DEDUPE`. E001 is therefore ACTIVE.

## Goal
Freeze the minimum assignment-delivery/deduplication/fencing contract that prevents heartbeat redelivery of one immutable assignment from causing a second execution/effect while preserving at-least-once Job semantics.

## Required contract
1. same immutable `assignment_id` with consistent job/attempt/lease/epoch is idempotent at Agent admission;
2. redelivery is reconciliation/delivery, not retry authority;
3. successor execution requires explicit retry/recovery authority;
4. `side_effects=external` no-auto-replay remains fail-closed;
5. attempt/lease/epoch stale fencing remains authoritative;
6. no general exactly-once claim;
7. cross-restart / ambiguous-start safety is not claimed by the R002 evidence.

## Allowed write set
- execution/assignment contracts and contract docs;
- contract/adversarial test seeds;
- narrowly required schema/type clarification.

## Forbidden scope
- E002 production repair;
- generalized execution/runtime identity absent new evidence;
- provider/network changes;
- exactly-once semantics;
- automatic external-side-effect replay.

## Acceptance
- delivery identity and duplicate admission are unambiguous;
- retry/successor authority is distinct from redelivery;
- identity conflict fails closed;
- stale attempt/epoch behavior remains fenced;
- exact R002 delayed-Preparing counterexample becomes the E002 oracle;
- restart boundary and no-exactly-once limits are explicit.

## Required gates
- contract/adversarial oracle;
- Fresh Independent **#31 FINAL=PASS** before E001 freeze.

## Validation ownership
E001 owns contract correctness; E002 owns production behavior; V001 owns reusable regression; VAL001 owns release journey.

## Review / model routing
- Risk: `critical`
- Review: `required`
- Agent freedom: `F3_ARCHITECTURE_REQUIRED`
- Strong model owns contract semantics; bounded/lower-cost Builder starts only after freeze via E002.

## Dependency / execution
- Stage-2 research is closed.
- E002 is required but `BLOCKED_ON_E001_FREEZE`.
- No E002 production branch/Execution Pack before #31 PASS and READY admission.
