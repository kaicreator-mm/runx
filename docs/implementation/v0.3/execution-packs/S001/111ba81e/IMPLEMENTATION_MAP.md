# S001 Implementation Map

Exact base: `111ba81e9a62cdf1347888fe8ce8ccab901350d7`  
Issue: #33

## Exact source map

| Path | Current behavior | Required S001 direction |
|---|---|---|
| `packages/admin/src/users.ts` | `ensureBootstrapAdmin(password?)` uses `password ?? "admin"` | remove fallback; expose user-existence/bootstrap-required check; explicit non-empty secret only |
| `packages/admin/src/server.ts` | always bootstraps, keeps plaintext return in `bootstrap`, renders it on `/login` | fail closed before listener when fresh+missing secret; never render plaintext secret |
| `packages/admin/test/admin.test.ts` and related tests | historical default-admin expectations | replace with explicit-secret/fail-closed/restart/no-leak tests |
| `packages/cli/src/commands/admin.ts` | propagates `ECF_ADMIN_BOOTSTRAP_PASSWORD` but startup stdout advertises admin/admin | validate/report actionable missing-secret error without value; remove insecure stdout claim |
| `packages/cli/src/main.ts` | global/admin help says admin/admin | update quickstart/help to explicit first-boot bootstrap secret workflow |
| docs operations/usage | may repeat historical default | reconcile only affected bootstrap instructions |

## Preferred minimal API shape

Equivalent to:

```ts
store.hasUsers(): boolean
store.bootstrapAdmin(password: string): { username: "admin"; created: boolean }
```

or a safely typed `ensureBootstrapAdmin(password: string | undefined)` that returns a non-secret result and throws when no users + missing/invalid secret.

Do not return plaintext password just so the UI can display it.

## Startup sequence

Preferred:

```text
parse admin config
-> open AdminStore/schema
-> determine fresh/uninitialized user state
-> if fresh: require explicit non-empty bootstrap secret
-> hash/create admin
-> build Fastify routes
-> listen
```

If initialization fails, close the AdminStore/embedded resources through existing lifecycle where practical and do not bind a listener.

## Tests first

1. Replace the default-admin test with fresh/no-secret failure + explicit-secret success.
2. Add restart on same temp file DB without secret.
3. Add `/login` body negative assertion for secret.
4. Add CLI captured stdout/stderr/help negative assertions for `admin/admin` and supplied secret.
5. Preserve existing session/CSRF/RBAC tests.
6. Implement smallest production changes making the tests pass.

## Currentness note

`ECF_ADMIN_BOOTSTRAP_PASSWORD` already exists in `packages/cli/src/commands/admin.ts`; S001 should use that durable operator seam rather than adding a second bootstrap configuration mechanism.
