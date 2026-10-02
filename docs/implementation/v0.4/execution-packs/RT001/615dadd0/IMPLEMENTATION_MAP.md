# RT001 exact-base implementation map

**Base** `version/v0.4.0@615dadd01895a325be2246f99c9f037e4dd8ed33`, tree `e9529633e5705c554e225b5a5230881951e3009f`. Branch `task/v0.4-RT001-runtime-revision-contract` is the only Builder authorization for RT001.

## Actual seams at this base

- `packages/contracts/package.json`: `@ecf/contracts`, ESM, `exports: { ".": "./src/index.ts" }` (source-level TS export, no build step), sole dependency `zod ^4.6.5`. Scripts `typecheck` (`tsc --noEmit`) and `test` (`vitest run --project @ecf/contracts`). Do not edit.
- `packages/contracts/src/index.ts`: 14 `export * from "./<module>.ts"` lines; imports use explicit `.ts` extensions. RT001 slot 1 = append one line for the RT001 module after the existing lines. No other edits.
- `packages/contracts/src/runtime.ts` (84 lines): legacy `OciDigestSchema` (`^sha256:[0-9a-f]{64}$`), `LibcSchema`, `RuntimeRefSchema {image, digest}`, `RuntimeRevisionSchema {name, digest, image, arch, libc, requirements{kernel_min,kvm}, size_bytes, description, registered_at}`, NodeImage schemas. L2 §2 identifies this as "not a durable tenant/build registry" — RT001 wraps it with a durable record and a compatible projection; it is read-only here.
- Legacy consumers (read-only regression surface): `packages/contracts/src/job.ts:40` `JobSpec.runtime: RuntimeRefSchema`; `packages/contracts/src/agent.ts:54` `JobAssignment.runtime: RuntimeRevisionSchema.nullish()`; `packages/control-plane/src/server.ts:50` and `agent-gateway.ts:86,117` `runtimeRegistry?: (ref: RuntimeRef) => RuntimeRevision | undefined`; `packages/control-plane/src/config.ts:160` `woodpeckerRuntime: RuntimeRefSchema.nullish()`. All must typecheck and test unchanged (`pnpm typecheck`, `pnpm test`).
- `packages/contracts/src/common.ts`: `IdSchema` (1..128), `TimestampSchema` (`z.iso.datetime()`), `stableStringify` (sorted keys, JSON semantics), `sha256Hex`, `sanitizeErrorText`, `ErrorCodeSchema`/`EcfError`. Import for identity/fingerprint/sanitized error facts; do not edit or extend `ErrorCodeSchema` (define RT001-local outcome enums if needed).
- `packages/contracts/src/compute.ts`: `ArchSchema` for platform architecture. Import only.
- Tests: `packages/contracts/test/contracts.test.ts` (23 tests) is the existing suite; leave it untouched. Vitest project shim `packages/contracts/vitest.config.ts` -> root `vitest.shared.ts` `definePackageProject` picks up new `test/*.test.ts` automatically.
- No `packages/runtime-build`, no BuildKit/registry code and no Store tables exist at this base; none may be added by RT001.

## Minimal Builder order

1. Verify claim-time identity (MANIFEST): live `version/v0.4.0` vs `base_sha`, branch, Task Pack blob, pinned standard; classify per ADS §7; run the baseline gates once and record counts.
2. Draft the L3 interface/invariant matrix from Task Pack §RT001 + L2 §§3–5/§4 table rows BuildSource/BuildOperation/RuntimeRevisionRecord/ConsumerReference before code.
3. Implement `runtime-revision.ts`: version literal; BuildSource/BuildRequest/BuildBackend result schemas; capability descriptor incl. secret-reference support flag; RuntimeRevisionRecord; fingerprint function; READY/currentness/immutability/purge predicates; consumer-neutral legacy projection.
4. Write `test/runtime-revision.test.ts` (+ optional fixtures under `test/fixtures/rt001/`) covering every `TEST_MATRIX.yaml` id; name each test with its id.
5. Add the single slot-1 export line to `index.ts`; run full gates; fix collisions by renaming inside RT001 only.
6. Finalize L3 (owner attribution: RT001 contract; RT002 backend invocation; RT003 persistence/publication; INT001 assembled reuse; VAL001 real build/registry/cold pull) and evidence under `verify/v0.4-rt001/`.
7. Open one focused PR to `version/v0.4.0`; request required fresh independent exact-SHA review. No merge/self-review.

## Hard exclusions

RT002/RT003 implementation, any non-contracts package, Store/migrations, NodeImage redefinition, existing Job wire change, ENV/CHK/API contracts, registry deletion/GC code, secret value transport, root manifests/lockfile/`.gitattributes`/`.gitignore`.
