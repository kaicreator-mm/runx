# RT002 exact-base execution contract — Dockerfile Build Adapter (bound @72c404c2)

**Exact base:** `72c404c2964a9c2ca486caaf80948fe81a51cfa4` — the live `version/v0.4.0` SHA at the RT001 merge, recorded by the Controller at binding (draft prepared from `version/v0.4.0@126630d0a96bd2cd77c52cc175af8edf92ce7ce9`; this draft is NOT executable until bound, see `MANIFEST.yaml` draft block). **Task Pack:** W1-R1 §RT002 at `b418ca97edda627557426fefdc7db75162f69424` (blob `75326dcf0122d5b562929100955a2c6c5771b6af`) plus its shared frozen inputs and common rules — normative. This Execution Pack only maps that authority onto the bound base and narrows execution freedom. It does not restate, extend or reinterpret the frozen contract; where this file and the Task Pack/L2/PRD seem to differ, the higher authority wins and the difference is routed as `EXECUTION_PACK_INVALID`.

Issue `#117`. Risk high (security-relevant). `AGENT_FREEDOM=F1_BOUNDED_IMPLEMENTATION`: public semantics, invariants, security and oracles are fixed; module internals/syntax may vary inside the write set. Dependency completion required: `RT001@72c404c2964a9c2ca486caaf80948fe81a51cfa4` (merged RuntimeRevision contract: BuildSource/BuildRequest/BuildBackend result, capability descriptor, fingerprint).

## 1. What must exist at the end (from Task Pack §RT002, mapped)

1. A cohesive adapter module `packages/control-plane/src/build-adapter/` implementing the merged RT001 `BuildBackendResultPort` over an operator-configured trusted BuildKit backend via `buildx` (a direct buildctl client is the L2 §11 escape hatch; adopting it must not change revision authority and is recorded in the L3). The adapter turns an authorized immutable build-context snapshot plus normalized public inputs into a backend result: published immutable manifest digest or typed failure/ambiguity. It does NOT decide READY, persist records (RT003), schedule builders or parse Dockerfiles.
2. Context ingestion inside the module: obtain the context object by reference through the injected `StorageBackend` interface (`@ecf/contracts` io.ts), verify its hash before use, extract into a fresh private per-operation staging directory with the Task Pack containment validation, and remove staging on every outcome.
3. A pure argv builder (allow-listed flags only), a backend metadata parser (manifest descriptor digest, never the config image ID), manifest-by-digest retrieval verification for the selected platform, in-run backend/frontend identity capture, and log capture with credential redaction.
4. Tests `packages/control-plane/test/build-adapter*.test.ts` with positive / negative / failure oracle coverage per `TEST_MATRIX.yaml`: unit oracles pure and required everywhere; real-tuple oracles on the configured BuildKit + loopback registry host.
5. Focused L3 `docs/implementation/v0.4/l3/RT002_dockerfile-build-adapter.md`: versioned interface inventory, kernel predicates RT002-K1..K5 mapped to code, positive/negative/failure oracles, owner attribution (RT001 contract vs RT002 adapter vs RT003 persistence vs INT001/VAL001). No RT003 persistence seed.
6. Sanitized exact-HEAD evidence under `verify/v0.4-rt002/` including the real-tuple record.

## 2. Base-specific binding rules (narrowing)

- **Consume, never edit, merged contracts (S0 closed).** The RT001 module merged at binding time is imported read-only. At draft time its shape is known from PR #134 head `663cb9fd457ad8703d90be4f90f6981b2d515a0d` (`BuildRequest`, `BuildBackendCapability`, `BuildBackendResultPort`, `BuildSecretRef`, `DockerfilePathSchema`, `ManifestDigestSchema`, `ManifestMediaTypeSchema`, `ConfigImageIdSchema`, `BuildOperationResultSchema`, `admitBuildRequest`, `buildInputFingerprint`, `RUNTIME_REVISION_CONTRACT_VERSION`); the exact merged export names, module path and contract version are re-verified and recorded at binding. Any needed contract change is `TASK_PACK_DEFECT` routed to the Controller, never a local edit.
- **Result mapping.** The adapter's outcome maps onto the RT001 shapes: success ⇒ manifest digest + manifest media type + publication facts (`BuildOperationResult`-shaped, digest parsed under `ManifestDigestSchema`, never `ConfigImageIdSchema`); failure ⇒ safe error class + sanitized log ref; not-positively-verified publication ⇒ `PUBLICATION_AMBIGUOUS` observation. Push reported but not retrievable, or timeout after the backend started publishing, is `PUBLICATION_AMBIGUOUS` — never success, never silently retried as a fresh build (RT002-K5). The adapter never returns READY semantics; READY is RT003's transaction.
- **Admission before invocation.** Platform support and secret-reference support are checked through the RT001 capability descriptor (`admitBuildRequest` semantics) before any staging/buildx call; a secret-bearing request against an unsupported capability is rejected pre-invocation (RT002-N4).
- **argv is pure and allow-listed (RT002-K1).** argv is a pure function of (request, operator capability config) containing only: Dockerfile path (`-f`), `--target`, `--build-arg` for public args, `--platform`, `--secret id=<configured reference id>` mounts, image output to the op-scoped tenant-private repository name with push, `--metadata-file`, and operator-configured provenance. No shell string (`execFile`/spawn-array only). Builder selection, cache export, network mode and security entitlements come from operator configuration, never from request fields. Caller-controllable privileged/insecure entitlements, host network, host socket/bind mounts, local/tar outputs and builder override are unrepresentable in the request-facing types (RT002-N1).
- **Staging containment (RT002-K3).** Extract rejecting: absolute or parent-traversal members, duplicate members, members written through a symlink ancestor, device/FIFO/socket members, size/count over configured quota, and a Dockerfile path that does not resolve to a regular file inside staging without following links out. Never execute archive hooks. `.dockerignore` stays in the context for the backend to honor; runx does not parse it. Staging is a fresh private per-operation directory and is removed on every outcome (RT002-F3).
- **Secret non-disclosure (RT002-K4).** Secret values never appear in argv, process env visible to logs, logs, results, provenance or fixtures; registry credentials come from operator configuration by reference. Captured backend logs are redacted with the existing `sanitizeErrorText` (`packages/contracts/src/common.ts`) plus the configured known credential values/URLs before any persistence or evidence.
- **No new package, no manifest/lockfile change (S5).** The adapter lives in `packages/control-plane` per MANIFEST `package_placement`. `packages/control-plane/package.json`, root `package.json`, `pnpm-lock.yaml`, `pnpm-workspace.yaml`, `tsconfig.base.json` and root vitest config are untouched. A binding-time need for a new package/dependency is `NEEDS_CONTROLLER_S5_SLOT` — stop, not a local decision.
- **No control-plane shared-surface edits.** No edit to `packages/control-plane/src/index.ts` (RT003 imports the module relatively; public export surface belongs to RT003/WIR001 JIT packs) and no Store/schema/migration edits (S1, RT003-owned). No scheduler/allocator/gateway/server runner edits (S2/S3).
- **Context hash verification.** The fetched context object's hash is verified against the authorized `context_hash` before extraction; mismatch is a typed rejection, never a build.
- **Single platform P0 tuple.** The real tuple is Linux/amd64; multi-platform/index handling beyond explicit selected-platform verification is out of scope.
- **No registry mutation.** The adapter never deletes registry objects; pushed-but-unregistered images remain orphan candidates (RT003/GC authority).

## 3. Gates (all on the final exact HEAD, raw output retained)

Repo gates (any host, hermetic — real-tuple tests skip cleanly without the tuple environment):

```text
pnpm install --frozen-lockfile
pnpm --filter @ecf/control-plane typecheck
pnpm exec vitest run --project @ecf/control-plane
pnpm typecheck
pnpm test
```

Real-tuple oracles (RT002-P3, P4, N6, N7, F1–F3) on the dispatch-mandated environment: WSL Ubuntu, Node 24 at `/usr/local/bin`, docker 29.1.3, buildx 0.30.1, a throwaway local `registry:2` on loopback, and a `docker-container` buildx builder; the suite is enabled explicitly (e.g. `RUNX_RT002_REAL_TUPLE=1` + loopback registry endpoint) and records the tuple identity in evidence. Provisional draft baseline at `126630d0a96b` (superseded by the binding-time baseline): control-plane 174 tests; full suite 81 files / 1018 tests; all exits 0. Final counts must be ≥ the binding-time baseline with zero failures; any pre-existing test change is out of scope.

Evidence: `verify/v0.4-rt002/<run-id>/` with host/OS/Node/pnpm identity, exact HEAD + tree, commands, exit codes, test counts and raw output saved as **`.txt`** (the root `.gitignore` ignores `*.log`), plus `SHA256SUMS` over the committed blob bytes (`git cat-file blob`) or a recorded normalization method. Evidence binding follows the Controller adjudication on PR #134: all gates run on the final code commit C; evidence committed in a following commit E whose delta is only `verify/v0.4-rt002/**`; `host.txt` records C and its tree; `IMPLEMENTATION_READY` states `tested_sha: C` and `sha: E`. Do not edit root `.gitattributes`/`.gitignore` (shared files); if eol normalization is required, stop and request a Controller serialized slot.

Real-tuple evidence content (Task Pack §RT002 acceptance): builder/BuildKit identity captured **in-run** (client version, builder name/driver, backend image identity where obtainable — closing the L2 §10 U1 "missing in-run BuildKit identity" limit), registry identity, sanitized command argv, backend metadata, manifest digest, independent retrieval output (RT002-P4 from a runtime with no builder image store), sentinel/ARG/target proof, negative outcomes (N6/N7/F1/F2), staging-removal proof (F3), and explicit non-claims: no production registry/TLS/region tuple unless actually run; no hostile-Dockerfile containment claim; no READY/persistence claim (RT003).

Known host side effect (observed at this base): on a `core.autocrlf=true` Windows checkout, `pnpm test` rewrites `packages/network/test/__snapshots__/gateway-config.test.ts.snap` with LF line endings (EOL-only, zero content diff). It is outside this write set: restore it (`git checkout -- <path>`) before committing; never commit it and never treat it as a snapshot update.

## 4. Stop conditions

Stop and route to Controller (Issue `#110`, copy on `#117`) — never redesign locally:

- a Task Pack/L2 contradiction or an unknown semantic choice (`TASK_PACK_DEFECT` / `ARCHITECTURE_CONTRADICTION`) — including any need for Dockerfile parsing or a runx-side layer step (Task Pack §RT002 failure handling);
- a backend version lacking a needed capability: typed unsupported rejection, never a workaround flag; if the capability gap is structural, stop;
- needing to edit any file outside the allowed write set, including contracts (S0), Store/schema (S1), gateway/runner (S2/S3), root manifests/lockfile (S5), `packages/control-plane/src/index.ts`, or other packages;
- a new-package/new-dependency judgment (`NEEDS_CONTROLLER_S5_SLOT`);
- live `version/v0.4.0` advancing into any `material_paths` entry before PR review (claim-time classification per ADS §7);
- inability to run the repo gates on a real host, or the real BuildKit/registry tuple being unavailable after execution started: real-tuple oracles are `BLOCKED` with command/exit/log (unit evidence is still required and is never a PASS of the real tuple).

Builder output: one focused PR from `task/v0.4-RT002-dockerfile-build-adapter` to `version/v0.4.0` with exact-HEAD evidence, then request the required fresh independent exact-SHA review. The Builder must not self-review, approve, merge, rebind `base_sha`, edit Issue routing state beyond its execution report, or claim RT003/INT001/VAL001 behavior.
