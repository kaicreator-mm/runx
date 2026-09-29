# R002 / Issue #25 — Assignment Redelivery E2 Research Demo Report

Status: **EXECUTED — Research Demo verdict FAIL (counterexample confirmed)**  
Hypothesis authority: GitHub Issue #25  
Source baseline: `3b7b64ff634364065d1f16c3b42517476dba82be`  
Research branch: `research/v0.3-assignment-delivery`  
Evidence strength: **E2**  
Executed: 2026-09-29, Node v26.8.1, pnpm 10.15.1, Windows (win32 10.0.26200)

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
| Normal CP assignment -> Preparing -> no later redelivery | existing `gateway.test.ts` (full pool agent flow, lines ~100-115) | baseline control | **PASS** — 13/13; same `assignment_id` redelivered while Acquiring, redelivery stops after `Preparing` reaches CP |
| CP remains Acquiring -> same assignment redelivered | existing `gateway.test.ts` | proves redelivery is intentional/stable-id | **PASS** — stable `assignment_id` on consecutive heartbeats |
| Preparing delayed while heartbeat succeeds and same assignment redelivers | new node-agent research test, scenario 1 | if runtime count becomes 2, hypothesis FAIL | **COUNTEREXAMPLE CONFIRMED** — `runCount=2`, `effects=2`, two full `Preparing→Running→Collecting→Completed` lifecycles for one immutable assignment |
| Heartbeat transport fails before Agent receives assignment | new node-agent research test, scenario 2 | no execution before eventual delivery | **PASS** — `runCount=0` before redelivery; exactly 1 execution after; no duplicate |
| Stale epoch/status result | existing gateway/runner regressions | stale work/result fenced | covered by existing suites in the 84-test node-agent run and 13-test gateway run (not individually reported here) |
| Agent/runtime restart after possible start | Issue #25 required scenario | requires follow-up evidence if not needed to establish counterexample | **NOT_EXERCISED** — counterexample established without restart; remains open input for the E001 contract freeze |

## 4. Commands

Executed from a clean checkout of the research branch with Node v26.8.1 and pnpm 10.15.1:

```bash
git checkout research/v0.3-assignment-delivery   # pulled HEAD 4953396d4257298aac2b2cda2a45b83857855277
pnpm install --frozen-lockfile                    # exit 0
pnpm typecheck                                    # exit 2 — see typecheck note below
pnpm exec vitest run packages/control-plane/test/gateway.test.ts --project @ecf/control-plane   # 13/13 PASS
pnpm exec vitest run packages/node-agent/test/assignment-redelivery.research.test.ts --project @ecf/node-agent   # 2/2 PASS (counterexample)
```

Additional verification: `pnpm exec vitest run --project @ecf/node-agent` — 84/84 PASS (fixture repairs caused no regressions).

### Typecheck note (pre-existing baseline defect, unrelated to R002)

Repository-wide `pnpm typecheck` fails with exactly one error:

```text
packages/control-plane/test/woodpecker.test.ts(287,12): error TS2532: Object is possibly 'undefined'.
```

This error was **reproduced identically on the source baseline `3b7b64f`** in a separate git worktree with the same frozen lockfile, and the research branch does not modify any `packages/**` file except adding the R002 research test (verified by `git diff --stat 3b7b64f..HEAD -- packages/`). It is therefore a pre-existing baseline defect outside R002 scope and outside this Research Demo's repair authority ("research fixture/docs only"). All other packages — including the R002-touched `@ecf/node-agent` (after fixture repair) and `@ecf/contracts` — typecheck clean.

### Fixture repairs (research fixture only, per R002-LOCAL-AGENT-PROMPT step 7)

The fixture as committed had two mechanical defects and could not execute:

1. **TS2322 compile defect** — `lease_id: config.lease_id` assigned `string | null` (`AgentConfig`) into `string | undefined` (`Partial<JobAssignment>`). Minimal repair: `config.lease_id ?? undefined` (runtime value in this fixture is always `"lease-1"`, so zero behavioral change). Commit `2dbbefb504f2b4397ea95384845a5bd1b184c436`.
2. **Fake-timer flush defect** — `flushDetached()` pumped only microtasks; the real `JobRunner` performs real `mkdir` fs I/O (scratch + workdir) whose threadpool completions never ran, so both scenarios stalled between `Preparing` and `Running` with `runCount=0`. Minimal repair: restrict `vi.useFakeTimers` to the scheduling timers (`setTimeout`/`setInterval`), keep `setImmediate` real, and replace the fixed flush count with a bounded macrotask-turn poll (`driveUntil`). Scenario semantics unchanged. Commit `7890632fa5c2d8567d0b9579dfc9acdb41c116b3`.

## 5. Required observations

Observed values (runtime-observed via a one-off instrumented run of the identical scenario composition; scratch file deleted after capture):

- final research exact HEAD/tree: see §9;
- Node v26.8.1 / pnpm 10.15.1;
- stable assignment identity: CP gateway test — first heartbeat delivers `assignment`, second heartbeat (Job still `Acquiring`) redelivers the **same `assignment_id`**, third heartbeat after `Preparing` delivers none. Agent fixture identity: `assignment_id=asg-r002-immutable`, `job_id=job-r002`, `job_attempt=1`, `lease_id=lease-1`, `epoch=1` — identical on both deliveries;
- heartbeat timeline: `heartbeats=1` after start (assignment delivered, `Preparing` gated), `heartbeats=2` at +5000 ms (same assignment redelivered), `heartbeats=3` after the final stopping beat. Assignment-bearing responses: **2**;
- `Preparing` attempts: 1 gated attempt before/at release; the queued duplicate's own `Preparing` sends after release (never gated). Status sequence observed at CP after release: `Preparing,Running,Collecting,Completed,Preparing,Running,Collecting,Completed` — two full lifecycles;
- runner queue depth: 0 → 1 (duplicate queued while first blocked in `Preparing`) → 0 (drained after release). `runner.busy=true` throughout the ambiguity window;
- underlying deterministic runtime `runCount`: **2** (`jobIds=["job-r002","job-r002"]`);
- deterministic mutation/effect count: **2** (one external-effect counter increment per `run()`);
- authorization check: the second execution ran under the **same `job_attempt=1`, same `lease_id`, same `epoch`, same `assignment_id`** — no new attempt, retry authority, or successor execution identity existed anywhere in the observed run;
- stale epoch regression outcome: covered by existing suites (gateway 13/13, node-agent 84/84 include the stale-epoch fencing tests);
- test harness limitation: fixture uses a deterministic fake transport/runtime per E2 rules; real transport boundaries (E3) were not exercised.

## 6. Verdict rules

### PASS

Only if exercised ambiguity/redelivery scenarios establish that one immutable assignment cannot create duplicate underlying execution/effect and no external-side-effect replay path is masked.

### FAIL

**Outcome: FAIL (executed).** The deterministic counterexample test passes while asserting `runtime.runCount === 2` for the same immutable assignment: current assignment redelivery + Agent queue semantics **can** duplicate one assignment's underlying execution and external effect when the first `Preparing` status is delayed while heartbeats continue. The second execution required no new attempt, retry authority, or successor execution identity.

A FAIL does not authorize a production patch on this branch. It routes to L2 and E001.

### BLOCKED

Only if the fixture cannot be executed in a conformant environment; record the exact blocker.

## 7. Architecture routing after executable evidence

Confirmed as the **narrow duplicate-delivery counterexample** (see §9 classification rationale):

```text
#25 FAIL
-> L2 adopts exact counterexample
-> activate E001
-> freeze assignment delivery / dedupe / ambiguous-start contract
-> materialize E002 only after E001
```

Minimum protocol seam exposed by the counterexample (recorded, not patched — Issue #25 scenario 9):

1. **Agent-side assignment dedupe**: `AgentLoop.dispatch()` / `JobRunner.execute()` accept and queue every received assignment; there is no `assignment_id`-keyed dedupe at the delivery boundary.
2. **CP redelivery stop condition**: `SqliteStore.nextAssignment()` keeps redelivering a delivered assignment while the Job remains `Acquiring`; the stop condition is `Preparing` reaching the CP, which is exactly the window the counterexample holds open.

Do not introduce `ExecutionIdentity` or `RuntimeInstanceIdentity` unless evidence shows the narrow assignment-dedupe contract is insufficient. Restart/ambiguity scenarios (Issue #25 scenarios 6-7) were not needed to establish this counterexample and remain required input to the E001 contract freeze.

## 8. What this report does NOT prove

Even after execution, this report does not prove:

- general exactly-once Job execution;
- network hard-gate correctness (#12);
- provider Spot recovery correctness;
- hostile multi-tenant isolation;
- all restart/transport interleavings;
- release readiness.

## 9. Final evidence

```text
ISSUE=#25
SOURCE_BASE=3b7b64ff634364065d1f16c3b42517476dba82be
FINAL_HEAD=7890632fa5c2d8567d0b9579dfc9acdb41c116b3
FINAL_TREE=693645626fedd03e47f11460bb44a746455033ab
NODE=v26.8.1
PNPM=10.15.1
TYPECHECK=FAIL (sole error: pre-existing baseline defect woodpecker.test.ts:287 TS2532, reproduced identically at SOURCE_BASE; R002-touched packages @ecf/node-agent + @ecf/contracts pass)
GATEWAY_TEST=PASS (13/13)
R002_TEST=PASS (2/2 — counterexample confirmed)
ASSIGNMENT_ID=asg-r002-immutable (job_id=job-r002, job_attempt=1, lease_id=lease-1, epoch=1)
HEARTBEAT_REDELIVERY_COUNT=2 (assignment-bearing responses; 3 heartbeats total incl. stopping beat)
RUNNER_DUPLICATE_QUEUE_COUNT=1 (queue depth 0 -> 1 -> 0)
RUNTIME_RUN_COUNT=2
EFFECT_COUNT=2
VERDICT=FAIL
CLASSIFICATION=NARROW_DELIVERY_DEDUPE
WHAT_PROVEN=One immutable assignment identity (same assignment_id/job_id/job_attempt/lease_id/epoch) produced two underlying runtime executions and two external effects when the first Preparing status was delayed while heartbeats continued; the second execution was authorized by nothing (no new attempt/retry/successor identity). CP-side stable-id redelivery while Job=Acquiring and redelivery-stop after Preparing are each individually intended behaviors; their composition with the agent's absent delivery dedupe is the defect.
WHAT_NOT_PROVEN=General exactly-once Job execution; network hard-gate correctness (#12); provider Spot recovery; hostile multi-tenant isolation; agent/runtime restart interleavings (scenarios 6-7 unexercised); real transport/runtime boundaries (E3); release readiness.
NEXT=L2 adopts the counterexample -> activate E001 (assignment delivery/dedupe/ambiguous-start contract freeze) -> E002 remains unstarted until E001 freezes. No production patch authorized by this Research Demo.
```

Classification rationale: the counterexample needs no restart, no runtime incarnation change, and no ambiguity about whether execution had started (runtime had not started when the duplicate was queued). A single delivery-boundary dedupe contract (`assignment_id`-keyed) plus an explicit redelivery stop/ambiguous-start rule closes the observed window; `ExecutionIdentity`/`RuntimeInstanceIdentity` are not yet required by this evidence.

`FINAL_HEAD`/`FINAL_TREE` above are the exact fixture/code state the required commands were executed against (a commit cannot contain its own hash; subsequent commits on this branch are docs-only, and the final branch head is recorded in the Issue #25 closeout comment).
