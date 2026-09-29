# v0.3 Validation Harness

This directory is **validation-only**. It does not define production behavior, replace Task/Contract authority, or upgrade local fixtures into E2/E3/release evidence.

Authorities:

- `docs/implementation/v0.3/task-packs/V001_validation-harness.md`
- `docs/implementation/v0.3/l3/V001_validation-harness.md`
- `docs/implementation/v0.3/execution-packs/V001/111ba81e/`
- R002 execution evidence: runx #25 + Fresh Independent adoption #27
- R001 real E3 evidence: runx #12 + Fresh Independent adoption #29

## Files

- `evidence.schema.json` — canonical machine-readable structural envelope authority.
- `scenarios/catalog.json` — stable scenario IDs, minimum evidence strength and concise oracle.
- `validate-evidence.mjs` — dependency-free JSON-Schema/strength/sanitization validator.
- `samples/valid-local.json` — deterministic local PASS example.
- `samples/invalid-local-as-e3.json` — intentionally invalid example proving a local fixture cannot satisfy an E3 scenario.
- `samples/blocked-e3.json` — truthful local placeholder for an E3-required scenario; it is BLOCKED, not PASS.
- `samples/invalid-schema-extra-property.json` — intentionally invalid schema-parity sample; proves CLI validation cannot accept a shape rejected by the checked-in schema.
- `packages/node-agent/test/assignment-redelivery.regression.test.ts` — adopted R002 desired invariant, temporarily quarantined with `it.fails` until E002 repairs production behavior.

## Evidence envelope

Every evidence document carries the equivalent of the frozen V001/L3 fields:

```text
schema_version
scenario_id
scenario_version
component
scope
verdict = PASS | FAIL | BLOCKED | NOT_APPLICABLE
source { repository, sha, tree?, candidate_sha? }
profile { id, real_under_test, environment_id?, component_identity?, blocked_reason? }
real_under_test[]
fakes[]
authority[]
identities
injected_failure
expected
actual
observations[]
actions[]
timestamps { started_at, finished_at }
artifact_refs[]
limitations[]
sanitization
```

`evidence.schema.json` owns structural acceptance. `validate-evidence.mjs` interprets that schema and adds cross-field/evidence-strength rules; it must not maintain a competing structural field list.

## Evidence strength

Ordered strength used by the validator:

```text
local < integration < e2 < e3 < release
```

A scenario's `minimum_scope` is not a request to relabel the current run. `PASS` or `FAIL` is accepted only when the evidence scope is at least that minimum.

A lower-strength run that could not execute the required real profile uses `BLOCKED` and must include `profile.blocked_reason`.

`NOT_APPLICABLE` is different: it means the scenario genuinely does not apply to the evaluated component/profile, not that the required environment was unavailable. It requires an explicit applicability reason in `limitations[]` and must not be used to hide an unexecuted real gate.

For `scope=e3`, PASS/FAIL additionally requires:

```text
profile.real_under_test = true
real_under_test.length > 0
profile.environment_id != empty
profile.component_identity != empty
```

`profile.real_under_test` must agree with whether `real_under_test[]` is non-empty.

For `scope=release`, an exact 40-hex `source.candidate_sha` is required. Release PASS/FAIL additionally requires real-under-test identity.

These rules intentionally preserve the distinction exposed by R001: policy compilation, fake proxy behavior, local classifier tests, or generated config cannot become E3 merely because their assertions pass.

## Scenario versioning

Each evidence envelope carries `scenario_version`. A catalog entry without an explicit version is version `1`; evidence with a mismatching version is rejected. Change a scenario version when its oracle/meaning changes rather than silently reinterpreting historical evidence.

## Sanitization

Evidence is rejected when it contains obvious private-key material, bearer credentials, cloud signed-URL credential query parameters, common access-key patterns, or secret-shaped field names. Store only bounded identities/digests where identity evidence is needed.

Never record:

- plaintext passwords;
- bearer/API/session tokens;
- cloud access credentials;
- signed URLs;
- private keys;
- full secret-bearing environment dumps.

## Commands

Validate a known-good deterministic local sample:

```bash
node verify/harness/validate-evidence.mjs verify/harness/samples/valid-local.json
```

The same file run twice must emit the same `semantic_sha256`.

Validate a truthful BLOCKED placeholder for an E3-required scenario:

```bash
node verify/harness/validate-evidence.mjs verify/harness/samples/blocked-e3.json
```

Prove that a local fixture cannot claim E3 authority; this command is expected to exit non-zero:

```bash
node verify/harness/validate-evidence.mjs verify/harness/samples/invalid-local-as-e3.json
```

Prove CLI/schema structural parity; this command is expected to exit non-zero because of the injected extra top-level field:

```bash
node verify/harness/validate-evidence.mjs verify/harness/samples/invalid-schema-extra-property.json
```

Repository gates remain separate and required by the V001 Execution Pack:

```bash
pnpm --filter @ecf/node-agent test
pnpm test
pnpm typecheck
```

## R002 quarantine semantics

The package-owned R002 test expresses the **desired** invariant: one immutable assignment must cause one runtime invocation/effect under heartbeat redelivery ambiguity. V001 does not fix the defect. The test uses `it.fails` only as a temporary known-defect quarantine.

This is intentionally self-expiring: once E002 fixes production code, the test body will pass and Vitest will report an unexpected pass until E002 converts it to a normal `it`. Do not change the assertion to expect the buggy duplicate behavior.

## Scenario ownership

The catalog references concern-owned semantics instead of copying them. For example:

- `SECURITY.ADMIN_BOOTSTRAP_FAIL_CLOSED` points to S001;
- `NODEIMAGE.RESTART_DURABILITY` points to D002;
- `WOODPECKER.V318_COMPATIBILITY` points to W001;
- `IMAGE.PROVENANCE_BINDING` points to I001;
- `EXEC.R002_ASSIGNMENT_REDELIVERY` binds to the adopted R002 oracle;
- `NETWORK.*` scenarios bind to R001/N001 and remain E3-required where the real packet path is material.

If Product/L2/Gate semantics change, update the owning authority first. Do not silently rewrite the harness oracle to match current buggy behavior.
