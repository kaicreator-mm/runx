# R002 / Issue #25 — Assignment Redelivery E2 Research Demo Report

Status: **NOT_RUN — executable fixture prepared**  
Hypothesis authority: GitHub Issue #25  
Source baseline: `3b7b64ff634364065d1f16c3b42517476dba82be`  
Research branch: `research/v0.3-assignment-delivery`  
Evidence strength: **E2**

## 1. Hypothesis

For one immutable `assignment_id / job_id / job_attempt / lease_id / epoch` tuple, temporary ambiguity in the first `Preparing` transition must not create more than one underlying runtime execution/effect unless an explicit successor attempt/execution is authorized.

This is not an exactly-once Job claim.

## 2. Real components under test

Control-plane side, existing executable regression:

- `packages/control-plane/src/store/sqlite.ts::nextAssignment()`
- `packages/control-plane/src/agent-gateway.ts::heartbeat()`
- `packages/control-plane/test/gateway.test.ts`

The existing Gateway test already proves that while the Job remains `Acquiring`, the same stable `assignment_id` is redelivered on a later heartbeat and stops being redelivered after `Preparing` reaches the Control Plane.

Agent side, new research fixture:

- real `AgentLoop` from `packages/node-agent/src/agent.ts`;
- real `JobRunner` queue/pump from `packages/node-agent/src/runner.ts`;
- deterministic runtime effect counter;
- deterministic fake transport that delays the first `Preparing` status while heartbeats continue;
- `packages/node-agent/test/assignment-redelivery.research.test.ts`.

No production source is modified by this Research Demo.

## 3. Scenario matrix

| Scenario | Evidence | Expected interpretation | Result |
|---|---|---|---|
| Normal CP assignment -> Preparing -> no later redelivery | existing `gateway.test.ts` | baseline control | NOT_RUN in this report |
| CP remains Acquiring -> same assignment redelivered | existing `gateway.test.ts` | proves redelivery is intentional/stable-id | NOT_RUN in this report |
| Preparing delayed while heartbeat succeeds and same assignment redelivers | new node-agent research test | if runtime count becomes 2, hypothesis FAIL | NOT_RUN |
| Heartbeat transport fails before Agent receives assignment | new node-agent research test | no execution before eventual delivery | NOT_RUN |
| Stale epoch/status result | existing gateway/runner regressions | stale work/result fenced | NOT_RUN in this report |
| Agent/runtime restart after possible start | Issue #25 required scenario | requires follow-up evidence if not needed to establish counterexample | NOT_RUN |

## 4. Commands

From a clean checkout of the research branch with Node >=24 and pnpm 10.15.1:

```bash
git checkout research/v0.3-assignment-delivery
git rev-parse HEAD
pnpm install --frozen-lockfile
pnpm typecheck
pnpm exec vitest run packages/control-plane/test/gateway.test.ts --project @ecf/control-plane
pnpm exec vitest run packages/node-agent/test/assignment-redelivery.research.test.ts --project @ecf/node-agent
```

If the repository's Vitest CLI does not accept file + `--project` in that order, use the package scripts or an equivalent command that runs the same exact files; record the exact command used.

## 5. Required observations

Record:

- final research exact HEAD/tree;
- Node/pnpm versions;
- each command and exit status;
- stable assignment identity observed by the Control Plane test;
- Agent heartbeat count before duplicate delivery;
- runner queue depth after duplicate delivery;
- Preparing attempt count;
- underlying deterministic runtime `runCount`;
- completed/effect count;
- stale epoch regression outcome;
- any test harness limitation.

## 6. Verdict rules

### PASS

Only if exercised ambiguity/redelivery scenarios establish that one immutable assignment cannot create duplicate underlying execution/effect and no external-side-effect replay path is masked.

### FAIL

If the new deterministic counterexample test passes while asserting `runtime.runCount === 2` for the same immutable assignment, the Research Demo verdict is **FAIL**: current assignment redelivery + Agent queue semantics can duplicate one assignment's underlying execution when `Preparing` is delayed.

A FAIL does not authorize a production patch on this branch. It routes to L2 and E001.

### BLOCKED

Only if the fixture cannot be executed in a conformant environment; record the exact blocker.

## 7. Architecture routing after executable evidence

If FAIL is confirmed as the narrow duplicate-delivery counterexample:

```text
#25 FAIL
-> L2 adopts exact counterexample
-> activate E001
-> freeze assignment delivery / dedupe / ambiguous-start contract
-> materialize E002 only after E001
```

Do not introduce `ExecutionIdentity` or `RuntimeInstanceIdentity` unless evidence shows the narrow assignment-dedupe contract is insufficient.

## 8. What this report does NOT prove

Even after execution, this report does not prove:

- general exactly-once Job execution;
- network hard-gate correctness (#12);
- provider Spot recovery correctness;
- hostile multi-tenant isolation;
- all restart/transport interleavings;
- release readiness.

## 9. Final evidence

Fill after execution:

```text
FINAL_HEAD=
FINAL_TREE=
TYPECHECK=
CONTROL_PLANE_GATEWAY_TEST=
NODE_AGENT_R002_TEST=
RUNTIME_RUN_COUNT=
EFFECT_COUNT=
VERDICT=NOT_RUN
WHAT_PROVEN=
WHAT_NOT_PROVEN=
NEXT=
```
