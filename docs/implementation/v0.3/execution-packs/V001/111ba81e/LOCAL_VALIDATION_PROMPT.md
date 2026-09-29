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

Before running, fetch PR #47 and bind to its **current exact HEAD**. If the HEAD is no longer the Controller-reviewed implementation HEAD, record the new SHA and re-evaluate the diff before claiming results.

## Required validation

```bash
node --check verify/harness/validate-evidence.mjs
node verify/harness/validate-evidence.mjs verify/harness/samples/valid-local.json
node verify/harness/validate-evidence.mjs verify/harness/samples/blocked-e3.json
! node verify/harness/validate-evidence.mjs verify/harness/samples/invalid-local-as-e3.json
node verify/harness/validate-evidence.mjs verify/harness/samples/valid-local.json
node verify/harness/validate-evidence.mjs verify/harness/samples/valid-local.json
pnpm test
pnpm typecheck
```

The two deterministic valid-local runs must return the same `semantic_sha256`.

## Review assertions

- PR remains validation-only; no production behavior change.
- local/config/fake evidence cannot satisfy an E3-required scenario as PASS/FAIL.
- below-minimum evidence is accepted only as truthful `BLOCKED` with reason.
- E3 PASS/FAIL requires real-under-test + environment/component identity.
- exact source SHA is mandatory; release scope additionally requires exact candidate SHA.
- secret-shaped fields/private-key/bearer/signed-URL material are rejected.
- scenario catalog remains aligned to adopted R001/R002 authority; no general exactly-once or false release claim.

## Repair boundary

If validation finds a defect inside `verify/harness/**` or V001 Execution Pack docs, make only the smallest V001-owned repair on the SAME branch and rerun all gates.

If passing the gates appears to require any production source behavior change, Product/L2/Gate change, or weakening of evidence-strength rules, STOP and report `BLOCKED_SCOPE_VIOLATION`; do not repair production code under V001.

## Required GitHub closeout

Post to Issue #39 and PR #47:

```text
VALIDATED_HEAD=<sha>
HARNESS_SYNTAX=PASS|FAIL
VALID_SAMPLE=PASS|FAIL
BLOCKED_E3_SAMPLE=PASS|FAIL
LOCAL_AS_E3_NEGATIVE=PASS|FAIL
DETERMINISM=PASS|FAIL
PNPM_TEST=PASS|FAIL|BLOCKED
PNPM_TYPECHECK=PASS|FAIL|BLOCKED
PRODUCTION_SOURCE_CHANGED=NO|YES
FINDINGS=P0:<n>,P1:<n>,P2:<n>,P3:<n>
FINAL=PASS|CHANGES_REQUIRED|BLOCKED
```

Do not merge. A PASS only makes PR #47 review-ready; it is not E3 or Release PASS.
