# RT002 exact-base implementation map (bound @72c404c2)

**Base** `72c404c2964a9c2ca486caaf80948fe81a51cfa4` (draft prepared from `version/v0.4.0@126630d0a96bd2cd77c52cc175af8edf92ce7ce9`; binding records the post-RT001-merge base SHA/tree). Branch `task/v0.4-RT002-dockerfile-build-adapter` is the only Builder authorization for RT002, created JIT by the Controller at binding — it does not exist yet and this draft does not create it.

## Actual seams at this base

- **Merged RT001 contract module** (consumed read-only; S0 closed). At draft time the module exists on PR #134 head `663cb9fd457ad8703d90be4f90f6981b2d515a0d` as `packages/contracts/src/runtime-revision.ts` (599 lines), exported through `packages/contracts/src/index.ts`. Binding re-verifies the merged path/layout (single file vs `runtime-revision/` split) and records the exact export names; the draft-time informational name set is: `RUNTIME_REVISION_CONTRACT_VERSION`, `BuildBackendCapabilitySchema`/`BuildBackendCapability`, `isPlatformSupported`, `BuildSecretRefSchema`/`BuildSecretRef`, `DockerfilePathSchema`, `BuildSourceSchema`/`BuildSource`, `BuildRequestSchema`/`BuildRequest`, `admitBuildRequest`, `BuildFingerprintInput`, `buildInputFingerprint`, `ManifestDigestSchema`/`ManifestDigest`, `ConfigImageIdSchema`/`ConfigImageId`, `ManifestMediaTypeSchema`/`ManifestMediaType`, `BuildOperationPhaseSchema`, `BuildOperationResultSchema`/`BuildOperationResult`, `BuildOperationSchema`/`BuildOperation`, **`BuildBackendResultPort`** (the port this adapter implements: `execute(request: BuildRequest, capability: BuildBackendCapability)`).
- **`packages/contracts/src/io.ts:74`** — `StorageBackend` interface (`scheme`, `put`, `getBytes(key)`, `head`, `delete`, `list`, `getSignedUrl`). The context object is fetched by reference through an injected `StorageBackend` (`getBytes`); the adapter never constructs storage backends and never imports `@ecf/storage` implementation modules.
- **`packages/contracts/src/common.ts:199`** — `sanitizeErrorText(text, maxLen)` redacts credential-shaped substrings; the adapter applies it plus the operator-configured known credential values/URLs to all captured backend output before any persistence/evidence. Also `sha256Hex` for context-hash verification, `IdSchema`/`TimestampSchema` as needed. Import only.
- **`packages/contracts/src/runtime.ts`** — `OciDigestSchema` (`^sha256:[0-9a-f]{64}$`) underlies the RT001 branded digest kinds. Import only, never edit (legacy compatibility boundary).
- **`packages/control-plane/package.json`** — `@ecf/control-plane`, ESM, `exports: { ".": "./src/index.ts" }`, dependencies `@ecf/contracts` workspace, `@ecf/network` workspace, `fastify`, `zod`. Scripts `typecheck` (`tsc --noEmit -p tsconfig.json`), `test` (`vitest run --project @ecf/control-plane`). **Do not edit** — the adapter needs no new dependency (Node builtins only: `node:child_process`, `node:fs`/`node:fs/promises`, `node:path`, `node:crypto`, `node:os`; typed via root `tsconfig.base.json` `types: ["node"]`).
- **`packages/control-plane/src/index.ts`** — package root export surface. **Not edited at RT002**: RT003 (same package) imports the adapter module by relative path; the public composition surface is decided by the RT003/WIR001 JIT packs.
- **`packages/control-plane/src/store/`** — Store schema/migrations, RT003-owned (S1 slot). Read-only here; the adapter persists nothing.
- **`packages/control-plane/test/`** — existing suite (174 tests at draft baseline) picked up by `packages/control-plane/vitest.config.ts` → root `vitest.shared.ts` `definePackageProject`; new `test/build-adapter*.test.ts` files are picked up automatically. Leave all pre-existing tests untouched.
- **No `packages/runtime-build`** exists at this base and none is introduced (MANIFEST `package_placement`; a binding-time change of that judgment is `NEEDS_CONTROLLER_S5_SLOT`).

## Module layout inside the write set (F1 internal choice; oracle IDs bind, file names may vary)

`packages/control-plane/src/build-adapter/`:

- `index.ts` — module surface: adapter factory (operator config + injected `StorageBackend` + injected process runner → RT001 `BuildBackendResultPort`), adapter config schema/types.
- `config.ts` — operator configuration: backend capability descriptor (builder identity/driver, supported platforms, secret-reference support), tenant-private registry namespace and op-scoped repository naming, credential source by reference, quotas (max context bytes/members), builder/cache/network/provenance policy. No request field can reach entitlement/network/mount/builder/output-type settings.
- `argv.ts` — pure argv builder (RT002-K1/P1/N1).
- `staging.ts` — context fetch + hash verification + safe extraction validator and staging lifecycle (RT002-K3/N3/F3). Bounded tar (ustar/pax) reading implemented locally — no new dependency; no archive hooks executed; `.dockerignore` passed through untouched.
- `metadata.ts` — backend metadata-file parser: manifest descriptor digest vs config image ID distinction (RT002-P2/N2).
- `verify.ts` — independent manifest-by-digest retrieval for the selected platform (RT002-K2/P4); uses registry read access from operator config by reference.
- `sanitize.ts` — log capture + redaction pipeline (`sanitizeErrorText` + configured values/URLs) (RT002-K4/N5).
- `run.ts` — process boundary: `execFile` array invocation (no shell), timeout classification, outcome mapping to success / FAILED / PUBLICATION_AMBIGUOUS (RT002-K5/F1/F2); staging cleanup on every path (F3).

Tests: `packages/control-plane/test/build-adapter.test.ts` (unit: P1, P2, N1–N5 — pure; fake port/process runner/storage), `packages/control-plane/test/build-adapter-real.test.ts` (real tuple: P3, P4, N6, N7, F1–F3 — enabled only with the tuple environment present, e.g. `RUNX_RT002_REAL_TUPLE=1` + loopback registry endpoint; skips explicitly otherwise and a skip is NOT_RUN). Fixtures under `packages/control-plane/test/fixtures/rt002/`: small trusted contexts — multi-stage Dockerfile with non-default target + public ARG, `.dockerignore` excluding a sentinel file, missing-COPY variant, unsafe-archive members generated in-test; **no secrets, no credential-shaped strings except deliberate sanitizer probes that are not real credentials**.

## Minimal Builder order

1. Verify claim-time identity (MANIFEST): live `version/v0.4.0` vs `base_sha`, branch, Task Pack blob, RT001 completion identity, pinned standard; classify per ADS §7; run the baseline gates once and record counts. If the pack still carries `72c404c2964a9c2ca486caaf80948fe81a51cfa4` placeholders it is PACK_INVALID — stop.
2. Draft the L3 interface/kernel matrix from Task Pack §RT002 + L2 §§3–5/§10 U1/U9/§11 rows before code (L3_REQUIRED before code per W1-R1 common rules).
3. Write the unit oracles first (bootstrap order: tests → contract → core → failure handling), each test named with its oracle ID, against the pure module parts with fakes.
4. Implement the module (config → argv → staging → metadata → sanitize → run → verify), then the real-tuple suite against the configured WSL BuildKit + loopback `registry:2` tuple, capturing in-run backend identity.
5. Run all gates on the final HEAD (repo gates everywhere + real-tuple oracles on the tuple host); restore the known EOL-only snapshot rewrite if it appears; finalize L3 with owner attribution and evidence under `verify/v0.4-rt002/<run-id>/` (code commit C → evidence commit E per the evidence binding convention).
6. Open one focused PR to `version/v0.4.0`; post the execution report on #117; request the required fresh independent exact-SHA review. No merge/self-review.

## Hard exclusions

RT003 persistence/READY/publication transaction, Store/migrations (S1), contracts edits (S0), gateway/server/runner/scheduler/allocator edits (S2/S3 and ALLOC001/NET001 domains), `packages/control-plane/src/index.ts` edit, new package or root manifest/lockfile/toolchain edits (S5), registry deletion/GC, Dockerfile parsing or ignore re-implementation, git-source integration, build cache UX, dynamic builder provisioning, secret value transport, `.gitattributes`/`.gitignore` edits, Environment/API/UI/CLI composition (WIR001).
