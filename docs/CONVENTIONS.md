# ECF Coding Conventions (mandatory for all packages)

ECF = Ephemeral Compute Fabric, PRD v0.2 (frozen): `C:\Users\15549\Downloads\ephemeral-compute-fabric-prd-v0.2-frozen.md`.
Reference implementation of the validated predecessor (Python): `C:\Dev\xCode\spotpick-ref`.

## Toolchain

- Node 26 (runs `.ts` natively via type stripping — **no build step**), pnpm workspaces, TypeScript 5.9 strict, vitest 5, zod 4.
- ESM only (`"type": "module"`).
- Run tests from the repo root: `./node_modules/.bin/vitest run --project @ecf/<pkg>`.
- Typecheck from the package dir: `../../node_modules/.bin/tsc --noEmit -p tsconfig.json`.

## Hard rules

1. **Relative imports must end with `.ts`** (`import { x } from "./x.ts";`).
2. **erasableSyntaxOnly**: no `enum`, no `namespace`, no constructor parameter properties. Use `const` objects + union types; assign fields in constructor bodies.
3. **zod v4**: object schemas whose fields all have defaults need `.prefault({})`, not `.default({})`. `z.record(keySchema, valueSchema)` takes two args. ISO datetimes: `z.iso.datetime()`.
4. **Cross-package imports only from `@ecf/contracts`** — never import another workspace package (composition happens in `@ecf/cli`). If a contract type you need is missing, define a local structural type in your package and flag it in your report. **Do not edit `packages/contracts`.**
5. **Never run `pnpm install`** and never add dependencies. Everything needed is preinstalled. Missing dep → report it.
6. **Only touch your own package directory** (`packages/<yours>/src`, `packages/<yours>/test`).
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
