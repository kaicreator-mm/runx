# SEP04-C — Execution Contract

Task Issue: #730
Frozen Task Pack: kaicreator-mm/runx#725@6569708413#SEP04-C (set blob 7bab1ad79293d65ed9b82c3023dcced43d3f4d14)
Frozen integration base: `version/v0.6.3@a31068044bf46261315314d35e54a6000a9fb964`
JIT branch: `task/v0.6.3-sep04-c-r1`
Execution Pack: `.agent/execution/v0.6.3/SEP04-C/`
Assurance Plan: `.agent/execution/v0.6.3/SEP04-C/ASSURANCE_PLAN.json` (currentness CURRENT)

## Goal
Complete standalone identity/admin parity with one auth owner, server-enforced RBAC/CSRF/tenant, write-only secrets, audit and safe session invalidation.

## Exact allowed write set
- `packages/admin/src/api-v2/identity/**`
- `packages/admin/src/routes/admin-web-identity.ts`
- `packages/admin/src/server.ts (identity route registration only)`
- `packages/admin-web/src/screens/identity/**`
- `packages/admin-web/src/api.ts (identity methods only)`
- `packages/admin-web/src/main.ts (identity navigation only)`
- `packages/admin-web/scripts/serve.mjs (/account deep-link allowlist only)`
- `packages/admin/test/admin-web-identity.test.ts`
- `packages/admin/test/admin-web-route-freeze-delta.test.ts`
- `packages/admin-web/test/identity.test.ts`
- `packages/admin-web/test/search.test.ts (/search + /account assertion only)`
- `.woodpecker/v063-admin-parity-verify.yaml (identity test-list addition only)`

## Forbidden
- Any path/hunk outside the exact list above.
- Broad rewrites of server.ts, api.ts, main.ts, serve.mjs or Woodpecker configuration; only identity-specific hunks are permitted.
- Other Task paths, main/release, SSR deletion, deployment, live Host/cloud/provider/SSH/scaler effects, paid APIs, GitHub Actions.
- Any weakening of session, RBAC, CSRF, tenant, audit, secret-redaction, stale-state or 98 legacy route oracles.

## Acceptance
- Preserve canonical username contract exactly: `^[A-Za-z0-9_.-]{2,48}$`.
- A valid two-character user can be enabled/disabled and admin-reset under the existing session/RBAC/CSRF/audit contracts.
- One-character and 49-character path names are rejected with 404 and zero Store/audit side effect.
- Preserve foreign-tenant 404, self-operation 403, stale-state 409, password reset/session invalidation, audit and no-secret-echo behavior.
- Route-delta inventory remains consistent with the frozen 98 legacy oracles.

## Execution authority
- #759 is DONE and integrated at a31068044bf46261315314d35e54a6000a9fb964; this Task has its own current JIT Execution Pack, Assurance Plan and LOCAL_BUILDER Dispatch.
- Owner comment #730@6569017443 is the exact shared-file amendment. Only the identity-specific hunks listed above are authorized.
- Owner update #725@6587095478 permits Local Agent Builder/Repairer roles. Dispatch profile is LOCAL_BUILDER / execution_environment LOCAL.
- PR #757 HEAD bb16a33a780ef82a7997be583f181c59bdb261ec is historical candidate/finding input only; its old Claim, branch and validation do not transfer. Rebuild on this JIT branch from the current exact base.
- Publish the schema-valid canonical DISPATCH_CLAIMED event and consistent Dispatch state before any source mutation. One active writer only.
- Run Node>=24 AST/syntax + backend/frontend typecheck preflight EXIT=0 before CI; then focused/full tests and build. CI only after independent Review PASS on the exact candidate SHA.
- Write exact SHA, changed paths, commands/exit codes, PR, review, Woodpecker build and findings to #730/PR.

No main merge, release, deployment, SSR deletion, production/cloud/provider/SSH/Host effect or paid API.
