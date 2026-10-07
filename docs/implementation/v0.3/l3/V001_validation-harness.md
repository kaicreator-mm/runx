# L3 Implementation Evidence — V001 Failure-focused validation harness

Status: **PRE-FREEZE / COMPACT REFERENCE PACK READY**  
Task Pack: `docs/implementation/v0.3/task-packs/V001_validation-harness.md`  
Prepared: 2026-09-29

## 1. Task intent

Build reusable deterministic validation fixtures and evidence shapes for known runx failure modes while preserving the distinction between:

```text
local deterministic regression evidence
!=
Architecture Research Demo E2/E3 evidence
!=
release-candidate Validation Tuple truth
```

V001 owns harness correctness only. It does not decide architecture and cannot convert fake/local tests into a PASS for #12, #25 or VAL001.

## 2. Primary project-local references

The strongest references are existing runx regressions and production-learning failures, not external frameworks.

### Provider lifecycle

Aliyun/Tencent provider tests already cover useful primitives:

```text
packages/provider-aliyun/test/acquire.test.ts
packages/provider-aliyun/test/observe.test.ts
packages/provider-aliyun/test/release.test.ts
packages/provider-aliyun/test/gc.test.ts
packages/provider-aliyun/test/ssh.test.ts
corresponding Tencent provider tests
```

Reuse patterns:

- timeout / ambiguous provider mutation;
- transient provider state;
- observe-before-destructive-cleanup;
- already-gone/idempotent release;
- foreign-resource protection;
- TTL/GC behavior.

### Control Plane / assignment protocol

```text
packages/control-plane/test/store.test.ts
packages/control-plane/test/gateway.test.ts
packages/control-plane/test/scheduler.test.ts
```

Important current oracle:

- `store.test.ts` explicitly proves assignments are redelivered while a Job remains `Acquiring`;
- `gateway.test.ts` exercises gateway assignment/status/fencing behavior;
- exact #25 outcome must be adopted before V001 freezes the final duplicate-delivery scenario.

### Node Agent

```text
packages/node-agent/test/agent.test.ts
packages/node-agent/test/runner.test.ts
packages/node-agent/test/reaper.test.ts
packages/node-agent/test/logs.test.ts
```

Useful patterns:

- epoch/stale-work fencing;
- heartbeat/reaper failure;
- single-concurrency queue;
- abort/interruption;
- log/event idempotency.

Research-only fixture currently lives on `research/v0.3-assignment-delivery`:

`packages/node-agent/test/assignment-redelivery.research.test.ts`

Do **not** copy its suspected verdict into V001 until #25 has executable evidence and L2 adoption. After adoption, convert the proven failure/behavior into the smallest stable regression fixture owned by production tests.

### Network

`packages/network/**` local tests may validate compiler/config/classifier behavior, but #12 explicitly requires a real E3 packet path. V001 may reuse deterministic local network cases only with an evidence-strength marker that prevents them from being mistaken for E3.

## 3. Evidence envelope

Every reusable scenario SHOULD emit or be representable by a compact evidence record with at least:

```text
scenario_id
scenario_version
source_sha / candidate_sha
component
scope = local|integration|e2|e3|release
real_under_test[]
fakes[]
identities {
  job_id?
  job_attempt?
  assignment_id?
  lease_id?
  epoch?
  provider_resource_id?
  policy_revision?
  node_image_revision?
}
injected_failure
expected
actual
result = PASS|FAIL|BLOCKED|NOT_APPLICABLE
started_at / finished_at
sanitized_artifact_refs[]
limitations[]
```

Exact wire format can be JSON/YAML/test helper objects, but the semantic distinction between evidence strength/scope must be machine-visible or unambiguous in the produced artifact.

Secrets/tokens/signed URLs/private keys must never be evidence fields.

## 4. Required scenario families

### F1 — provider mutation ambiguity

- acquire call times out after provider may have accepted it;
- observe finds existing resource -> no duplicate acquire;
- observe returns transient/intermediate state -> no premature destructive rollback;
- release repeated/already gone -> idempotent terminal outcome.

### F2 — ownership / restart

- durable ownership survives process reopen where concern contracts require it;
- foreign/unproven resource is not destructively cleaned;
- stale local state vs provider truth becomes an explicit reconcile result.

### F3 — assignment / execution ambiguity

Final exact oracle comes from #25. Harness must be capable of representing:

- assignment response lost before Agent receives it;
- immutable assignment redelivered while first status is ambiguous;
- stale attempt/epoch result;
- agent/runtime restart before start vs after possible start;
- external-side-effect work is not silently replayed by transport ambiguity.

### F4 — network/security

- policy compiler/classifier negative cases locally;
- metadata/allowlist/direct-IP cases as **scenario definitions** reusable by #12/N002/VAL001;
- local fixture result must carry `scope=local` and cannot satisfy E3.

### F5 — bootstrap / image / adapter

- admin first-start secret failure cases (S001);
- NodeImage stale/unknown/restart cases (D002);
- Woodpecker API/bootstrap/rollback/version drift (W001);
- worker image/bootstrap fail-fast/provenance cases (I001).

## 5. Determinism requirements

Fixtures SHOULD inject:

```text
clock
random/id generators when identity matters
provider/client responses
sleeper/backoff
transport success/failure
runtime effect counter
filesystem/temp DB path
```

Tests must not depend on uncontrolled internet/cloud access unless the owning profile explicitly declares E2/E3/real-provider validation.

Repeated local execution of the same fixture should produce the same semantic outcome and bounded identities/artifacts.

## 6. Failure semantics for the harness itself

| Harness problem | Required treatment |
|---|---|
| fake omitted from evidence | harness defect |
| local fake result labeled E3 | critical evidence defect |
| fixture changes product behavior to achieve PASS | forbidden; fail/review finding |
| expected oracle copied from current buggy implementation | invalid regression unless frozen authority says that behavior is correct |
| test flakes due uncontrolled time/random/network | harness defect; inject/control dependency |
| secret appears in evidence artifact | security defect |
| candidate SHA not recorded where exact identity matters | evidence incomplete |
| #12/#25 result changes expected behavior | revise scenario/oracle from adopted authority; do not keep stale expectation |

## 7. Do / Don't

### Do

- reuse current provider/control-plane/agent fakes where they model the intended boundary;
- make fault injection explicit and inspectable;
- keep scenario IDs stable enough for Task/Closure references;
- distinguish simulated behavior from real boundary truth;
- add exact identity fields needed to diagnose stale/duplicate operations;
- migrate proven Research Demo counterexamples into stable regression tests after L2 adoption.

### Don't

- do not add production code solely to make fixtures convenient;
- do not recreate #12 with a fake proxy;
- do not declare #25 PASS/FAIL from a copied static test before its Research Demo closes;
- do not make V001 the Release Authority;
- do not weaken assertions because a current implementation fails them;
- do not store credentials in snapshots/fixtures/evidence.

## 8. Acceptance mapping

| V001 acceptance | Evidence |
|---|---|
| deterministic provider/restart/security fixtures | repeated local runs + controlled clocks/fakes |
| assignment/no-replay coverage | #25-adopted scenario converted to regression |
| network scenarios reusable without false E3 | scope/evidence-strength metadata + scenario definitions |
| exact identities captured | schema/helper assertions |
| no secret leakage | negative evidence serialization tests |
| reusable across Task/Version validation | stable scenario IDs + clear validation ownership |

## 9. Model / execution routing

- Preferred Builder: lower-cost/local model with `F1_BOUNDED_IMPLEMENTATION`.
- This compact Reference Pack is sufficient unless #12/#25 introduce new ambiguous semantics; then only the affected scenario oracle is revised from Strong/L2 authority.
- JIT Execution Pack should map the exact existing test helpers and define which scenarios become production regressions vs validation-only fixtures.
- Review: `recommended`; any change to product contracts, Gate meaning, or evidence-strength semantics routes upward.