# SEP04-B — Exact-base implementation map

Base: `a31068044bf46261315314d35e54a6000a9fb964`
- Create environment/execution domain registrar/modules only under packages/admin/src/api-v2/environments/; keep server.ts central registration for #760.
- Create environment and execution screens only under packages/admin-web/src/screens/environments/; keep shared navigation/main.ts for #760.
- Preserve packages/admin/src/application-api.ts and existing API002 authority; inspect routes/workloads-routes.ts and routes/read-operations.ts for lifecycle and read-model patterns.
- Use packages/admin-web/src/api.ts, form.ts and environment-projection.ts; browser remains same-origin JSON client and never calls CP directly.
- Represent accepted/queued/running/succeeded/failed/cancelled distinctly; do not infer terminal success from HTTP acceptance or local optimistic state.

## Shared contracts
- Preserve the standalone same-origin JSON gateway and existing session/RBAC/CSRF/tenant/CP authority.
- Domain registrars/screens are produced in this Task's allowed paths; central composition is deliberately deferred to #760 except the exact #730 identity-only amendment.
- No route is complete until it has a deterministic positive test, security-negative tests and exact route/method uniqueness coverage.
- No unknown or partial source may be projected as healthy, zero, configured, ready or succeeded.
