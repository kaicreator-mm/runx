# v0.5 Critical-Journey Fixtures (T-009 / runx#177)

Deterministic fixture payloads for the ten v0.5 critical journeys defined in
`docs/implementation/v0.5/L2-ARCHITECTURE-EVIDENCE-v0.5.md` §17.2–§17.11 and
catalogued in `verify/harness/scenarios/v0.5-catalog.json`.

These fixtures are **validation/evidence material only**. They prove nothing
about real registry, network, storage or worker behavior and must never be
cited as real-host evidence (real-host execution remains NOT_RUN).

## Layout

```text
oci/      fake OCI manifest + config/layer blob bodies (+ corrupt-manifest negative)
npm/      npm packument + deterministic tarball body (+ SRI-mismatch negative)
pypi/     PEP 503 simple index + wheel/sdist bodies (+ hash-mismatch, unhashed negatives)
tenancy/  T-001 reusable-artifact identity pair (tenant-alpha admitted / tenant-beta denied)
events/   outage/denial/mismatch event samples in the T-001 telemetry envelope shape
manifest.json  file -> sha256 map + machine-enforced cross-checks
```

## What each journey uses

| Journey | Fixtures |
| --- | --- |
| CJ-V05-OCI-REPLACEMENT | `oci/*`, `events/oci-worker-a-cold-origin-fetch.json`, `events/oci-worker-b-shared-serve.json`, `events/oci-mutable-tag-resolution-failure.json` |
| CJ-V05-NPM-COLD | `npm/*`, `events/npm-cold-shared-serve.json`, `events/npm-sri-integrity-reject.json`, `events/npm-private-401-auth-reject.json` |
| CJ-V05-PYPI-COLD | `pypi/*`, `events/pypi-cold-shared-serve.json`, `events/pypi-unhashed-policy-reject.json`, `events/pypi-body-hash-integrity-reject.json` |
| CJ-V05-NATIVE-DELEGATION | `events/npm-native-observed.json` (+ warm-store repeats of any shared-serve event) |
| CJ-V05-PRIVATE-ISOLATION | `tenancy/*`, `events/private-tenant-a-admitted.json`, `events/private-tenant-b-deny.json`, `events/private-public-promotion-reject.json` |
| CJ-V05-SHARED-UNAVAILABLE | `events/shared-unavailable-miss.json`, `events/shared-unavailable-origin-fallback.json` |
| CJ-V05-NO-SAFE-SOURCE | `events/no-safe-source-failure.json` (+ `events/shared-unavailable-miss.json` as the miss prelude) |
| CJ-V05-PRESSURE | `events/pressure-storage-snapshot-before.json`, `events/pressure-evict.json`, `events/pressure-storage-snapshot-after.json`, `events/pressure-refetch-after-eviction.json` |
| CJ-V05-NEGATIVE-VALUE-BYPASS | `events/negative-value-bypass.json` |
| CJ-V05-DISABLED | `events/disabled-bypass.json` |

## How determinism is guaranteed

- **Static payloads.** Every file is fixed text. Payloads contain no
  wall-clock timestamps, random ids, UUIDs or "generated at" fields. Telemetry
  events carry the single documented sentinel timestamp
  `1970-01-01T00:00:00Z` (the T-001 envelope requires an ISO timestamp; the
  sentinel is a constant, not a clock read).
- **Manifest-verified hashes.** `manifest.json` records, for every fixture
  file, `sha256` and `bytes` computed over **LF-normalized content**
  (`\r\n` normalized to `\n`). Normalization makes byte-stability
  checkout-independent (Windows `core.autocrlf` converts text on disk but the
  normalized bytes — and therefore hashes — stay identical). Re-generating the
  fixtures from their definitions reproduces the exact same hashes; the
  harness (`verify/harness/validate-v05-scenarios.mjs`, self-test
  T009-SELF-03) re-verifies the manifest on every run and fails closed on any
  mismatch.
- **Internal cross-checks.** `manifest.json` also records machine-enforced
  `cross_checks` re-verified on every run:
  - OCI manifest config/layer digests equal the sha256 of the referenced blob
    bodies (`oci-manifest.json` matches; `oci-manifest-corrupt.json` is
    asserted to NOT match — the corruption is load-bearing);
  - npm packument `dist.integrity` (`sha512-<base64>`) and `dist.shasum`
    (sha1 hex) equal the digests of `npm-tarball-body.txt` (base packument
    matches; `npm-packument-sri-mismatch.json` is asserted to NOT match);
  - PyPI simple-index `#sha256=` fragments equal the sha256 of the referenced
    wheel/sdist bodies (base index matches fully; the hash-mismatch index is
    asserted wrong for the wheel; the unhashed index is asserted to carry a
    wheel entry with no immutable hash fragment);
  - the tenancy pair describes the same package/integrity/size
    (byte-identical candidate) with different `tenant_id`, both
    `tenant_private`;
  - each event fixture's `identity_fingerprint` (when non-null) equals the
    sha256 of its mapped body file — a fixture-only convention documented
    here; real runs use T-001 canonical identity fingerprints.
- **No secrets.** All endpoints, registry names and package names are
  `.fixture`/`runx-fixture` synthetic values. No credential-shaped strings.

## Event fixtures (T-001 envelope shape)

Files under `events/` are samples of the accounting/telemetry envelope from
`packages/contracts/src/resource-reuse.ts`
(`contract_version 0.5.0-resource-reuse-r1`, strict fields, closed
verdict/reason vocabulary per `REUSE_VERDICT_REASONS`). They are reference
samples for later journey runs, not emissions from production code:

- reject/failure verdicts always carry a bounded `reason_code` from the
  closed map; scope-wide events (`reuse.evict`, `reuse.storage_snapshot`)
  carry nullable identity fields and may omit a decision reason, mirroring
  the T-001 contract tests;
- byte-accounting fields never fabricate measurements: unavailable
  measurements are `null` with `measurement_quality: "not_measured"`, never
  coerced to zero (L2 §12.2/§12.3).

## NOT_RUN representation

The frozen evidence envelope (`verify/harness/evidence.schema.json`) allows
only `PASS | FAIL | BLOCKED | NOT_APPLICABLE` verdicts. The canonical machine
representation of a journey that has not been executed is therefore:
`verdict: "BLOCKED"` + `identities.run_state: "NOT_RUN"` +
`profile.blocked_reason` prefixed `NOT_RUN:` (see
`verify/harness/samples/v0.5/*.evidence.json`). Sample evidence validates
against the frozen schema and never claims a savings or correctness result.
