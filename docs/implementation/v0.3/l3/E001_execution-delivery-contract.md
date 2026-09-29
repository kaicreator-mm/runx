# L3 Implementation Evidence — E001 Execution-delivery / fencing contract

Status: **READY / CONTRACT-FORMATION REFERENCE PACK**  
Task Pack: `docs/implementation/v0.3/task-packs/E001_execution-delivery-contract.md`  
Architecture authority: `docs/L2-ARCHITECTURE-EVIDENCE-v0.3-RESEARCH-ADDENDUM-2026-09-29.md`  
Research authority: #25 + independent review #27  
Executor class: **Strong/Web architecture model (`F3_ARCHITECTURE_REQUIRED`)**

## 1. Purpose

Give the E001 contract author a bounded, source-backed reference pack so the contract is derived from the proven runx failure rather than from generic distributed-systems analogy.

E001 is **not** a production repair task. It freezes the minimum contract that E002 must later implement.

## 2. Exact adopted evidence

R002 exact identities:

- source baseline: `3b7b64ff634364065d1f16c3b42517476dba82be`
- executable evidence HEAD: `7890632fa5c2d8567d0b9579dfc9acdb41c116b3`
- final research HEAD: `64940447e3a2f69b14be63c72aa9d1bd64004522`
- final tree: `3492136de817f48a56a7240fd1a21162160efef6`
- fixture: `packages/node-agent/test/assignment-redelivery.research.test.ts`
- report: `docs/research/v0.3/R002-assignment-redelivery-report.md`
- independent review: #27 comment `5893973353`

Adopted verdict:

```text
FAIL
CLASSIFICATION=NARROW_DELIVERY_DEDUPE
L2_ADOPTION=APPROVE_FAIL
E001_ROUTE=ACTIVATE_NARROW_CONTRACT
```

## 3. Reference priority

### 3.1 Tests / executable evidence — highest priority

**Primary oracle**

`research/v0.3-assignment-delivery@7890632fa5c2d8567d0b9579dfc9acdb41c116b3`

`packages/node-agent/test/assignment-redelivery.research.test.ts`

The fixture composes real `AgentLoop + JobRunner`, delivers the same immutable assignment on consecutive successful heartbeats while the first `Preparing` call is delayed, then observes:

```text
same assignment_id/job_id/job_attempt/lease_id/epoch
runner queuedCount -> 1
runtime.runCount -> 2
effect/completion count -> 2
```

A second scenario proves a heartbeat transport failure **before** assignment receipt does not itself create duplicate execution.

**Control Plane redelivery regression**

`packages/control-plane/test/gateway.test.ts`

Existing gateway coverage is the CP-side reference for two facts used by R002:

- stable assignment identity is redelivered while the Job remains `Acquiring`;
- redelivery stops after `Preparing` reaches the Control Plane.

**Existing Agent tests**

- `packages/node-agent/test/agent.test.ts`
- `packages/node-agent/test/runner.test.ts`

Use these to preserve existing heartbeat-continuation and single-concurrency/queue semantics. Do not replace the current queue model merely to close R002.

### 3.2 Contract / interface references

**Assignment delivery boundary**

`packages/node-agent/src/agent.ts`

Current behavior:

```text
heartbeat response contains assignment
-> stale epoch check
-> dispatch(assignment)
-> runner.execute(assignment) asynchronously
```

Heartbeats intentionally continue while execution is in progress. Any E001 contract must preserve that property.

**Runner admission boundary**

`packages/node-agent/src/runner.ts`

Current `JobRunner.execute()` unconditionally appends every received assignment to `queue`, then `pump()` serializes execution. Single concurrency therefore prevents simultaneous execution but does **not** prevent duplicate sequential execution.

`executeOne()` already rejects stale epochs and reports status transitions `Preparing -> Running -> Collecting -> terminal`.

**Control Plane boundary**

`packages/control-plane/src/agent-gateway.ts`

Current heartbeat logic obtains `store.nextAssignment(...)`, builds the assignment, and marks it delivered before returning the heartbeat response. Status events reject stale attempts and epoch mismatch, but duplicate local execution of the same still-current assignment is not prevented by those checks.

The contract must therefore distinguish:

```text
same immutable assignment redelivery
!=
explicit successor retry/new attempt
```

### 3.3 Core implementation reference

The mature local seam closest to the defect is **Agent admission**, not a new distributed scheduler abstraction:

```text
AgentLoop heartbeat response
        |
        v
assignment admission / dedupe boundary   <-- E001 contract seam
        |
        v
JobRunner queue
        |
        v
runtime execution
```

The current evidence is sufficient to require idempotent admission for one immutable assignment identity. It is **not** sufficient to require a generalized durable execution-runtime identity service.

## 4. Contract kernel to freeze

E001 should produce a contract equivalent in meaning to the following, without prescribing premature implementation details.

### K1 — Immutable delivery identity

For v0.3, the identity used to recognize duplicate delivery MUST include enough existing fields to prove that two deliveries represent the same logical assignment. The R002 tuple is:

```text
assignment_id
job_id
job_attempt
lease_id
epoch
```

`assignment_id` is the primary delivery identity; the surrounding tuple is a consistency/fencing check, not permission to accept contradictory identity reuse.

### K2 — Duplicate delivery is idempotent

When an Agent receives an assignment that is already:

- admitted/queued;
- running; or
- known completed for the same active local incarnation,

that redelivery MUST NOT enqueue/start a second underlying execution.

The duplicate may be ignored or reconciled, but must not create another effect.

### K3 — Redelivery is not successor authority

Control Plane redelivery while `Job=Acquiring` exists to recover ambiguous **delivery**, not to authorize another execution.

A successor execution requires explicit retry/recovery authority. In current v0.3 semantics the strongest existing authority is a new `job_attempt` produced by the retry path.

Do not invent a new successor mechanism unless an adversarial case proves the existing attempt/lease/epoch model cannot express the required behavior.

### K4 — External-side-effect fail-closed rule

The existing `side_effects=external` no-auto-replay rule remains authoritative. Duplicate delivery suppression must happen below that policy so delivery ambiguity cannot accidentally bypass it.

### K5 — Existing fences stay in force

- stale epoch remains rejected;
- stale `job_attempt` results remain ignored;
- release/shutdown fencing remains unchanged unless a concrete incompatibility is demonstrated.

Dedupe is additive to those fences, not a replacement.

### K6 — No exactly-once claim

The contract MUST explicitly state:

```text
Job semantics remain at-least-once.
The guarantee added by E001 is narrower:
one immutable assignment delivery identity cannot start a second execution merely because that same assignment was redelivered.
```

### K7 — Restart/ambiguous-start boundary

R002 did not exercise:

- Agent restart before runtime start;
- Agent/runtime restart after execution may have started;
- durable local dedupe state across process/VM replacement.

E001 must not silently claim those cases are solved. It must classify them as either:

1. safely handled by existing attempt/lease/epoch semantics with a written proof/test oracle; or
2. explicitly unresolved/future research input that E002 is not allowed to guess around.

If satisfying v0.3 requires durable cross-restart execution identity, that is an architecture escalation and must be justified by evidence rather than added opportunistically.

## 5. Required adversarial oracle

E001 must hand E002 at least this matrix:

| Scenario | Required contract outcome |
|---|---|
| first delivery only | execute once |
| heartbeat response lost before Agent receives assignment | eventual redelivery may execute once |
| identical assignment redelivered while first copy queued | second delivery does not enqueue |
| identical assignment redelivered while first copy running | second delivery does not start another run |
| identical assignment redelivered after local completion but before CP state convergence | no second effect; reconciliation behavior explicit |
| same assignment_id with contradictory tuple/content | fail closed / protocol error; never treat as harmless duplicate |
| new explicit Job attempt | eligible as successor work under normal retry policy |
| stale Job attempt result | ignored/fenced |
| stale epoch assignment/result | ignored/fenced |
| `side_effects=external` interruption | no automatic replay |
| Agent restart before execution starts | declared behavior required; no false claim work ran |
| Agent/runtime restart after possible start | declared ambiguous behavior; no silent external replay |

The first five rows are the minimum narrow-dedupe contract. The last two are boundary cases that must be truthfully classified even if they remain outside the narrow production repair.

## 6. Failure handling requirements

### Identity conflict

If `assignment_id` is reused with a different `job_id`, `job_attempt`, `lease_id`, `epoch`, or materially different assignment content, do **not** collapse it as a duplicate. Treat it as a protocol-integrity failure and fail closed.

### Duplicate while active

No second queue item or runtime invocation. The implementation may log a sanitized duplicate-delivery observation, but logging/evidence must not expose secrets.

### Duplicate after terminal local observation

Must not replay solely because the CP still believes the Job is `Acquiring`. E001 should specify whether the Agent re-emits/reconciles status or simply suppresses duplicate execution; E002 must not choose ad hoc behavior.

### Process restart

Do not promise durable dedupe across restart unless E001 explicitly selects and justifies a durable identity/state mechanism. Current evidence only mandates closing the demonstrated in-process redelivery window.

## 7. Closest mature references

Priority is local runx evidence, not external projects.

External research may be used only to challenge the contract boundary:

- #19 Nomad: allocation/execution lineage and stale-successor reasoning;
- #13 Cloudflare Computer: execution/runtime identity and ambiguous dispatch patterns;
- #21 DSec: execution lifetime separated from preemptible infrastructure lifetime;
- #22 AgentENV: runtime incarnation/snapshot comparison.

**Do not** import their identity models unless runx-specific evidence requires them.

## 8. Do / Don't

### Do

- derive semantics from R002 exact evidence;
- keep the repair seam narrow around assignment admission/deduplication;
- preserve heartbeat continuation while jobs run;
- preserve existing stale epoch/attempt fencing;
- preserve external-side-effect no-auto-replay policy;
- define contradictory identity reuse as fail-closed;
- give E002 deterministic positive + negative tests.

### Don't

- do not claim exactly-once execution;
- do not add generalized `ExecutionIdentity` or `RuntimeInstanceIdentity` just because adjacent systems have them;
- do not solve network/provider concerns here;
- do not convert redelivery into a new retry mechanism;
- do not let a lower-cost Builder decide unresolved architecture semantics;
- do not merge the R002 research fixture as production behavior without converting it into the proper E002 regression shape.

## 9. E001 completion evidence

E001 can be considered contract-frozen only when:

1. the contract text/types/oracle satisfy K1-K7;
2. the exact R002 counterexample is represented in the adversarial oracle;
3. explicit successor retry vs duplicate delivery is unambiguous;
4. restart/ambiguous-start boundaries are truthfully classified;
5. external-side-effect no-replay is preserved;
6. required Fresh Independent contract review returns PASS with no adoption-blocking P0/P1;
7. E002 Task Pack/L3 can be revised from this frozen contract without inventing semantics.

No production implementation is part of E001.