# v0.3 Stage-2 Closeout Controller Packet

Status: **PRE-FREEZE / CONTROLLER AUTHORITY**

This packet defines the deterministic Web/controller route after the two remaining executable Architecture Research Demos return evidence. It does **not** authorize production implementation before the Stage-2 gate closes.

## 1. Current authority

- Integration branch: `version/v0.3.0`
- Product/Scope: `docs/PRD-v0.3-SCOPE-AUTHORITY.md`
- Primary L2: `docs/L2-ARCHITECTURE-EVIDENCE-v0.3.md`
- Research addendum: `docs/L2-ARCHITECTURE-EVIDENCE-v0.3-RESEARCH-ADDENDUM-2026-09-29.md`
- Task DAG: `docs/TASK-DAG-v0.3.md`
- Task Pack registry: `docs/implementation/v0.3/TASK_PACKS.json`
- Pinned standard: `kaicreator-mm/ai-development-standard v4.0.0@88aa35a6ac6ceec859c7c1d9114828873842c0c5`

Controller rule: always re-read live GitHub facts before closeout. The SHAs below identify the prepared research packets, not a license to ignore a newer exact HEAD.

## 2. Remaining Stage-2 gates

### R001 / Issue #12 — network hard gate

Prepared research branch:

- branch: `research/v0.3-network-hard-gate`
- prepared HEAD: `87cef128970efe8e1473513307ba0ee1faea8cfa`
- handoff: `docs/research/v0.3/R001-LOCAL-AGENT-PROMPT.md`
- report: `docs/research/v0.3/R001-network-hard-gate-report.md`
- required evidence strength: **E3**

The executor must exercise a real private worker and the actual production-intended enforcement boundary. Generated Squid/nftables configuration, fake proxies, `/proc/net/dev` counters, or source inspection alone cannot close #12.

### R002 / Issue #25 — assignment redelivery / duplicate execution

Prepared research branch:

- branch: `research/v0.3-assignment-delivery`
- prepared HEAD: `4953396d4257298aac2b2cda2a45b83857855277`
- handoff: `docs/research/v0.3/R002-LOCAL-AGENT-PROMPT.md`
- fixture: `packages/node-agent/test/assignment-redelivery.research.test.ts`
- report: `docs/research/v0.3/R002-assignment-redelivery-report.md`
- required evidence strength: **E2**

The prepared fixture intentionally tests the suspected counterexample. A successful reproduction of `runCount === 2` is a **FAIL** result for the architecture hypothesis, not a passing product test.

## 3. Evidence intake contract

For each Research Demo, do not adopt a verdict until the returned evidence contains:

1. exact research HEAD and source/baseline identity;
2. exact command/profile/environment used;
3. expected vs actual observations;
4. positive and required negative/failure evidence sufficient for the claimed verdict;
5. relevant identity tuples and counters/timestamps;
6. sanitized logs/evidence with no credentials, tokens, signed URLs or private keys;
7. explicit `What proven` / `What NOT proven`;
8. `PASS | FAIL | BLOCKED` plus architecture implication;
9. no production-source repair hidden inside the Research Demo;
10. required independent evidence/architecture review before L2 adoption.

A Research Demo **FAIL can resolve an Architecture UNKNOWN** when it provides a decisive, reproducible counterexample. `BLOCKED` is reserved for a missing capability/environment that prevents the hypothesis from being decided.

## 4. R002 / #25 routing

### 4.1 PASS

If executable evidence proves that one immutable assignment identity cannot create a second underlying execution/effect under the exercised ambiguity/redelivery scenarios:

1. independently review the exact evidence HEAD;
2. update L2/addendum: resolve U-08 with the proven current identity/delivery semantics and limitations;
3. classify `E001 = NO_CHANGE_REQUIRED` and `E002 = NOT_ACTIVATED` unless the evidence reveals a smaller non-blocking contract clarification;
4. add the proven regression scenario to V001 authority;
5. close #25 only after the L2 disposition is durable;
6. do not claim exactly-once Job semantics.

### 4.2 FAIL — narrow duplicate-delivery defect

If the same immutable assignment is reproducibly queued/executed more than once because of redelivery/dedupe behavior, while broader runtime-incarnation semantics are not required to explain/fix it:

1. independently review the exact evidence HEAD;
2. update L2/addendum with the concrete counterexample and failure window;
3. activate E001 to freeze the minimal delivery/dedupe/fencing contract;
4. only after E001 is reviewed/frozen, activate E002 as one focused production repair concern;
5. V001 must inherit the exact failure fixture/oracle;
6. the research branch itself is not a production implementation branch.

### 4.3 FAIL — broader execution/runtime ambiguity

If evidence shows that assignment identity alone is insufficient to distinguish successor executions, agent/runtime reincarnation, ambiguous-start recovery, or stale terminal effects:

1. independently review the exact evidence HEAD;
2. update L2/addendum and cross-reference #13/#19/#21/#22 evidence;
3. activate E001 as an architecture/contract Task to decide the minimum `ExecutionIdentity` / `RuntimeInstanceIdentity` / fencing semantics;
4. E002 remains blocked until E001 is frozen;
5. no automatic replay of external side-effect work may be introduced as a workaround.

### 4.4 BLOCKED

Keep Stage-2 open. Record the exact missing executor/environment/capability and the minimum next evidence action. Do not materialize E001/E002 merely because the demo could not run.

## 5. R001 / #12 routing

### 5.1 PASS

If a real worker path proves the selected production mechanism enforces the required egress classes, metadata deny, declared threshold action, current policy/enforcer identity, and required failure/restart behavior:

1. independently review the exact E3 evidence HEAD;
2. update L2/addendum and resolve U-01 with the exact proven mechanism and limitations;
3. activate N001 to freeze the public enforcement/readiness/evidence contract from the proven mechanism;
4. only after N001 is reviewed/frozen may N002 implement/converge production wiring;
5. V001 may emulate the proven failure oracles but must not relabel local fixtures as E3.

### 5.2 FAIL — decisive real counterexample

If the real production path lacks the hard gate or allows a required bypass/failure behavior (for example metadata/direct-IP bypass, missing policy binding/currentness, or fail-open enforcer loss):

1. treat the decisive real counterexample as a valid Architecture Research result, not as `BLOCKED`;
2. independently review the exact E3 evidence HEAD;
3. update L2/addendum: U-01 is resolved as **current production path does not satisfy the required hard-gate semantics**, with exact failure evidence;
4. activate N001 to freeze the target mechanism/contract needed to close the demonstrated gap;
5. N002 remains blocked until N001 is frozen;
6. do not merge research-only mechanisms into production merely because they made the demo runnable.

### 5.3 BLOCKED

Use `BLOCKED` only when no real under-test path/environment can be exercised sufficiently to decide the hypothesis. Keep Stage-2 open and record the minimum missing real capability. Static/generated configuration is not a substitute.

## 6. Final Stage-2 freeze admission

The v0.3 Task DAG may transition from `PRE-FREEZE` to frozen/materializable only when **both** R001 and R002 have decision-grade evidence adopted into L2. Each may resolve by PASS or decisive FAIL; a BLOCKED result keeps Stage-2 open.

Before freezing:

1. re-read #12/#25 live Issue state/comments and exact research branch HEADs;
2. verify required independent reviews are bound to the same exact evidence identity;
3. update L2/addendum dispositions for U-01 and U-08;
4. determine whether E001/E002 are activated or removed as no-change tasks;
5. update N001/N002 contract assumptions from #12 evidence;
6. update V001 scenario authority from adopted evidence;
7. revise `docs/TASK-DAG-v0.3.md` to `FROZEN` with an exact freeze checkpoint;
8. revise/freeze Task Packs and `TASK_PACKS.json` statuses/dependencies;
9. materialize one GitHub Task Issue per required implementation concern;
10. encode native Issue Dependencies when the connected GitHub capability supports them;
11. create JIT task branches and exact-base Execution Packs only when each Task becomes READY.

## 7. Materialization / model routing after freeze

Parallel implementation lanes may open only for disjoint concerns. Current prepared L3 packs are:

- S001 — `docs/implementation/v0.3/l3/S001_admin-bootstrap.md`
- D001 — `docs/implementation/v0.3/l3/D001_eip-reconciliation.md`
- D002 — `docs/implementation/v0.3/l3/D002_node-image-durability.md`
- D003 — `docs/implementation/v0.3/l3/D003_sqlite-single-active.md`
- W001 — `docs/implementation/v0.3/l3/W001_woodpecker-adapter.md`
- I001 — `docs/implementation/v0.3/l3/I001_worker-image.md`
- V001 — `docs/implementation/v0.3/l3/V001_validation-harness.md`

E001/E002, N001/N002 and INT001 require post-research/frozen-contract L3/Execution Packs because their semantics depend on the Stage-2 results.

## 8. Stop conditions

The Controller must stop rather than infer or silently advance when:

- #12 or #25 is still `NOT_RUN` / lacks executable evidence;
- evidence HEAD does not match the claimed review;
- required independent review is missing;
- research evidence contains unresolved secret leakage;
- an implementation would redefine Product scope;
- a conditional contract Task is being skipped after a FAIL result;
- a Task would start from a stale integration HEAD without a JIT Execution Pack.

Task PASS is not Release PASS. Version Closure remains downstream of INT001 + exact-SHA VAL001 + required reviews.