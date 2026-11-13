# SEP04-C — Exact-base implementation map

Base: `a31068044bf46261315314d35e54a6000a9fb964`
- Identity API modules belong only under packages/admin/src/api-v2/identity/ and dedicated registrar packages/admin/src/routes/admin-web-identity.ts.
- packages/admin/src/users.ts owns canonical username validation (2–48); preserve auth-policy.ts, login-guard.ts and server-context.ts as authority owners.
- server.ts changes are identity route registration only; api.ts changes are typed identity methods only; main.ts changes are identity screen/navigation only; serve.mjs changes are /account static deep-link allowlist only.
- test/search.test.ts changes only the /search + /account allowlist assertion; route-freeze test changes only approved identity route inventory; Woodpecker file only adds the focused identity test.
- PR #757 HEAD bb16a33a780ef82a7997be583f181c59bdb261ec is read-only design/finding input; no old Claim or validation transfers. Rebuild/reconcile from this current exact base.
- Recheck exact changed paths against the Owner-approved amendment before opening/updating PR.

Do not create a second auth owner or widen shared-file hunks.
