# SEP04-A — Exact-base implementation map

Base: `a31068044bf46261315314d35e54a6000a9fb964`
- Create resource-domain registrar/modules only under packages/admin/src/api-v2/resources/; keep server.ts central registration for #760.
- Create object-oriented resource/lease/node/network/storage/topology screens only under packages/admin-web/src/screens/resources/; keep shared navigation/main.ts for #760.
- Use packages/admin/src/routes/admin-web-json.ts, admin-web-jobs.ts, admin-web-ssh.ts, server-context.ts and auth-policy.ts as backend boundary patterns.
- Use packages/admin-web/src/form.ts, api.ts and environment-projection.ts as frontend patterns; do not call CP/provider directly from the browser.
- Reuse existing lease/SSH capabilities where authoritative; add only missing endpoints, never duplicate route method/path pairs or invent provider data.

## Shared contracts
- Preserve the standalone same-origin JSON gateway and existing session/RBAC/CSRF/tenant/CP authority.
- Domain registrars/screens are produced in this Task's allowed paths; central composition is deliberately deferred to #760 except the exact #730 identity-only amendment.
- No route is complete until it has a deterministic positive test, security-negative tests and exact route/method uniqueness coverage.
- No unknown or partial source may be projected as healthy, zero, configured, ready or succeeded.
