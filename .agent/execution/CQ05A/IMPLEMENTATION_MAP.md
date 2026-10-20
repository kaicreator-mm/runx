# CQ05A — pinned source reconnaissance and future implementation map

**Preparation source: `60c442f9cf4e897e16965ba867303ea2f1cae42c` (tree `5652f96bb818b8c36281856d7da48fbc2b1f5a28`), NOT_ADMITTED, no implementation.** Frozen Task Pack [CQ05A](https://github.com/kaicreator-mm/runx/blob/08d23d732db490fb3e9dd5682059803237be20ca/docs/implementation/v0.6.1/TASK-PACKS.md?plain=1#L80-L85) and [#566](https://github.com/kaicreator-mm/runx/issues/566) are authoritative. Blob identities below are the *read* anchors; at implementation re-read the full current source.

| Exact source at preparation base | Obligation / boundary |
|---|---|
| `packages/admin/src/server.ts (blob bd0606cdc475c27840bf1effc7c30c4cb36e727b)` | Move named AdminServerConfig/LocalNode/SelfTest/CI/NodeImage/Market/Probe/WebSSH/SSH/AdminRuntime declarations without changing exported public shape; old server.ts and index.ts still re-export. |
| `packages/admin/src/index.ts (blob 1f39290219e60f44b898816be06fd46d0742c6a7)` | Propose finite, type-safe injected read methods for CQ05B/05C only, with server-issued principal and server-bound tenant; never pass complete AdminStore, CpClient, AdminRuntime or request auth internals. |
| `packages/admin/src/cp-client.ts (blob 938740e39d3b9703e940e6619cd8245441373fae)` | Owner in server.ts keeps login/session/role/tenant/CSRF and mutation route registration; no route, HTTP method, status, JSON or HTML behavior may change in CQ05A. |
| `packages/admin/src/users.ts (blob 7e5221604456e0da83bbbca8f537d98bfe5a1d94)` | Retain application signing route owner and legacy mutating handlers; injected read context is not a cross-role authorizer or a data-source leak. |

## Owner/read/write direction
- `packages/admin/src/server.ts` currently owns `AdminServerConfigSchema`/infer type (around 122–139), `LocalNodeStatus`, `LocalNodeManager`, `SelfTestCheck/SelfTestFn`, `WoodpeckerSettingsSchema`, CI/Image/Market/Probe/SSH handles and `AdminRuntime` (146–349). Its exported `createAdminServer` begins around 461; `packages/admin/src/index.ts` uses `export * from "./server.ts"`. Preserve all original import paths and runtime schema object identities; do not just move types leaving schema values dangling.
- Auth authority remains *only* `server.ts`: `AdminStore` construction (470), `CpClient` (481), `authFrom` (516), `requireRole` (536), POST CSRF (551), `tenantFilter` (569), HTML `page`/escape (573), login/logout (594–632), all mutation registrations and signed application transport (2793–2823).
- Future `server-types.ts` is a type/value-only export surface; `routes/read-context.ts` defines a small **read-only type** with named methods bounded to concrete selected GET handlers. Suggested: `listJobsForPrincipal(principal, {state?})`, `listLeasesForPrincipal(principal)`, `getJobForPrincipal(principal,id)`, `getJobEvidenceForPrincipal(principal,id)`, `renderAuthorizedPage(principal,title,active,html)`. Server issues opaque non-constructible `principal` **only after requireRole**, clamps tenant before CP reads and filters results for in-memory lists; each route's required permission stays server-owned. For CQ05A, no GET handler may move yet: types and prospective owner-bound context only.
- `CpClient` currently has `listJobs({state?,tenant?})`, `getJob`, `getJobLogs`, `getJobEvidence`, `getJobArtifacts`, `listLeases`, `listPoolNodes`; do **not** inject the raw client. Avoid arbitrary generic `read<T>(method,path)`, arbitrary settings-store access, mutation-capable handles, `any` context, inferred roles and caller-supplied tenant IDs.


## Bounded negative obligations
- **T01 / public-api:** Compile every known package/CLI import of AdminServerConfigSchema, AdminRuntime and all exported interfaces from server.ts and @ecf/admin. Oracle: Public symbols remain available; exactly same runtime values and inferred types.
- **T02 / readonly:** Static fixture: read-context accepts only named readonly methods and opaque server-issued authorized principal. Oracle: No any / arbitrary CpClient/AdminStore/AdminRuntime injection; no role or tenant string from client input.
- **T03 / auth:** Run packages/admin/test/admin.test.ts GET/POST unauthenticated/roles/CSRF cases. Oracle: HTTP status, session and token semantics unchanged; unauthorized reads never use CP.
- **T04 / tenant:** Test principal pinned tenant against cross-tenant filter/query/body spoof attempts. Oracle: No viewer/operator/admin expansion; CP effective tenant checked where existing route requires.
- **T05 / routes:** Compare GET/POST method+URL+response snapshot list before/after CQ05A. Oracle: No route extraction/registration movement; mutation routes and signed transport untouched.
- **T06 / projection:** Run Admin v06 page and convergence/observation negative oracles. Oracle: No permission/qualification escalation due to type/context changes.
- **T07 / runtime:** Typecheck packages/admin and cross-package CLI consumers. Oracle: Same composition signature, no newly required runtime service or cyclic imports.

There is no implementation branch, local test execution, or validation evidence from this preparation artifact. Paths added here belong only to `.agent/execution/CQ05A/` until the controller admits a later work item.
