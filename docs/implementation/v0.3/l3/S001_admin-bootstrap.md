# L3 Implementation Evidence — S001 Admin bootstrap fail-closed hardening

Status: **PRE-FREEZE / REFERENCE PACK READY**  
Task Pack: `docs/implementation/v0.3/task-packs/S001_admin-bootstrap.md`  
Product authority: `docs/PRD-v0.3-SCOPE-AUTHORITY.md`  
Architecture: ADR-010 in `docs/L2-ARCHITECTURE-EVIDENCE-v0.3.md`  
Prepared: 2026-09-29

## 1. Task intent

Remove the reusable bootstrap credential path and make first-admin creation fail closed without changing the existing RBAC/session/API-token model.

The v0.3 selected contract is deliberately minimal:

> A fresh Admin database MUST NOT create a privileged user unless the operator supplied an explicit bootstrap password through trusted configuration. No built-in fallback password exists. Bootstrap secrets are never rendered on the unauthenticated login page or written to audit/log output.

A future version may add a generated one-time-secret retrieval flow, but v0.3 does not need that extra product surface because the frozen Task acceptance already permits an **explicit** first-use secret.

## 2. Selected references

### 2.1 Project-local source of truth

Current runx behavior to change:

- `packages/admin/src/users.ts`
  - `AdminStore.ensureBootstrapAdmin(password?)` creates `admin` on an empty user table;
  - current fallback is the literal `admin` when `password` is absent;
  - password storage already uses salted scrypt and should be preserved.
- `packages/admin/src/server.ts`
  - `AdminServerConfigSchema.bootstrapPassword` is optional;
  - `createAdminServer()` calls `ensureBootstrapAdmin()` even when it is absent;
  - `/login` currently renders the bootstrap password in an unauthenticated HTML response until first successful login.
- `packages/admin/test/admin.test.ts`
  - current test explicitly expects the default bootstrap password to equal `admin`;
  - existing hashing/session/API-token/RBAC/CSRF tests are useful regression anchors and should remain green.

### 2.2 Mature external reference — Argo CD

Reference: `argoproj/argo-cd@c43b3318b42187e151392c1a2c38ac2ca4fbe28f`  
License: Apache-2.0  
Relevant source/docs:

- `util/settings/settings.go` defines a dedicated initial-admin-secret identity and a generated initial password length rather than a reusable static default;
- `docs/getting_started.md` documents the generated initial password as a bootstrap-only secret and instructs operators to delete that initial secret after changing the password.

Reuse decision: **ADAPT principle, not mechanism**.

runx is not Kubernetes-native and should not add a Kubernetes Secret dependency merely to copy Argo CD. The reusable lesson is:

```text
bootstrap credential is unique to installation
!= reusable vendor default
!= normal long-lived credential
```

For v0.3, explicit operator-supplied bootstrap secret is smaller and safer than inventing a new generated-secret retrieval surface.

## 3. Tests to emulate / add

Primary test surface: `packages/admin/test/admin.test.ts` plus focused server/login tests.

Required cases:

1. **Fresh DB + missing bootstrap secret fails closed**
   - no admin row is created;
   - server creation/startup fails with an actionable configuration error;
   - error text MUST NOT contain a generated or fallback password.
2. **Fresh DB + explicit secret creates exactly one admin**
   - explicit secret authenticates;
   - `admin` or any other hard-coded fallback does not authenticate unless it was explicitly supplied by the operator.
3. **Restart after initialization does not require bootstrap secret**
   - once an admin exists, reopening the same DB without `bootstrapPassword` succeeds;
   - startup does not reset/replace the existing password.
4. **Bootstrap secret is never rendered on `/login`**
   - unauthenticated HTML contains no bootstrap password;
   - remove the current first-start credential hint that contains the secret itself.
5. **Non-loopback exposure remains fail closed**
   - a fresh DB with `host=0.0.0.0` or another non-loopback bind and no explicit bootstrap secret cannot start insecurely;
   - an already initialized DB remains governed by normal authentication rather than a special default.
6. **No secret leakage**
   - audit/log/error output does not contain the supplied bootstrap secret;
   - session/API-token behavior remains unchanged.
7. **Existing security regressions stay green**
   - password hash is salted/non-plaintext;
   - disabled user rejection, session expiry, token hashing, RBAC and CSRF remain covered.

## 4. Contract / interface notes

### Preserve

- username `admin` may remain the bootstrap administrator identity;
- existing scrypt password storage and verification;
- `AdminUser`, session, API token, RBAC and tenant-scoping semantics;
- loopback host default (`127.0.0.1`);
- existing initialized databases.

### Change

`ensureBootstrapAdmin()` must no longer contain credential policy hidden inside a default parameter/fallback.

Recommended semantic split:

```text
if users already exist:
    return existing-initialized state
else if explicit bootstrap password is present:
    create admin exactly once
else:
    fail CONFIGURATION_REQUIRED
```

The exact return type/function factoring is an implementation choice as long as the contract above and tests remain true.

`createAdminServer()` must treat missing first-start credentials as startup/configuration failure rather than silently creating a known account.

### Secret handling

- never embed the bootstrap password in rendered HTML;
- never include it in audit detail, thrown error, normal logger output or config echo;
- do not persist plaintext after hashing;
- do not silently invent a fallback value in CLI/config parsing.

## 5. Core implementation locations

Reference these paths; do not broadly refactor Admin:

```text
packages/admin/src/users.ts
packages/admin/src/server.ts
packages/admin/test/admin.test.ts
packages/admin/test/* focused server/auth tests if needed
packages/cli/src/config.ts / admin command wiring only if bootstrap config propagation requires it
```

The JIT Execution Pack must identify the exact config/CLI call chain on the then-current integration SHA before Builder dispatch.

## 6. Failure patterns / boundaries

| Failure | Required behavior |
|---|---|
| Fresh DB, no bootstrap password | fail closed; no privileged user created |
| Empty string / absent config | treat as no valid bootstrap secret, not `admin` fallback |
| Existing DB, bootstrap config absent | normal startup; never recreate/reset admin |
| Existing DB, bootstrap config supplied again | ignore for user creation/reset unless a separately authorized password-change flow exists |
| Login before initialization | server should not have started successfully on a fresh uninitialized DB |
| Secret accidentally included in HTML/log/audit | security regression / Task FAIL |
| Concurrent/repeated initialization | at most one bootstrap admin; no overwrite of existing credential |

## 7. Do / Don't

### Do

- keep the change bounded to bootstrap/exposure semantics;
- make failure actionable (`bootstrap password required for first initialization`) without echoing secret material;
- add negative tests before/with implementation;
- preserve current auth/RBAC/session behavior.

### Don't

- do not implement SSO/OAuth/new user-management product scope;
- do not replace scrypt because another project uses bcrypt;
- do not introduce a static environment-variable default;
- do not print a generated password to unauthenticated UI or logs;
- do not weaken authentication for loopback mode;
- do not let a lower-cost Builder choose a new security model.

## 8. Reuse / license risk

Argo CD is Apache-2.0. This Reference Pack reuses an architectural pattern only; no source copy is required.

runx implementation should remain original and conform to the project license/policies.

## 9. Acceptance / validation mapping

| Task acceptance | Reference / test evidence |
|---|---|
| no reusable `admin/admin` | fresh-DB missing-secret test + explicit-secret auth test |
| fail closed on unsafe first start | server creation/config test, including non-loopback bind |
| no secret logging/rendering | `/login` body assertion + audit/log/error assertions |
| no regression to auth model | existing hashing/session/token/RBAC/CSRF suite |
| restart-safe bootstrap | file-backed Admin DB reopen test |

## 10. Model / execution routing

- Semantic/security authority: **Strong/Web**.
- Builder after Task READY: `F1_BOUNDED_IMPLEMENTATION`; lower-cost model is acceptable once the JIT Execution Pack fixes the exact tests/config call chain.
- Review: **required**.
- Any proposal to introduce generated-secret distribution, SSO, a new auth provider, or broader exposure policy is `F3_ARCHITECTURE_REQUIRED` and must route upward rather than being silently implemented.