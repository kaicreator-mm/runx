# ERRATUM — t012-2026-10-05T16-45-54-110Z (T-012 / runx#180, PR #210)

- **Trigger**: Fresh Independent Review `T012_REVIEW_RESULT=PASS_WITH_FINDINGS` (1 MAJOR
  evidence-labeling + 4 MINOR; zero defect-class findings) — full text on runx#180.
- **Disposition**: bounded EVIDENCE-LABEL fix; **no journey re-runs** (reviewer disposition);
  originals are kept **byte-preserved** (their SHA256SUMS entries are unchanged) and the
  corrected values are recorded here. The runner source that produced the mislabeled strings
  is corrected in the same commit so future runs emit the truthful labels directly.
- **What did NOT change**: all 10 journey verdicts, every measured byte count, digest and
  event stream, identity.json, environment-matrix.json, aggregate.json — unchanged. The
  authoritative truthful registry description was already correct in
  `identity.json.shared_private_registry.software` and in
  `CJ-V05-PRIVATE-ISOLATION/evidence.json actual.environment_facts.private_registry`
  ("runner-owned local npm-protocol registry (node:http; real Basic auth + per-tenant ACL +
  real 401/403)"); this erratum brings the remaining static labels into agreement.

## Finding 1 (MAJOR) — private-registry component labels

The actual private registry used by the run is the **runner-hosted real HTTP registry
(node:http)** created by `ensureLocalPrivateRegistry()` in
`verify/harness/runner/v05-realhost-private.mjs` — a real npm-protocol HTTP endpoint with
**synthetic credential auth** (real Basic-auth verification with constant-time compare, real
per-tenant scope ACL, real 401/403 responses on the wire). No verdaccio, docker container, or
htpasswd file was involved. Corrected values:

| Location (as recorded) | Recorded (incorrect) | Corrected |
| --- | --- | --- |
| `CJ-V05-PRIVATE-ISOLATION/evidence.json` `real_under_test[kind=private-registry].id` | `local real verdaccio registry (docker) with htpasswd auth + per-scope ACL` | `runner-hosted real HTTP registry (node:http) implementing the npm registry protocol: real Basic-auth verification + per-tenant scope ACL with real 401/403 responses (synthetic credentials)` |
| `CJ-V05-NPM-COLD/evidence.json` `real_under_test[kind=private-registry].id` | `local real verdaccio registry (401/403 leg)` | `runner-hosted real HTTP registry (node:http) with synthetic credential auth (401/403 leg)` |
| `limitations[1]` of ALL 10 evidence docs | `The private-authority topology (CJ-V05-PRIVATE-ISOLATION and the NPM-COLD private leg) uses a locally deployed REAL registry (verdaccio, docker) with real credentials and real ACL denials; it is not a production multi-tenant authority.` | `The private-authority topology (CJ-V05-PRIVATE-ISOLATION and the NPM-COLD private leg) uses a RUNNER-HOSTED real HTTP registry (node:http) implementing the npm registry protocol with SYNTHETIC credential auth (real Basic-auth verification, real per-tenant scope ACL, real 401/403 responses on the wire); it is a local deployment of a real registry protocol endpoint — not an off-the-shelf registry server and not a production multi-tenant authority.` |

Runner-source corrections (same commit): `verify/harness/runner/v05-realhost-runner.mjs`
(limitations template + the two `real_under_test` entries; lifecycle variable renamed
`verdaccio` -> `privateRegistry`) and `v05-realhost-npm.mjs` (401-leg summary, missing-tuple
wording, network-policy wording).

## Finding 2 (MINOR) — PYPI shared-corruption observation note

`CJ-V05-PYPI-COLD/evidence.json`
`actual.environment_facts.shared_corruption_observation.note` — recorded sentence
`(lookup degrades to a miss; the origin rescue path re-verifies)` does not match the observed
trace. Corrected note text:

> Observed real shared-read behavior under on-disk corruption: the mismatching body is NEVER
> served (machine-checked: no serve action carried the corrupt bytes; the lookup degrades to
> a truthful miss). The subsequent origin re-fetch was attempted against the relay-form URL,
> which lacks the pythonhosted hash-path prefix, and the real origin answered 404 -> the
> operation records a truthful failure/origin_unavailable; no wrong bytes were ever served or
> admitted. Recorded as an environment fact, not an oracle assertion: the pypi relay's
> shared-read path reports the corruption as shared_object_missing rather than an
> integrity_reject envelope (telemetry-visibility nuance vs the OCI seam's shared-read path,
> which does emit reuse.integrity_reject — see the OCI journey's N2).

(The machine-checked `never_served_corrupt_bytes: true` field and the recorded event list in
the same object were and remain accurate.)

## Finding 3 (MINOR) — NPM P3 assertion strength

The committed assertion (`originTarballFetches < 8192`) could not discriminate one-vs-two
tarball transfers. The recorded trace itself already contains the discriminating facts:
`origin_tally.bodyBytes = 3619` (exactly one 3619-byte tarball transfer across BOTH cold
installs) and `shared_serve_events[0].bytes = 3619`. The runner source now asserts
**equality against the measured single-body size** (`total origin tarball body bytes ===
worker A's single measured origin_fetch body bytes`; a second transfer would double the
total), and the recorded assertion summary is corrected in source for future runs.

## Finding 4 (MINOR) — NPM P2 full lock sha512

Recorded only a 24-char prefix. The full hex (public lock integrity of
`left-pad@1.3.0`, sha512, re-verified against live registry.npmjs.org at erratum time; the
recorded prefix `5c8e4c3f354d0298c0ca1433` matches its first 24 chars):

```
5c8e4c3f354d0298c0ca1433a615fc06498ab0a5310f82ddc8adb88997901a29c137dc93413ddb165081cbf695c761eb35ca901ac768b7c821ae3cabbcc0a810
```

`CJ-V05-NPM-COLD/evidence.json` `actual.oracle_results[T012-CJ-NPM-COLD-P2].actual.lock_integrity_sha512_prefix`
and `actual.environment_facts.lock_integrity_binding.sha512_prefix` should be read as this
full value; the runner source now records the full hex.

## Finding 5 (MINOR) — PYPI P2 summary wording

Recorded: `...; pip's own install-time hash verification passed on both workers` (pip-internal
behavior, not evidenced as such). Corrected summary text:

> The retained shared wheel body's sha256 string-equals the REAL Simple-index anchor hash for
> the selected file (runner-side body-hash equality against the authoritative index digest;
> both pip installs succeeded on the bytes the relay served)

## Integrity

- Existing files: byte-preserved (their `SHA256SUMS` entries still verify).
- `SHA256SUMS`: extended with the entry for this ERRATUM.md (the only content change in the
  run directory).
- Post-erratum validation: all 10 evidence documents re-validated against the frozen
  `verify/harness/evidence.schema.json` and the secret-shape scan — PASS (see
  `evidence-validation.json` from the run plus the validation output recorded in the repair
  commit's PR comment).
