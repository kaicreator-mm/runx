# API001 implementation map — / unbound

> **BOUND — authoritative state.** Bound by claude-code:runx-v04-controller to `version/v0.4.0@855850e13cabdb495f1c6a4413bc6c6698ceb2d0`; `PACK_CURRENT` for its builder dispatch. Any wording below describing this pack as a DRAFT, unbound, advisory, non-executable or `PACK_INVALID` describes the pre-binding preparation state and is superseded. Placeholder checks refer only to literal `<BIND_AT_…>` tokens; none remain.

This map is exact-base preparation for `v0.4-API001-P1`; it is **not** Builder authorization. Preparation baseline: `version/v0.4.0@d23ae3e9b15432daf589eb778290371ea2fc8668`, tree `02f96f1b882157e06de32f810cd9a53c408a0c83`. CHK001 PR #141 is open, so final currentness is re-read when Controller binds the pack.

## 1. Proposed owned files

| Path | Action after binding | Purpose |
|---|---|---|
| `packages/contracts/src/application-api.ts` | create, or bounded split directory | API001 DTOs, Principal, role/action/object policy, assertion/verifier ports, safe outcomes and pure helpers |
| `packages/contracts/src/application-api/**` | optional split | Same API001 concern only |
| `packages/contracts/test/application-api*.test.ts` | create | Pure P/N/F tests keyed to `TEST_MATRIX.yaml` |
| `packages/contracts/test/fixtures/api001/**` | optional | Public-safe deterministic fixtures; no credentials/private evidence |
| `packages/contracts/src/index.ts` | one additive line only | Slot 4 export immediately after merged CHK001 export |
| `docs/implementation/v0.4/l3/API001_application-api-contract.md` | create | Focused L3 interface/security/oracle mapping |
| `verify/v0.4-api001/**` | Local Validator evidence only | Exact-code-SHA command output/checksums |

No package manifest, lockfile, workspace, route, Store, admin, CP or UI file is writable.

## 2. Exact preparation-base facts to consume

### Contracts package

- `packages/contracts/src/index.ts` ends with `runtime-revision.ts`, then `environment.ts`.
- `runtime-revision.ts` is merged RT001; `environment.ts` is merged ENV001; both are reused.
- `packages/contracts/package.json` is private ESM `@ecf/contracts`; only runtime dependency is `zod`; scripts are `typecheck = tsc --noEmit -p tsconfig.json` and `test = vitest run --project @ecf/contracts`.
- CHK001 does not exist on the preparation base. PR #141 head `e8e9cce39a558d7b8ff1032574b161064e445d76` currently adds `export * from "./checkpoint.ts";` after Environment. This is reference-only; bind from merged result.

### Existing admin identity compatibility (read-only)

`packages/admin/src/users.ts` establishes `AdminRole = "admin" | "operator" | "viewer"`; authenticated users have numeric `id`, `username`, `role`, `tenant`; session lookup returns AdminUser+CSRF; bearer API-token lookup returns token `name`, `role`, `tenant` and never uses plaintext token as identity.

`packages/admin/src/server.ts` normalizes session or token auth into a role+tenant subject; bearer auth creates a synthetic user identity while preserving role+tenant; `ROLE_RANK` is viewer < operator < admin; non-admin tenant filtering derives from `auth.user.tenant`; admin can deliberately operate across tenants; session-authenticated POST CSRF is adapter behavior.

API001 must be semantically compatible without importing `packages/admin` into `packages/contracts`. Use a neutral/opaque subject identity plus frozen role+verified-tenant semantics; exact field names are F1 choices. CSRF, cookies, Bearer parsing/token hashes, SQLite user/session/token storage and Fastify hooks remain API002/existing-admin implementation concerns.

## 3. Contract responsibility map

1. **Version + DTO families** — version constant; frozen build/runtime-revision, Environment, execute/history/log/result, Save/Release/Resume/Delete, operation-poll and checkpoint-summary schemas; truthful async accepted vs terminal outcomes.
2. **Principal + authorization** — neutral user/machine subject, `viewer|operator|admin`, verified tenant, action/object-scope vocabulary and pure authorization predicate; deliberate admin cross-tenant input, never implicit non-admin override.
3. **Admin-to-CP assertion** — method/path/body hash/tenant/role/issued-at/expires-at/nonce/op-key payload plus verifier port/result only; no signer, key management, parser, middleware or CP transport.
4. **Safe outcomes** — invalid, unauthenticated, forbidden/not-visible, conflict, unsupported, unavailable, ambiguous, operation failure; safe redaction of credentials/signed URLs/foreign facts; preserve upstream operation/ownership truth.
5. **Pure tests** — one-to-one mapping to every `TEST_MATRIX.yaml` case; no network, Fastify, SQLite, crypto integration or live CP.

## 4. Shared export serialization

At binding Controller re-reads merged `packages/contracts/src/index.ts`. Builder owns only one equivalent of:

```ts
export * from "./application-api.ts";
```

inserted immediately after merged CHK001. No reordering, formatting sweep or unrelated export.

## 5. Validation ownership

Web Builder produces code/focused tests under a later bound dispatch but does not claim local full-gate evidence. Separately dispatched Local Validator runs the five commands on exact code commit C and writes only `verify/v0.4-api001/**`. Fresh independent exact-SHA review follows evidence binding.

## 6. Binding-time re-read checklist

1. verify PR #141 is accepted/merged and record exact CHK001 completion/merge SHA;
2. read then-current `version/v0.4.0` SHA/tree and bind `base_sha`/`base_tree`;
3. read merged `checkpoint.ts` and contracts index; confirm slot 4 remains one additive export;
4. re-read RT001/ENV001 exports and current admin `users.ts`/`server.ts` role+tenant facts;
5. re-read package/test/toolchain `material_paths`;
6. replace placeholders, fill `manifest_sha` by project convention, verify manifest semantics;
7. only then emit a separate Builder dispatch. This analysis dispatch must not do step 7.
