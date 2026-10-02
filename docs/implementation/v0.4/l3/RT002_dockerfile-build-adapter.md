# RT002 — Dockerfile Build Adapter (L3)

- Version: `BUILD_ADAPTER_MODULE_VERSION = 0.4.0-rt002-r1` (declared in-module in `packages/control-plane/src/build-adapter/index.ts`).
- Authority: Frozen PRD v0.4 (P1/P6, §§3.3/4.1/6/9/10); Frozen L2 §§3–5, §10 U1/U9, §11; Task Pack W1-R1 §RT002 (blob 75326dcf0122d5b562929100955a2c6c5771b6af); Execution Pack v0.4-RT002-72c404c2-E1 (base `72c404c2964a9c2ca486caaf80948fe81a51cfa4`).
- Module: `packages/control-plane/src/build-adapter/` (cohesive module inside the existing `@ecf/control-plane` package; no new package, no new dependency — Node builtins only). Consumes the merged RT001 contract (`@ecf/contracts` `runtime-revision.ts` via `packages/contracts/src/index.ts`) read-only; never edits contracts, Store, gateway/runner, `src/index.ts` or root manifests.
- Tests: `packages/control-plane/test/build-adapter.test.ts` (unit oracles, pure) and `packages/control-plane/test/build-adapter-real.test.ts` (real-tuple oracles, explicitly gated on `RUNX_RT002_REAL_TUPLE=1` + `RUNX_RT002_REGISTRY`; a skip is NOT_RUN, never a PASS). Fixture build contexts live under `packages/control-plane/test/fixtures/rt002/`; unsafe archives are generated in-test. No secrets in fixtures.
- Placement decision: MANIFEST `package_placement` (Controller decision on #117) — module inside `packages/control-plane`, consumed relatively by RT003 later; `packages/control-plane/src/index.ts` is intentionally untouched (public composition surface belongs to RT003/WIR001).

## 1. Versioned interface inventory

| Interface | Location | Semantics |
|---|---|---|
| `BUILD_ADAPTER_MODULE_VERSION` | `index.ts` | module identity string `0.4.0-rt002-r1` |
| `BuildAdapterConfigSchema` / `BuildAdapterConfig` | `config.ts` | operator configuration (zod strict): `capability` (RT001 `BuildBackendCapability`), `builder_name`, `registry` `{endpoint (http/https URL), namespace}`, `quotas` `{max_context_bytes, max_context_members}`, `secret_sources` (map capability_slot → local secret file path, by reference), `redact_values` (known credential values/URLs to redact), optional `provenance` / `network` / `cache_from` / `cache_to` fixed policy flags, `staging_root`, `log_dir`, `timeouts` `{build_ms, verify_ms}`. No request field can reach builder/network/entitlement/mount/output-type settings — they exist only here. |
| `createBuildAdapter(deps)` | `index.ts` | factory: `{config, storage: StorageBackend, runner?: ProcessRunner, fetchFn?: typeof fetch, now?: () => Date}` → RT001 `BuildBackendResultPort` whose `execute(request, capability)` returns `Promise<BuildAdapterResult>`. Storage and process/registry I/O are injected; the adapter never constructs backends. |
| `BuildAdapterResult` | `run.ts` | discriminated union `kind`: `SUCCEEDED_PUBLISHED` {repository, manifest_digest (RT001 `ManifestDigestSchema`), manifest_media_type (RT001 `ManifestMediaTypeSchema`), platform, backend_identity, provenance_ref, log_ref, input_fingerprint, result (RT001 `BuildOperationResultSchema`-shaped, parsed)} \| `FAILED` {error_class, message (sanitized), log_ref} \| `PUBLICATION_AMBIGUOUS` {observed (sanitized), reported_digest (typed `ManifestDigest` when the backend reported one — digests stay out of free text because `sanitizeErrorText` redacts 64-hex blobs), log_ref}. Never carries READY semantics (RT003-owned). |
| `BuildAdapterErrorClass` | `run.ts` | safe error classes: `INVALID_REQUEST`, `ADMISSION_REJECTED`, `CAPABILITY_UNSUPPORTED`, `CONTEXT_UNAVAILABLE`, `CONTEXT_HASH_MISMATCH`, `UNSAFE_CONTEXT`, `DOCKERFILE_PATH_UNSAFE`, `BACKEND_UNREACHABLE`, `BUILD_FAILED`, `PUSH_FAILED`, `ADAPTER_ERROR`. (Backend metadata that is missing/invalid after a reported success is not a FAILED class — it maps to `PUBLICATION_AMBIGUOUS` per RT002-K5; `MetadataRejection` is the parser-level typed rejection proven by RT002-N2.) |
| `buildBuildxArgv(request, config, paths)` | `argv.ts` | pure argv array builder (RT002-K1); see §2. |
| `verifyContextHash(bytes, expected)` | `staging.ts` | `node:crypto` sha256 over the fetched object bytes compared (lowercase hex) to `request.source.context_hash` before any extraction. |
| `extractContextTar(bytes, stagingDir, quotas)` | `staging.ts` | bounded in-module ustar/pax reader; containment validation (RT002-K3); no archive hooks executed; `.dockerignore` passed through as an ordinary member. |
| `resolveDockerfilePath(stagingDir, dockerfilePath)` | `staging.ts` | Dockerfile must resolve to a regular file inside staging with no symlink component on its path (bounded narrowing of "without following links out": no link is followed at all). |
| `createStaging` / `removeStaging` | `staging.ts` | fresh private per-operation directory (`mkdtemp`, mode 0700, prefix `runx-rt002-` under `staging_root`); removal on every outcome (RT002-F3). |
| `parseBackendMetadata(json)` | `metadata.ts` | buildx `--metadata-file` parser; returns `{digest: ManifestDigest, media_type: ManifestMediaType \| null, config_digest: string \| null, image_name: string \| null}` or throws `MetadataRejection`; never accepts the config image ID / tag / short digest as the manifest digest (RT002-N2). |
| `redactLogText(text, config)` | `sanitize.ts` | configured credential values/URLs replaced first, then RT001 `sanitizeErrorText` (secret-shaped assignments + token patterns), bounded length. |
| `verifyPublishedManifest(input, fetchFn)` | `verify.ts` | independent registry HTTP read: `GET <endpoint>/v2/<repo>/manifests/<digest>` with manifest/index Accept set; checks 2xx + manifest/index media type, `Docker-Content-Digest` agreement when present, and selected-platform presence (index: matching platform entry; single manifest: the built platform itself). No docker CLI, no builder image store involved. |
| `captureBackendIdentity(runner, config)` | `identity.ts` | in-run capture: buildx client version, builder name/driver/status/reported BuildKit version, backend builder-container image identity where obtainable (L2 §10 U1 limit). Failures degrade to `null` fields, never to a fabricated identity. |
| `ProcessRunner` | `run.ts` | injected process boundary: `run(file, argv, {timeout_ms}) → {code, stdout, stderr, timed_out, spawn_error}`; default implementation uses `node:child_process` `execFile` (array argv, no shell). |

## 2. Kernel predicates mapped to code

| Kernel | Predicate (frozen) | Enforced by |
|---|---|---|
| RT002-K1 | argv is a pure function of (request, capability config), allow-listed flags only; no request field maps to entitlement/network/mount/builder/output-type | `argv.ts` `buildBuildxArgv`: deterministic array from typed `BuildRequest` + `BuildAdapterConfig` only; allow-list = `-f`, `--target`, `--build-arg` (public args, sorted keys), `--platform`, `--secret id=<ref>,src=<configured path>`, `--output type=image,name=<op repo>,push=true`, `--metadata-file`, operator-configured `--provenance`/`--network`/cache flags, `--builder` from config. Invoked via `execFile` array in `run.ts` — no shell string anywhere. Proven by RT002-P1/N1. |
| RT002-K2 | SUCCEEDED_PUBLISHED ⇒ manifest digest (sha256, 64 hex) ≠ config ID, retrieved by digest for the requested platform after push | `metadata.ts` parses only descriptor/manifest digests under RT001 `ManifestDigestSchema` + `ManifestMediaTypeSchema` (config-ID-only/tag/short rejected); `verify.ts` re-reads the manifest by digest from the registry and checks the selected platform; success result carries both, parsed. Proven by RT002-P2/N2/P3/P4. |
| RT002-K3 | staging containment: every extracted path p satisfies realpath(p) ⊂ staging root; no write traverses a symlink; Dockerfile resolves to a regular file inside staging | `staging.ts`: member-name rejection (absolute/drive/`..`), duplicate-member rejection, symlink-ancestor rejection (a file member whose parent chain contains a symlink entry is rejected), special-member rejection (device/FIFO/socket/hardlink/other typeflags), byte/member quota enforcement, post-extraction Dockerfile resolution with no symlink component, realpath containment check. Proven by RT002-N3. |
| RT002-K4 | secret non-disclosure: configured secret value v ∉ argv ∪ result ∪ provenance ∪ persisted log | argv carries only `id=`/`src=` references (`argv.ts`); registry credentials come from operator config by reference and are never placed in argv/env; all captured backend output passes `redactLogText` (configured values + `sanitizeErrorText`) before persistence/evidence (`run.ts`); fixtures contain no secrets. Proven by RT002-N4/N5. |
| RT002-K5 | ambiguity is sticky: publication not positively verified ⇒ PUBLICATION_AMBIGUOUS or FAILED; never READY semantics | `run.ts` outcome mapping: spawn/unreachable ⇒ `FAILED`/`BACKEND_UNREACHABLE`; non-zero exit before publication ⇒ `FAILED`; exit 0 with invalid/absent manifest digest metadata ⇒ `PUBLICATION_AMBIGUOUS`; retrieval-by-digest or platform verification failing after reported push ⇒ `PUBLICATION_AMBIGUOUS`; any timeout ⇒ `PUBLICATION_AMBIGUOUS` (publication state unknowable); no silent retry as a fresh build (single invocation per execute); result union has no READY. Proven by RT002-F1/F2. |

## 3. Oracle coverage

| Oracle | Test (named by id) | Kind |
|---|---|---|
| RT002-P1 | `build-adapter.test.ts` › argv builder for target/args/platform/secret-ref | unit |
| RT002-N1 | `build-adapter.test.ts` › forbidden fields unrepresentable or rejected | unit |
| RT002-P2 | `build-adapter.test.ts` › metadata parser extracts manifest digest | unit |
| RT002-N2 | `build-adapter.test.ts` › config-ID-only / tag-only / short digest metadata rejected | unit |
| RT002-N3 | `build-adapter.test.ts` › staging validator rejects unsafe archives (traversal, absolute, duplicate, symlink-ancestor, special members, quota, Dockerfile outside/symlinked-out; no bytes survive rejection) | unit |
| RT002-N4 | `build-adapter.test.ts` › secret ref with unsupported capability rejected pre-invoke (storage/process fakes never called) | unit |
| RT002-N5 | `build-adapter.test.ts` › sanitized log contains no configured secret/credential value; argv/result carry none | unit |
| RT002-P3 | `build-adapter-real.test.ts` › build with non-default target + public ARG + .dockerignore sentinel; in-run backend/frontend identity recorded | real tuple |
| RT002-P4 | `build-adapter-real.test.ts` › independent retrieval by repository@digest from a runtime with no builder image store | real tuple |
| RT002-N6 | `build-adapter-real.test.ts` › missing COPY source → FAILED with sanitized error | real tuple |
| RT002-N7 | `build-adapter-real.test.ts` › changed context yields distinct build input and result record | real tuple |
| RT002-F1 | `build-adapter-real.test.ts` › registry push failure → FAILED; push reported but retrieval unverifiable → PUBLICATION_AMBIGUOUS; never success, no silent retry | real tuple |
| RT002-F2 | `build-adapter-real.test.ts` › backend unreachable → FAILED with capability error | real tuple |
| RT002-F3 | `build-adapter-real.test.ts` › staging removed on SUCCEEDED_PUBLISHED, FAILED and PUBLICATION_AMBIGUOUS (pre/post listings in evidence) | real tuple |

Supporting (non-oracle) unit tests: context hash mismatch rejected before extraction; context object unavailable; missing Dockerfile member; Dockerfile as directory; PAX long-path member extraction; request schema rejection of malformed input.

## 4. Owner attribution

| Owner | Surface |
|---|---|
| RT001 (merged contract, consumed read-only) | `BuildRequest`/`BuildSource`/`BuildSecretRef`/`DockerfilePathSchema` shapes, `admitBuildRequest` semantics, `BuildBackendCapability`, `buildInputFingerprint`, `ManifestDigest`/`ManifestMediaType`/`ConfigImageId` branded kinds, `BuildOperationResultSchema`, `BuildBackendResultPort`, `sanitizeErrorText`/`sha256Hex`/`stableStringify`, `StorageBackend` (io.ts), `OciDigestSchema` (runtime.ts) |
| RT002 (this module) | operator config schema, argv builder, context fetch/hash verification, bounded tar extraction + containment, buildx invocation and outcome mapping, metadata parsing, independent manifest-by-digest retrieval verification, in-run backend identity capture, log redaction, staging lifecycle |
| RT003 (later task, not seeded here) | BuildOperation/RuntimeRevisionRecord persistence, READY transaction/currentness, orphan GC authority, authenticated tenant-scoped revision lookup |
| INT001 / VAL001 | assembled composition/reuse and independent version validation respectively; this module claims neither |
| Backend (BuildKit/buildx, delegated per L2 §11) | Dockerfile/`.dockerignore` semantics, layer/cache/process execution, push mechanics |
| Registry (delegated per L2 §11) | immutable manifest/blob storage/distribution; runx keeps exact digest/platform authority |

## 5. Limits / explicit non-claims

- No hostile-Dockerfile containment claim (frozen trusted-project posture, U9); the adapter stages authorized contexts only.
- No production registry/TLS/region tuple claim; the real tuple is a throwaway loopback `registry:2` without TLS/auth.
- No READY/persistence/scheduling/GC behavior; single-platform (linux/amd64) P0 tuple; multi-platform index handling is limited to explicit selected-platform verification.
- buildctl direct client (L2 §11 escape hatch) NOT adopted — the adapter drives `docker buildx`; adopting buildctl later must not change revision authority.
- Unit/fake PASS is never claimed as real build/registry behavior; real-tuple oracles are claimed only on the exact recorded tuple.
- Persisted sanitized logs redact every 64-hex blob (the `sanitizeErrorText` base64-ish pattern also catches sha256 hex); digests are preserved losslessly in the typed result fields (`manifest_digest`, `reported_digest`), never in free text.
