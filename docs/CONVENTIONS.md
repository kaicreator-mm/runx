# ECF Coding Conventions — historical rules + current Task Pack overrides

> **Current authority note (v0.6.1):** Source-derived toolchain and Task Pack/Issue permissions supersede the historical v0.2 guidance below. `package.json` requires Node >=24 and pnpm 10.15.1; the frozen v0.6.1 Task Pack may explicitly permit a bounded `packages/contracts` edit or cross-package direct test. Historical absolute local Windows paths are not reproducible authority. Consult [docs/README.md](README.md) and the task-specific allowed write set. No unconditional ban on `pnpm install --frozen-lockfile`; never modify the lock without a separately approved concern.

ECF = Ephemeral Compute Fabric, PRD v0.2 (frozen): `C:\Users\15549\Downloads\ephemeral-compute-fabric-prd-v0.2-frozen.md`.
Reference implementation of the validated predecessor (Python): `C:\Dev\xCode\spotpick-ref`.

## Toolchain

- Node >=24 (Node 24 and 26 support TypeScript type stripping where applicable), pnpm@10.15.1 workspaces, TypeScript 5.9 strict, vitest 5, zod 4.
- ESM only (`"type": "module"`).
- Run tests from the repo root: `./node_modules/.bin/vitest run --project @ecf/<pkg>`.
- Typecheck from the package dir: `../../node_modules/.bin/tsc --noEmit -p tsconfig.json`.

## Hard rules

1. **Relative imports must end with `.ts`** (`import { x } from "./x.ts";`).
2. **erasableSyntaxOnly**: no `enum`, no `namespace`, no constructor parameter properties. Use `const` objects + union types; assign fields in constructor bodies.
3. **zod v4**: object schemas whose fields all have defaults need `.prefault({})`, not `.default({})`. `z.record(keySchema, valueSchema)` takes two args. ISO datetimes: `z.iso.datetime()`.
4. **Cross-package imports only from `@ecf/contracts`** — never import another workspace package (composition happens in `@ecf/cli`). If a contract type you need is missing, define a local structural type in your package and flag it in your report. **A current approved Task Pack may explicitly authorize a contracts change; otherwise keep shared contracts frozen.**
5. **Use frozen-lockfile installs in disposable worktrees** where required: `pnpm install --frozen-lockfile`; do not add dependencies or mutate the lock without scope authorization. Missing dependencies => report it.
6. **Only touch the exact current Task Pack allowlist** (some approved concerns span multiple packages or docs); avoid other package writes.
7. **No real cloud/network calls in tests.** All SDK/HTTP clients are injected via constructors; tests pass mocks/fakes. No test may require credentials.
8. Dev machine is Windows; production workers are Linux. Use `node:path`, avoid POSIX-only assumptions in code that runs locally; guard Linux-only reads (`/proc`, cgroups) behind platform checks with a no-op fallback.
9. `noUncheckedIndexedAccess` is on — handle `undefined` from index access.
10. Cite PRD sections in comments for domain logic (e.g. `// §17.1 write-ahead lease`).
11. Timestamps: ISO-8601 UTC strings (`nowIso()` from contracts). Money: plain numbers in a declared currency.

## Style

- Small focused modules; export an explicit public API from `src/index.ts`.
- Deterministic behavior; inject clocks/timers where timing matters (tests use vitest fake timers).
- Errors: throw `EcfError(code, message)` from contracts with the right code.
- Every package ships meaningful unit tests covering its PRD acceptance hooks.

## Definition of done (per package)

1. `tsc --noEmit` clean.
2. `vitest run --project @ecf/<pkg>` green.
3. Report: files, exported API surface, test summary, integration/wiring notes, contract gaps found.
