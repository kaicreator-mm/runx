# Local Agent Handoff — runx Issue #25 / R002 E2 Research Demo

Repository: `kaicreator-mm/runx`  
Branch: `research/v0.3-assignment-delivery`  
Issue: #25  
Source baseline: `3b7b64ff634364065d1f16c3b42517476dba82be`  
Standard: `ai-development-standard v4.0.0@88aa35a6ac6ceec859c7c1d9114828873842c0c5`

## Role

Act as **Research Demo Executor / Validator**, not Production Builder.

Do not modify production source. The research branch already contains a deterministic E2 fixture and report scaffold.

## Goal

Execute the exact R002 failure model and determine whether the current assignment-redelivery protocol can cause the same immutable assignment identity to execute more than once when the first `Preparing` status is delayed while heartbeats continue.

## Required steps

1. Pull the current remote `research/v0.3-assignment-delivery` branch.
2. Record exact `HEAD` and tree before execution.
3. Use Node >=24 and pnpm 10.15.1 compatible with the repo.
4. Install dependencies without changing dependency versions.
5. Run:

```bash
pnpm install --frozen-lockfile
pnpm typecheck
pnpm exec vitest run packages/control-plane/test/gateway.test.ts --project @ecf/control-plane
pnpm exec vitest run packages/node-agent/test/assignment-redelivery.research.test.ts --project @ecf/node-agent
```

Equivalent package-scoped commands are allowed only if they execute the same test files. Record exact commands.

6. Inspect the new research test output and record:
   - repeated stable assignment identity evidence;
   - `Preparing` delay behavior;
   - runner queue depth;
   - deterministic runtime run count;
   - terminal/effect count.
7. If the fixture has a mechanical compile/test defect, repair **research fixture/docs only** with the minimum necessary change, commit it on the same research branch, rerun the required commands, and record the successor exact HEAD.
8. Do not patch `packages/**/src/**` production behavior under this Issue.
9. Update `docs/research/v0.3/R002-assignment-redelivery-report.md` with final exact evidence and verdict.
10. Comment the same concise closeout back to Issue #25.

## Verdict

- `PASS`: one immutable assignment cannot create a second underlying execution/effect in the exercised ambiguity scenarios.
- `FAIL`: reproducible duplicate underlying execution/effect occurs for one immutable assignment, or ambiguous start is masked and replayed unsafely.
- `BLOCKED`: exact environment/capability blocker prevents execution.

If the research test passes by asserting `runtime.runCount === 2`, that is **evidence for Research Demo FAIL**, not product-test PASS.

## Failure routing

If `FAIL` is confirmed:

- do not repair production code;
- classify whether the evidence proves a narrow assignment-deduplication defect or a broader runtime-incarnation/ambiguous-execution problem;
- recommend activation of E001 in the planning DAG;
- leave E002 unstarted until E001 contract freeze.

## Required closeout fields

```text
ISSUE=#25
SOURCE_BASE=3b7b64ff634364065d1f16c3b42517476dba82be
FINAL_HEAD=<40 sha>
FINAL_TREE=<40 sha>
NODE=<version>
PNPM=<version>
TYPECHECK=PASS|FAIL|BLOCKED
GATEWAY_TEST=PASS|FAIL|BLOCKED
R002_TEST=PASS|FAIL|BLOCKED
ASSIGNMENT_ID=<id>
HEARTBEAT_REDELIVERY_COUNT=<n>
RUNNER_DUPLICATE_QUEUE_COUNT=<n>
RUNTIME_RUN_COUNT=<n>
EFFECT_COUNT=<n>
VERDICT=PASS|FAIL|BLOCKED
CLASSIFICATION=NARROW_DELIVERY_DEDUPE|BROADER_EXECUTION_IDENTITY|NO_DEFECT|BLOCKED
WHAT_PROVEN=<concise>
WHAT_NOT_PROVEN=<concise>
NEXT=<route>
```
