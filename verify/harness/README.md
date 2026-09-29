# v0.3 Validation Harness

This directory is **validation-only**. It does not define production behavior, replace Task/Contract authority, or upgrade local fixtures into E2/E3/release evidence.

Authorities:

- `docs/implementation/v0.3/task-packs/V001_validation-harness.md`
- `docs/implementation/v0.3/l3/V001_validation-harness.md`
- `docs/implementation/v0.3/execution-packs/V001/111ba81e/`
- R002 execution evidence: runx #25 + Fresh Independent adoption #27
- R001 real E3 evidence: runx #12 + Fresh Independent adoption #29

## Files

- `evidence.schema.json` — machine-readable envelope contract.
- `scenarios/catalog.json` — stable scenario IDs, minimum evidence strength and concise oracle.
- `validate-evidence.mjs` — dependency-free structural/strength/sanitization validator.
- `samples/valid-local.json` — deterministic local PASS example.
- `samples/invalid-local-as-e3.json` — intentionally invalid example proving a local fixture cannot satisfy an E3 scenario.
- `samples/blocked-e3.json` — truthful local placeholder for an E3-required scenario; it is BLOCKED, not PASS.

## Evidence strength

Ordered strength used by the validator:

```text
local < integration < e2 < e3 < release
```

A scenario's `minimum_scope` is not a request to relabel the current run. `PASS` or `FAIL` is accepted only when the evidence scope is at least that minimum. A lower-strength execution may only record `BLOCKED` and must include `profile.blocked_reason`.

For `scope=e3`, PASS/FAIL additionally requires:

```text
profile.real_under_test = true
profile.environment_id != empty
profile.component_identity != empty
```

For `scope=release`, an exact 40-hex `source.candidate_sha` is also required.

These rules intentionally preserve the distinction exposed by R001: policy compilation, fake proxy behavior, local classifier tests, or generated config cannot become E3 merely because their assertions pass.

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

Repository gates remain separate and required by the V001 Execution Pack:

```bash
pnpm test
pnpm typecheck
```

## Scenario ownership

The catalog references concern-owned semantics instead of copying them. For example:

- `SECURITY.ADMIN_BOOTSTRAP_FAIL_CLOSED` points to S001;
- `NODEIMAGE.RESTART_DURABILITY` points to D002;
- `WOODPECKER.V318_COMPATIBILITY` points to W001;
- `IMAGE.PROVENANCE_BINDING` points to I001;
- `EXEC.R002_ASSIGNMENT_REDELIVERY` binds to the adopted R002 oracle;
- `NETWORK.*` scenarios bind to R001/N001 and remain E3-required where the real packet path is material.

If Product/L2/Gate semantics change, update the owning authority first. Do not silently rewrite the harness oracle to match current buggy behavior.
