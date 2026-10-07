# E001 Assignment Delivery / Deduplication Contract — v0.3

Status: **CANDIDATE / REQUIRES FRESH INDEPENDENT REVIEW**  
Task: `E001`  
Architecture authority: `docs/L2-ARCHITECTURE-EVIDENCE-v0.3-RESEARCH-ADDENDUM-2026-09-29.md`  
Task Pack: `docs/implementation/v0.3/task-packs/E001_execution-delivery-contract.md`  
L3: `docs/implementation/v0.3/l3/E001_execution-delivery-contract.md`

## 1. Evidence binding

This contract is derived from the adopted R002 result only.

- Research Issue: #25
- executable evidence HEAD: `7890632fa5c2d8567d0b9579dfc9acdb41c116b3`
- final research HEAD: `64940447e3a2f69b14be63c72aa9d1bd64004522`
- final tree: `3492136de817f48a56a7240fd1a21162160efef6`
- Fresh Independent review: #27 comment `5893973353`
- adopted classification: `NARROW_DELIVERY_DEDUPE`

The evidence proves that one immutable assignment can be delivered twice while `Preparing` is delayed and can be executed twice by the current Agent admission/queue path without a new retry or successor authority.

## 2. Scope

This contract governs **assignment delivery admission inside one active Agent incarnation**.

It prevents duplicate execution caused only by duplicate delivery of the same immutable assignment identity.

It does not define general exactly-once Job execution, durable cross-incarnation execution identity, network policy, provider recovery, or snapshot/workspace behavior.

## 3. Normative identity

### E001-C01 — Primary delivery identity

`assignment_id` is the primary immutable delivery identity for duplicate-admission decisions.

For any repeated `assignment_id`, the Agent MUST verify consistency of the surrounding fence tuple:

```text
job_id
job_attempt
lease_id
epoch
```

and any contractually immutable assignment payload fields used by the implementation.

### E001-C02 — Identity conflict is not a harmless duplicate

If the same `assignment_id` is observed with a contradictory fence tuple or materially different immutable assignment content, the Agent MUST fail closed for that delivery.

It MUST NOT:

- enqueue the conflicting assignment;
- silently replace the existing assignment record;
- treat the conflict as an authorized retry.

The implementation MAY emit sanitized protocol-integrity evidence.

## 4. Delivery admission semantics

### E001-C03 — Duplicate admission is idempotent

Within one active Agent incarnation, once an `assignment_id` has been admitted for execution, any later delivery of that same consistent assignment identity MUST NOT create another queue item or another underlying runtime execution.

This applies while the first copy is:

- queued;
- preparing;
- running;
- collecting; or
- locally known terminal during the same Agent incarnation.

### E001-C04 — Redelivery is delivery recovery, not execution authority

Control Plane heartbeat redelivery of the same immutable assignment is a delivery/reconciliation mechanism only.

It MUST NOT be interpreted as authorization for a successor execution.

### E001-C05 — Successor execution requires explicit authority

A successor execution MUST be distinguishable from duplicate delivery by an explicit higher-level authority.

For current v0.3 semantics, a new `job_attempt` created by the accepted retry path is sufficient successor authority when retry policy permits it.

E001 does not introduce a new `ExecutionIdentity` or `RuntimeInstanceIdentity` mechanism.

If later evidence proves that the existing attempt/lease/epoch model cannot represent a required successor/recovery case, that is a new Architecture UNKNOWN and MUST be resolved separately rather than guessed inside E002.

## 5. Fencing and side-effect safety

### E001-C06 — Existing epoch fence remains authoritative

Assignments/results with stale epoch remain rejected/ignored under the existing fencing semantics.

Duplicate-delivery suppression is additive to epoch fencing and MUST NOT weaken it.

### E001-C07 — Existing attempt fence remains authoritative

Status/result events for a stale `job_attempt` remain ignored by the Control Plane.

Duplicate-delivery suppression MUST NOT transform a stale attempt into current work.

### E001-C08 — External-side-effect retry policy remains fail-closed

The current rule that `side_effects=external` work is not automatically replayed after interruption remains authoritative.

Duplicate heartbeat delivery MUST NOT bypass that rule by starting another execution of the same immutable assignment.

### E001-C09 — No exactly-once product claim

The contract MUST be described as:

> idempotent admission for duplicate delivery of one immutable assignment identity inside one active Agent incarnation.

It MUST NOT be described as:

- exactly-once Job execution;
- exactly-once external effects;
- durable once-only execution across Agent/VM replacement.

## 6. Duplicate state behavior

### E001-C10 — Duplicate while queued or active

A duplicate consistent assignment received while the original is queued or active MUST be suppressed before a second queue/run action.

The implementation MAY record a sanitized duplicate-delivery observation.

### E001-C11 — Duplicate after local terminal observation

If the Agent receives the same consistent assignment after the original became locally terminal during the same Agent incarnation, that duplicate is an **admission no-op**.

The Agent MUST:

- suppress the duplicate before any new queue or runtime action;
- preserve the already-known terminal state and outcome/result identity;
- emit no new terminal transition or result solely because the duplicate delivery arrived;
- never treat the duplicate as retry/successor authority.

Existing heartbeat/status convergence for an already-authoritative terminal state MAY continue through the existing protocol, but that convergence MUST be derived from the existing terminal state rather than from the duplicate delivery as a new execution or status authority.

E002 may choose the smallest mechanism that implements this rule, but MUST NOT choose different reconciliation semantics.

### E001-C12 — Local tracking lifetime

The minimum contract requires duplicate-admission memory for the lifetime of the active Agent incarnation and enough locally terminal history to prevent immediate same-incarnation redelivery replay.

The concrete in-memory data structure, eviction policy and bounded retention are E002 implementation details, provided they cannot evict an identity while the Control Plane could still legitimately redeliver it during the same active incarnation.

## 7. Restart / ambiguous-start boundary

R002 and #27 explicitly did **not** prove Agent/runtime restart interleavings.

Therefore:

### E001-C13 — No silent claim of durable restart safety

E002 MUST NOT claim that this contract prevents duplicate execution across Agent process restart, VM restart/replacement, or ambiguous runtime survival unless separate evidence proves that behavior.

### E001-C14 — Restart ambiguity must not redefine retry semantics

A future solution to restart-after-possible-start MUST preserve the rule that infrastructure recovery, assignment redelivery and application retry are different authorities.

If v0.3 later requires a stronger cross-restart no-replay guarantee, the Controller MUST elevate that need to an explicit architecture amendment/research concern before expanding E002.

This boundary is a truthful limitation, not permission to claim restart-safe exactly-once behavior.

## 8. Required adversarial oracle for E002

| Scenario | Expected result |
|---|---|
| one normal delivery | one execution |
| heartbeat transport failure before assignment is received | later delivery may execute once |
| same assignment redelivered while first copy queued | duplicate suppressed; one execution total |
| same assignment redelivered while first copy preparing/running | duplicate suppressed; one execution total |
| same assignment redelivered after same-incarnation local completion | admission no-op: no second queue/run, no duplicate-attributable terminal transition/result, prior terminal outcome unchanged |
| same `assignment_id` with contradictory tuple/content | fail closed; no execution of conflicting copy |
| new permitted `job_attempt` | treated as successor work, not duplicate |
| stale `job_attempt` event | ignored/fenced |
| stale epoch assignment/event | ignored/fenced |
| interrupted `side_effects=external` job | no automatic replay |
| Agent/runtime restart ambiguity | NOT PROVEN by this contract; no false PASS claim |

The first five rows are the minimum regression closure for the R002 defect.

## 9. Compatibility constraints

E001 MUST preserve:

- heartbeat continuation while a job runs;
- JobRunner single-concurrency behavior;
- current Job-level at-least-once semantics;
- current retry policy authority;
- current lease/epoch fencing;
- current stale-attempt handling;
- existing status lifecycle `Preparing -> Running -> Collecting -> terminal`.

The narrow contract does not require a public API break.

## 10. E002 implementation freedom

After this contract is independently frozen, E002 may choose the smallest implementation that satisfies it, including an Agent-side admission ledger/cache, provided:

- identity conflicts fail closed;
- duplicate admission is suppressed before queue/run;
- same-incarnation terminal duplicates are admission no-ops and cannot manufacture a new terminal transition/result or replace the prior outcome;
- bounded retention cannot re-open the demonstrated redelivery window;
- no new cross-restart guarantee is claimed without evidence;
- the exact R002 counterexample becomes a regression test rather than a research-only expected failure.

E002 MUST NOT change the normative semantics above without returning to E001/L2 authority.

## 11. Freeze gate

This candidate becomes **FROZEN** only after a NEW high-capability READ-ONLY reviewer independently verifies:

1. exact R002 evidence binding;
2. consistency with #27 adopted classification;
3. no accidental exactly-once claim;
4. redelivery/retry separation;
5. external-side-effect no-replay preservation;
6. stale attempt/epoch compatibility;
7. restart limitations are truthful and not hidden;
8. the contract is sufficiently precise for a bounded E002 Builder.

Until then, E002 remains blocked.