# V001 Local Validation Handoff

Validate `kaicreator-mm/runx` PR #47 on the exact current implementation HEAD recorded by the Controller.

## Fixed authority

- Task: V001 / Issue #39
- PR: #47
- execution base: `111ba81e9a62cdf1347888fe8ce8ccab901350d7`
- target: `version/v0.3.0`
- Task Pack: `docs/implementation/v0.3/task-packs/V001_validation-harness.md`
- L3: `docs/implementation/v0.3/l3/V001_validation-harness.md`
- Execution Pack: this directory
- adopted R002 oracle: Issue #25 + Fresh Independent review #27

Before running, fetch PR #47 and bind to its **current exact HEAD**. If the HEAD is no longer the Controller-reviewed implementation HEAD, record the new SHA and re-evaluate the diff before claiming results.

## Required validation

```bash
node --check verify/harness/validate-evidence.mjs
node verify/harness/validate-evidence.mjs verify/harness/samples/valid-local.json
node verify/harness/validate-evidence.mjs verify/harness/samples/blocked-e3.json
node verify/harness/validate-evidence.mjs verify/harness/samples/valid-not-applicable.json
! node verify/harness/validate-evidence.mjs verify/harness/samples/invalid-local-as-e3.json
! node verify/harness/validate-evidence.mjs verify/harness/samples/invalid-schema-extra-property.json
! node verify/harness/validate-evidence.mjs verify/harness/samples/invalid-secret-field.json
node verify/harness/validate-evidence.mjs verify/harness/samples/valid-local.json
node verify/harness/validate-evidence.mjs verify/harness/samples/valid-local.json
pnpm --filter @ecf/node-agent test
pnpm test
pnpm typecheck
```

The two deterministic valid-local runs must return the same `semantic_sha256`.

The schema-parity negative must be rejected specifically because `evidence.schema.json` is the canonical structural authority and forbids the injected additional top-level property. The CLI validator must load/enforce that checked-in schema rather than maintain a competing hand-written field list.

The sanitization negative must be rejected even though its `sanitization.status` claims PASS: a secret-shaped field in the evidence payload is independently invalid.

`valid-not-applicable.json` must be accepted only because the profile genuinely lacks the evaluated component and records an explicit applicability reason in `limitations[]`; `NOT_APPLICABLE` must not be used as a substitute for a missing required E2/E3 environment.

The node-agent suite must execute `packages/node-agent/test/assignment-redelivery.regression.test.ts` successfully under the current known-defect posture:

- the R002 desired invariant is expressed as one runtime invocation for one immutable assignment;
- the known current violation is quarantined with `it.fails`, not asserted as correct behavior;
- fixture/infrastructure errors must not be swallowed as the expected product failure;
- when E002 fixes the defect, the quarantined test must become an unexpected pass until E002 converts it to a normal `it`.

## Review assertions

- PR remains validation/test-only; no production behavior change.
- `evidence.schema.json` is the single structural envelope authority; CLI validation cannot accept a document the checked-in schema rejects.
- local/config/fake evidence cannot satisfy an E3-required scenario as PASS/FAIL.
- below-minimum evidence is accepted only as truthful `BLOCKED` with reason.
- `NOT_APPLICABLE` represents genuine profile/component non-applicability, not unavailable required validation.
- E3 PASS/FAIL requires real-under-test + environment/component identity.
- exact source SHA is mandatory; release scope additionally requires exact candidate SHA.
- secret-shaped fields/private-key/bearer/signed-URL material are rejected.
- scenario catalog remains aligned to adopted R001/R002 authority; no general exactly-once or false release claim.
- the R002 package regression expresses the desired invariant and is explicitly temporary quarantine pending E002.

## Repair boundary

If validation finds a defect inside `verify/harness/**`, V001 Execution Pack docs, or the V001-owned R002 regression test, make only the smallest V001-owned repair on the SAME branch and rerun all gates.

If passing the gates appears to require any production source behavior change, Product/L2/Gate change, or weakening of evidence-strength rules, STOP and report `BLOCKED_SCOPE_VIOLATION`; do not repair production code under V001.

## Required GitHub closeout

Post to Issue #39 and PR #47:

```text
VALIDATED_HEAD=<sha>
HARNESS_SYNTAX=PASS|FAIL
VALID_SAMPLE=PASS|FAIL
BLOCKED_E3_SAMPLE=PASS|FAIL
NOT_APPLICABLE_SAMPLE=PASS|FAIL
LOCAL_AS_E3_NEGATIVE=PASS|FAIL
SCHEMA_PARITY_NEGATIVE=PASS|FAIL
SECRET_SANITIZATION_NEGATIVE=PASS|FAIL
DETERMINISM=PASS|FAIL
R002_QUARANTINE=PASS|FAIL
NODE_AGENT_TEST=PASS|FAIL|BLOCKED
PNPM_TEST=PASS|FAIL|BLOCKED
PNPM_TYPECHECK=PASS|FAIL|BLOCKED
PRODUCTION_SOURCE_CHANGED=NO|YES
FINDINGS=P0:<n>,P1:<n>,P2:<n>,P3:<n>
FINAL=PASS|CHANGES_REQUIRED|BLOCKED
```

Do not merge. A PASS only makes PR #47 review-ready; it is not E3 or Release PASS.
