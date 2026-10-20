# R-ARCH-ADMIN — source-pinned least-authority proposal (not a freeze)

**PRE-FLIGHT ONLY / INDEPENDENT SECURITY REVIEW REQUIRED / NO READY.** Scope CQ05A #566; future CQ05B/C routings and CQ06/07 are separate leaves. Frozen Task Pack at `08d23d732db490fb3e9dd5682059803237be20ca`; current source `version/v0.6.1@60c442f9cf4e897e16965ba867303ea2f1cae42c`, tree `5652f96bb818b8c36281856d7da48fbc2b1f5a28`.

## Source facts / authority owners
- `packages/admin/src/server.ts` blob `bd0606cdc475c27840bf1effc7c30c4cb36e727b` has `AdminServerConfigSchema` at 122 (runtime Zod value), `AdminServerConfig` at 139, named LocalNode / SelfTest / Woodpecker / CI / Image / Market / Probe / WebSSH / SSH types at ~146–349 and `AdminRuntime` at 333. `createAdminServer` at ~461 is server authority.
- `AdminStore` construction at 470, `CpClient` at 481. Auth owner `authFrom` (516), `requireRole` (536), role ordering `ROLE_RANK`, session POST CSRF (551), tenant pin (569), HTML `page` (573). Login/logout 594–632. Mutation routes remain inline and application assertion registration around 2793–2823. `packages/admin/src/index.ts` blob `1f39290219e60f44b898816be06fd46d0742c6a7` currently re-exports all `server.ts` exports.
- `packages/admin/src/cp-client.ts` blob `938740e39d3b9703e940e6619cd8245441373fae` has `CpClient.listJobs({state?,tenant?})`, `getJob`, `getJobLogs`, `getJobEvidence`, `getJobArtifacts`, `listLeases`, `listPoolNodes`; it is not a safely injected generic read-only interface because the class also has mutations. `packages/admin/src/users.ts` blob `7e5221604456e0da83bbbca8f537d98bfe5a1d94` persists sessions/tokens/audit.
- Already existing checks: `/api/v1/me` (2729), `/api/v1/summary` (2735) and `/api/v1/console/observations` (2748) use `requireRole("viewer")`. Observations route explicitly rejects missing `config.effectiveTenant` (503) and mismatched principal tenant (403) before job reads. CQ05A must preserve that stricter existing boundary and never replace it with general `tenantFilter` permissiveness.

## Proposed precise type/value split
- `server-types.ts` owns moved public interface/type declarations; leave real Zod runtime schema values at their existing owner or explicitly re-export **the identical value object** from `server.ts`. Preserve callers importing named symbols from `server.ts` *and* package `index.ts` without changing external paths or inferred types.
- `routes/read-context.ts` contains a finite, readonly **capability interface**, not authorization logic or a new router. It can describe:
  - opaque `AuthorizedReadPrincipal` **created by server only after its own requireRole** with immutable user id, effectiveTenant, role and per-read authority; route modules cannot mint or infer principal;
  - `listJobsForPrincipal(principal, {state?})`; `listLeasesForPrincipal(principal)`; optional `getJobForPrincipal(principal,id)`, `getJobEvidenceForPrincipal(principal,id)` only for later CQ05B/C specifically;
  - `renderAuthorizedPage(principal,title,active,html)` only after server-issued auth, using existing layout/escaping; do not hand out session/CSRF secrets.
- All implementations of these functions/closures remain server-owned; tenant is server-bound and CP results are post-filtered to authorized tenant when endpoint returns a broader set. Never accept tenant, role, credential, command, arbitrary method/path or arbitrary HTML from untrusted query/body as a privilege. No `any`, mutable full `AdminStore` / `CpClient` / `AdminRuntime` / `FastifyInstance` handles passed into registrars; avoid generic `fetch<T>(path,params)` escape hatch.
- CQ05A does **not** register/move GET routes. CQ05B/C later implement only their frozen specific read routes, using existing response/status, principal checks, escaping and auth semantics. Login, POST/CSRF, signed API transports and privileged mutations never migrate to read registrar by this proposal.

## Negative and security invariants
1. Unauthenticated GET page retains login redirection, unauthenticated API retains 401, insufficient role retains 403, bad session POST CSRF retains 403; no upstream CP call for denied request.
2. Viewer/operator/admin are all pinned to deployment-effective tenant; client body/query tenant injection cannot widen. `/api/v1/console/observations` remains 503 on unconfigured `effectiveTenant`, 403 on mismatch. No fallback to last successful tenant or default when policy requires explicit pin.
3. A typed read context cannot access `CpClient` mutation methods, user/password/token store, application signer or `AdminRuntime` mutating handles. Compile-time negative fixtures plus runtime direct-route denial tests cover both static and dynamic boundaries.
4. No moved route, altered method, content type, status, error JSON, HTML escaping, signed transport, session cookie flags or CSRF token shape in CQ05A. New registration/extraction belongs to later issues.
5. Future CQ07 independent permission exception **authenticated deployment admin only** for deployment-wide storage aggregate and unchanged report authorization. Do not smuggle this into generic read context or pre-approve through CQ05A.

## Independent R-ARCH-ADMIN checklist
- Read exact source/SHA, audit every former `server.ts` public export and its CLI/package-import consumers; compile cross-package. Compare route table before/after and test `packages/admin/test/admin.test.ts`, `v06-product-page.test.ts`, `v06-convergence.test.ts`, negative auth/session/tenant/CSRF fixtures at exact implementation HEAD.
- Review proposed capability shape and actual closure captures. Reject any silent caller-controlled tenant, arbitrary privileged context, role inference, CSRF extraction migration or auth bypass. Record boundary rejection evidence; architecture review must be independent of builder.
- Note the existing `/api/v1/summary` catches CP failure as empty `[]`; this is a current-source observation, **not authorization** to alter failure truth in CQ05A. Any desired semantics fix is a separate scoped decision.

**Proposed disposition:** `ARCH_DECISION=PROPOSED`; no security sign-off, no leaf READY, no implementation PASS, no role/route movement from this preparatory text.
