# S001 JIT Execution Contract

Issue: #33  
Task: `S001`  
Base: `version/v0.3.0@111ba81e9a62cdf1347888fe8ce8ccab901350d7`  
Branch: `task/v0.3-S001-admin-bootstrap`  
Merge target: `version/v0.3.0`  
Agent freedom: `F1_BOUNDED_IMPLEMENTATION`  
Executor: bounded Builder after strong security semantics are fixed by Task Pack/L3

## Authorities

- Frozen DAG: `docs/TASK-DAG-v0.3.md`
- Task Pack: `docs/implementation/v0.3/task-packs/S001_admin-bootstrap.md`
- L3: `docs/implementation/v0.3/l3/S001_admin-bootstrap.md`

## Exact-base defects

At this base:

1. `AdminStore.ensureBootstrapAdmin(password?)` falls back to literal `admin` and creates privileged `admin/admin` on an empty DB.
2. `createAdminServer()` always calls that bootstrap method even when no password is supplied.
3. `/login` renders the bootstrap plaintext password in HTML while `showBootstrapHint` is true.
4. `ecf admin` help, startup stdout and global quickstart advertise `admin/admin`.
5. `ECF_ADMIN_BOOTSTRAP_PASSWORD` is already the CLI propagation seam.

## Frozen v0.3 security contract

For a fresh Admin DB:

```text
no users + no explicit bootstrap secret
-> no privileged bootstrap user is created
-> startup fails closed before network listener readiness
-> operator receives actionable non-secret guidance
```

With an explicit bootstrap password:

```text
fresh DB
-> create admin exactly once
-> persist only salted scrypt hash
-> never render/log/echo plaintext secret
-> later restart without bootstrap secret succeeds because users already exist
```

No automatic static/random plaintext password may be printed to stdout or login HTML. This Task does not introduce a secret manager or password-reset subsystem.

## Allowed write set

Primary:

- `packages/admin/src/users.ts`
- `packages/admin/src/server.ts`
- `packages/admin/test/**`
- `packages/cli/src/commands/admin.ts`
- `packages/cli/src/main.ts` help/usage strings
- directly corresponding CLI tests/docs

Secondary only if required for an existing config/env seam:

- Admin/CLI config docs (`docs/OPERATIONS.md`, `docs/USAGE.md`)

Anything touching Control Plane auth tokens, API-token format, RBAC model, general secret storage or unrelated UI requires escalation.

## Implementation requirements

1. Add a non-secret way to determine whether bootstrap is required (`userCount`, `hasUsers`, or equivalent).
2. Empty DB + absent/empty bootstrap password must fail before `app.listen()` and must not create any user.
3. Empty DB + explicit non-empty password creates exactly one `admin` user and does not retain plaintext password in a long-lived returned object solely for UI display.
4. Existing DB with at least one user must start without requiring `ECF_ADMIN_BOOTSTRAP_PASSWORD`.
5. `/login` must never include bootstrap plaintext.
6. CLI stdout/help/docs must remove `admin/admin` claims and instead describe the required first-boot secret.
7. The failure message may name `ECF_ADMIN_BOOTSTRAP_PASSWORD`; it must not echo its value.
8. Existing scrypt password hashing/session/RBAC behavior remains unchanged.
9. Non-loopback bind gets no exception: fresh DB without explicit bootstrap secret still fails closed.

## Required commands

```bash
pnpm --filter @ecf/admin typecheck
pnpm --filter @ecf/admin test
pnpm --filter @ecf/cli typecheck
pnpm --filter @ecf/cli test
pnpm typecheck
pnpm test
```

If repository-wide baseline has an unrelated known failure, prove it at the exact base and do not weaken S001 assertions.

## Completion

One focused PR. Report exact HEAD, changed paths, security-negative tests and proof that no plaintext bootstrap secret appears in HTML, stdout/stderr, audit entries or committed fixtures.