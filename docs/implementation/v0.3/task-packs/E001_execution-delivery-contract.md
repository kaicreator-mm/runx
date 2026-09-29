# Task Pack — E001 Execution-delivery / fencing contract

Status: **PRE-FREEZE / CONTRACT_CANDIDATE_AWAITING_REVIEW_#30**

## Identity
- Task ID: `E001`
- Version: `v0.3`
- Lane: `execution-contract`
- Integration target: `version/v0.3.0`
- Product/Scope: `docs/PRD-v0.3-SCOPE-AUTHORITY.md`
- Planning DAG: `docs/TASK-DAG-v0.3.md`
- Architecture authority: `docs/L2-ARCHITECTURE-EVIDENCE-v0.3-RESEARCH-ADDENDUM-2026-09-29.md` U-08 disposition
- Research authority: #25 R002 FAIL
- Independent adoption review: #27 comment `5893973353`
- L3: `docs/implementation/v0.3/l3/E001_execution-delivery-contract.md`
- Contract candidate: `docs/implementation/v0.3/contracts/E001-assignment-delivery-contract.md`
- Contract candidate checkpoint: `version/v0.3.0@15ac77e4daf37850a3234aeaf6a63cd0988a8534`
- Contract blob: `bbeca1b970e9eaed55887fd3b0eed69aa7d9c9c1`
- Required Fresh Independent contract review: #30

## Activation
R002 is adopted into L2 as:

```text
U-08 = RESOLVED / FAIL
CLASSIFICATION = NARROW_DELIVERY_DEDUPE
E001_ROUTE = ACTIVATE_NARROW_CONTRACT
```

Exact evidence:
- executable evidence HEAD: `7890632fa5c2d8567d0b9579dfc9acdb41c116b3`
- final research HEAD: `64940447e3a2f69b14be63c72aa9d1bd64004522`
- final tree: `3492136de817f48a56a7240fd1a21162160efef6`

E001 is active as architecture/contract work. A candidate contract now exists but is **not frozen until #30 returns PASS**. E002 remains blocked until that freeze and final Task DAG materialization/READY admission.

## Goal
Freeze the minimum assignment-delivery/deduplication/fencing contract needed to prevent heartbeat redelivery of one immutable assignment from causing a second underlying execution/effect, while preserving current at-least-once Job semantics and side-effect-aware retry policy.

## Adopted problem statement
The current protocol can execute one immutable assignment twice:

```text
same assignment_id/job_id/job_attempt/lease_id/epoch
-> first Preparing status delayed
-> CP still observes Job=Acquiring
-> same assignment redelivered
-> AgentLoop dispatches again
-> JobRunner queues again
-> runtime/effect executes twice
```

The evidence does **not** require a broader `ExecutionIdentity` or `RuntimeInstanceIdentity` feature to explain the demonstrated defect.

## Required contract
1. **Immutable assignment delivery is idempotent at Agent admission.** Re-receiving the same immutable assignment identity MUST NOT enqueue a second underlying execution.
2. **Redelivery is not retry authority.** Heartbeat redelivery of the same immutable assignment is delivery/reconciliation only, never authorization for a successor execution.
3. **Successor execution requires explicit authority.** A legitimate retry/recovery execution must be tied to an explicit new Job attempt or another contractually distinct successor authority frozen by E001; existing evidence does not justify inventing a new runtime-incarnation model.
4. **External side-effect safety remains fail-closed.** Delivery ambiguity MUST NOT bypass the current rule that `side_effects=external` is not automatically replayed.
5. **Epoch/attempt fencing remains authoritative.** Existing stale epoch and stale attempt checks remain required; E001 extends them only if a concrete contract gap is demonstrated.
6. **No exactly-once claim.** The product remains at-least-once at Job level; this contract only prevents duplicate execution caused by duplicate delivery of the same immutable assignment.
7. **Restart ambiguity remains explicit.** Agent/runtime restart-before-start and restart-after-possible-start were not proven by R002; #30 must verify the candidate does not silently claim cross-restart safety.

## Allowed write set
- execution/assignment contract definitions and documentation;
- contract/adversarial tests or test seeds;
- L2/Task Pack/L3 material required to freeze the contract;
- narrowly required schema/type clarification if contract representation needs it.

## Forbidden scope
- production behavior repair owned by E002;
- generalized exactly-once execution;
- provider/network changes;
- new `ExecutionIdentity` / `RuntimeInstanceIdentity` solely by analogy;
- automatic replay of external-side-effect jobs;
- treating R002 research branch as production implementation.

## Acceptance
- immutable assignment identity used for duplicate admission is explicit;
- repeated delivery of the same identity has one allowed execution outcome: reconcile/suppress duplicate, never start another run;
- explicit retry/successor authority is distinct from redelivery;
- status/result behavior for a suppressed duplicate cannot manufacture a second execution;
- stale attempt/epoch results remain fenced;
- external-side-effect no-replay rule is preserved;
- restart/ambiguous-start boundaries are truthfully limited;
- E002 receives a deterministic adversarial oracle based on the exact R002 failure window;
- no exactly-once claim is introduced.

## Required gates
- contract/schema tests where representation changes;
- adversarial oracle covering exact R002 delayed-Preparing redelivery;
- duplicate-identical-delivery negative test;
- explicit retry/new-attempt positive test;
- stale attempt/epoch negative tests remain green;
- external-side-effect no-replay regression;
- **Fresh Independent review #30 PASS** before contract freeze.

## Validation ownership
E001 owns contract correctness. E002 owns production behavior. V001 owns reusable deterministic regression fixtures. VAL001 owns release-level execution journey.

## Review policy / risk
- Review: `required`
- Risk: `critical`
- Agent freedom: `F3_ARCHITECTURE_REQUIRED`

## L3 / model routing
- L3: **READY** at `docs/implementation/v0.3/l3/E001_execution-delivery-contract.md`.
- Preferred authority: Strong/Web architecture model.
- Lower-cost Builder is **not** allowed to choose the contract semantics.
- After #30 PASS freezes E001, E002 may use Strong semantic seed + bounded/local Builder for implementation mechanics.

## Dependency / materialization posture
- R002/#25 evidence is adopted.
- Overall v0.3 Task DAG is still PRE-FREEZE because R001/U-01 awaits Fresh Independent rereview #29.
- E001 contract review #30 may proceed in parallel with #29.
- Do not create E002 implementation branch or exact-base Execution Pack until #30 PASS, final Task DAG freeze and READY admission.

## Merge / execution
- Integration target: `version/v0.3.0`
- No production implementation is authorized by this Task Pack.