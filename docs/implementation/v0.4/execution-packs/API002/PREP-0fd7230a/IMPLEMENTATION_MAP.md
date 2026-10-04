# API002 implementation map — DRAFT / NOT BOUND (analysis base 0fd7230a)

> **DRAFT / NOT BOUND.** All anchors below were read at the analysis base
> `version/v0.4.0@0fd7230a9c3abccb044cd53cbe780adf4ad264a9` (tree `09ed0b0d578e79a66a96a43bd1ad5589281757bb`).
> The Controller re-verifies every anchor at bind against the live integration tree; symbol-level identity is
> the anchor of record, never line numbers alone. RES002-surface anchors are marked **RES002@PENDING_MERGE**.
> This map is preparation analysis, not Builder authorization.

## 1. Proposed owned files (all names inside the write set may vary at bind)

| Path | Action | Purpose |
|---|---|---|
| `packages/admin/src/application-api.ts` | create | Admin application route family: principal resolution (session/Bearer → `ApplicationPrincipal`), per-route role/action/object checks, CSRF discipline, assertion signing + CP transport, safe-error mapping, route registration entry (e.g. `registerApplicationApiRoutes(app, deps)`) |
| `packages/admin/src/application-api/**` | optional split | Same concern only |
| `packages/admin/src/server.ts` | S4 slot, additive | Registration call near the end of `createAdminServer` + additive `AdminServerConfigSchema` fields (assertion channel config) + `main()` env mapping; **zero deleted legacy lines** |
| `packages/admin/src/index.ts` | additive export(s) | Export the new module(s) (current file is 4 re-export lines) |
| `packages/admin/test/application-api*.test.ts` | create | Route-level P/N/F oracles keyed to TEST_MATRIX |
| `packages/admin/test/fixtures/api002/**` | optional | Public-safe fixtures; no credentials/signed URLs |
| `packages/control-plane/src/application-gateway.ts` | create | CP principal-verification boundary module: implements `ApplicationAssertionVerifier` (signature/nonce/expiry over the configured channel credential), admits assertions via `admitAdminControlPlaneAssertion`, derives `TrustedRuntimePrincipal` from the verified payload ONLY, registers application endpoints (e.g. `registerApplicationRoutes(api, deps)`) mirroring the `environmentAgents.registerRoutes` precedent, invokes domain services post-verification |
| `packages/control-plane/src/application-gateway/**` | optional split | Same concern only |
| `packages/control-plane/test/application-gateway*.test.ts` | create | Verification-boundary oracles (N5/N6, DC-K1-*) |
| `docs/implementation/v0.4/l3/API002_application-api-adapter.md` | create | Focused L3: role/action/object→route matrix, assertion flow, kernel/oracle mapping |
| `verify/v0.4-api002/**` | evidence only | Local Validator raw `.txt` + `SHA256SUMS`, P4 topology record |

Not writable: `packages/contracts/**` (S0), `pages.ts` (UX001), `packages/cli/**` (S5/WIR001),
`agent-gateway.ts`/`environment-agent-registry.ts` (agent auth owners), store/schema (ENV002/RT003/CHK002/RES001/RES002
owners), root manifests.

## 2. Admin-side exact base anchors (0fd7230a)

- `packages/admin/src/server.ts`
  - `:107-116` `AdminServerConfigSchema` — additive config fields land here (`controlPlaneUrl` :111 and
    `controlPlaneAdminToken` :112 are the existing CP channel knobs; the assertion channel credential is a NEW
    additive field per bound Q1).
  - `:443` `const cp = new CpClient(config.controlPlaneUrl, { adminToken: config.controlPlaneAdminToken })` — the
    existing static-service-token channel (contrast: not principal proof).
  - `:465-483` `authFrom(req)` — Bearer branch :466-477 (`resolveApiToken` → synthetic user
    `{id:-1, username:"token:<name>", role, tenant}`, `csrf:""`, `via:"token"`); session branch :478-482
    (cookie `ecf_session` → `getSession` → `{user, csrf, via:"session"}`).
  - `:485-510` `requireRole(min)` — 401 unauthenticated (:488-494), 403 rank gate via `ROLE_RANK`
    (:333 `viewer:0, operator:1, admin:2`; check :496-499), **CSRF check :501-507** (session + POST ⇒
    `body["_csrf"] === auth.csrf` else 403 "bad csrf token").
  - `:516-518` `tenantFilter(auth)` — `admin ? undefined : auth.user.tenant` (existing cross-tenant posture).
  - `:535-537` `audit(auth, action, target, detail)` → `store.addAudit` (admin-side audit machinery; bound Q8).
  - `:541-2528` all existing routes registered inline in `createAdminServer` (no router object) — the S4
    registration region; new routes register additively before `:2530 return { app, store, config }`.
  - `~:2532-2541` `main()` env mapping (`ECF_ADMIN_TOKEN`/`ECF_CP_ADMIN_TOKEN` precedent for the new channel env).
- `packages/admin/src/users.ts`
  - `:11-12` `ADMIN_ROLES = ["admin","operator","viewer"]`; `:14-21` `AdminUser {id, username, role, tenant, ...}`.
  - `:219-225` `createSession` (random 256-bit token + per-session CSRF + 8h TTL); `:227-238` `getSession`
    (expiry + disabled checks → `{user, csrf}`).
  - `:246-253` `createApiToken` (plaintext shown once; SHA-256 hash stored); `:264-270` `resolveApiToken` →
    `{role, tenant, name}` or undefined (machine credential role+tenant inheritance — PRD §3.2).
  - `:39-46` `AuditEntry`; `:204-208` `addAudit`; `:211-215` `listAudit` (audit surfaces for P3).
- `packages/admin/src/cp-client.ts` — `:20-103` `CpClient`; `:33-57` `call()` with static
  `authorization: Bearer ${adminToken}` (:40). Read-only reference: the new application transport (assertion
  per request) is a separate module concern; whether to extend CpClient or add a sibling client is an F1 choice
  (CpClient is exported public API — `index.ts:2` — so signature-preserving extension only).
- `packages/admin/src/index.ts:1-4` — `export * from "./users.ts" | "./cp-client.ts" | "./pages.ts" | "./server.ts"`.
- `packages/admin/src/pages.ts` — read-only, UX001 territory; no UI pages in API002.
- `packages/admin/test/admin.test.ts` — existing suite; must stay green (F3).
- `packages/cli/src/commands/admin.ts:79-80, :152-158` and `packages/cli/src/compose.ts:255-276` — read-only
  WIR001 inputs (env plumbing + composition gaps; MANIFEST Q2/Q3).

## 3. CP-side exact base anchors (0fd7230a)

- `packages/control-plane/src/server.ts`
  - `:39-57` `ControlPlaneDeps` — `:53-54` `environmentService?: EnvironmentService` ("ENV003 internal lifecycle
    authority; API002/WIR001 may supply it later" — the production composition gap; bound Q2).
  - `:103` `createControlPlane`; `:213` `const api = createApi({...})`; `:214-222`
    `environmentAgents?.registerRoutes(api, (authorization) => gateway.authenticate(authorization))` — the
    post-hoc route-registration precedent the application gateway mirrors.
- `packages/control-plane/src/api.ts`
  - `:50-61` `STATUS_BY_CODE` + `EcfError` mapping (validation 400 / not_found 404 / conflict 409 / unauthorized 401).
  - `:82-298` `createApi(deps)` — all CP routes; `:107-112` `requireAdmin` (exact `Bearer ${config.adminToken}`
    compare; **open when `config.adminToken` unset** — the legacy asymmetry behind N6/F3).
  - `:116` `/v1/health`; `:123-171` Job API; `:262-295` agent protocol (each `gateway.authenticate(...)`).
- `packages/control-plane/src/environments.ts`
  - `:168` `class EnvironmentService`; `:198` `create(principal, revisionId, workspaceContract, compute, network,
    requestKey, elastic?)`; `:378` `get`; `:391` `list`; `:412` `claimOperation(principal, envId, kind, requestKey,
    inputHash, expectedStateVersion)`; `:530` `advancePhase(principal, fence)`; `:546` `completeOperation(principal,
    fence, phase, result?)`; `:567` `commitReady(...)`; `:632` `admitExecution(...)`; `:679` `recordExecutionOutcome(...)`;
    `:702` `listHistory(principal, envId, limit=100)` → `{operations, executions}`; `:739` `finalizeDelete(principal,
    fence, closure, purgeStatus)`; `:771` `reconstructNonTerminalOperations(principal)`; `:785-801`
    `requireEnvironment` (not_found / not_visible / tombstoned discipline).
- `packages/control-plane/src/release-orchestration.ts` (RES001, merged @0fd7230a)
  - `:185` `class ReleaseOrchestrationService`; `:113-120` `ReleaseOrchestrationDeps {store, registry,
    environments, allocator, now?, limits?}`; `:122-130` `ReleaseRequest {principal, tenant, env_id, request_key,
    input, expected_generation, expected_state_version}`; `:132-143` `ReleaseOutcome` (released | save_failed |
    ambiguous | not_owner | observe_existing); `:222` `release(request)` (observe-before-claim :227-232).
- `packages/control-plane/src/checkpoint-save.ts`
  - `:168` `class CheckpointSaveService`; `:210` `claim`; `:271` `complete`; `:297` `fail`; `:319` `observe`;
  - `:47` `checkpointSaveStoragePrefix` (op-scoped tenant keys; relevant to private-evidence ref shapes).
- `packages/control-plane/src/runtime-revisions.ts`
  - `:34-37` `TrustedRuntimePrincipal {tenant, isAdmin}` — the CP-internal principal the gateway derives from the
    verified assertion payload.
  - `:225` `class RuntimeRevisionService`; `:246` `requestBuild`; `:555` `registerPrebuilt`; `:624` `getRevision(
    principal, revisionId)`; `:631` `listRevisions(principal)`; `:635-645` projections; `:690`
    `reconstructNonTerminalOperations(principal)`.
- `packages/control-plane/src/store/sqlite.ts`
  - `:3182` `getEnvironment`; `:3187` `listEnvironments(tenant, limit)`; `:3198` `getEnvironmentOperation(opId)`;
    `:3204` `getEnvironmentOperationToken(opId)`; `:4011` `getCheckpoint(checkpointId)`; `:4480`
    `listNonTerminalEnvironmentOperations(tenant?)` (0fd7230a numbers — differ from the 690b0ff7 numbers cited in
    the RES002 pack; CHK002-UTF8/RES001 merges shifted lines).
- `packages/control-plane/src/config.ts:125-126` — `adminToken` (service token; additive assertion-channel config
  lands in the same schema per bound Q1).
- `packages/control-plane/src/agent-gateway.ts:137-141` — `authenticate(header)` via
  `verifyAgentToken(..., config.agentSecret)` (agent channel — separate, never reused).
- `packages/control-plane/src/environment-agent-registry.ts:390-397` — `registerRoutes(app, authenticate)` agent
  poll/result endpoints (fencing discipline untouched).
- `packages/storage/*` via `packages/contracts/src/io.ts:74-87` — `StorageBackend.getSignedUrl(key, ttlSeconds,
  mode)`; OSS-only (`packages/storage/src/fs.ts:15-16`, `packages/storage/src/mem.ts:6`); the CP process owns the
  backend (`server.ts` `deps.storage`) — signed-URL issuance point per bound Q5.

## 4. S0 contract anchors (read-only authority)

`packages/contracts/src/application-api.ts` (`APPLICATION_API_CONTRACT_VERSION = "0.4.0-api001-r1"` :41):

- Principal/authorization: `ApplicationPrincipalSchema` :143-151; `ApplicationActionSchema` :153-171;
  `isApplicationMutation` :173-185; `AdminCrossTenantSelectionSchema` :187-193; `ApplicationObjectScopeSchema`
  :195-205; `authorizeApplicationAction` :211-242; `deriveApplicationTenant` :248-271.
- Assertion: `ApplicationAssertionPayloadSchema` :280-305; `AdminControlPlaneAssertionSchema` :307-314;
  `ApplicationAssertionExpectedBindingSchema` :316-331; `ApplicationAssertionVerifier` port :337-339;
  `assertionMatchesApplicationBinding` :341-353; `isApplicationAssertionFresh` :355-369;
  `admitAdminControlPlaneAssertion` (fail-closed) :379-419.
- Safe errors/outcomes: `ApplicationErrorCodeSchema` :425-436; `PUBLIC_SENSITIVE_PATTERN`/`isSafeApplicationPublicText`
  :438-443; `NotVisibleApplicationErrorSchema` :477-484; `safeApplicationError` :510-530;
  `notVisibleApplicationError` :532-534; `ApplicationOperationOutcomeSchema` :545-577;
  `applicationOutcomeFromOperation` :579-601; `ambiguousApplicationOutcome` :603-613.
- DTO families: build :621-649; checkpoint summary :651-688 (+`checkpointStatusPermitsResume`); environment
  view/list/detail/create :690-801; execute :803-813; accepted operation :815-856; execution history/log/result
  :858-928; lifecycle mutations :930-982; operation poll :1033-1087; checkpoint summary response :1089-1098;
  transient evidence access :1100-1115.
- Helpers: `admitApplicationEnvironmentOperation` :1121; `resolveApplicationIdempotency` :1129;
  `environmentIsTombstoned` :1136; `applicationActionAllowedAfterTombstone` :1142;
  `saveOutcomePreservesReleaseTruth` :1148. Private refs: `DurablePrivateReferenceSchema` :99-108;
  `ApplicationPrivateEvidenceSchema` :110-116.
- HMAC precedent (agents only): `packages/contracts/src/agent.ts:173-191`
  `signAgentToken`/`verifyAgentToken` (createHmac sha256 + timingSafeEqual).
- Execution record shape: `packages/contracts/src/environment.ts:240-257` (`EnvironmentExecution` with
  `stdout_ref`/`stderr_ref` private output refs :252-254).

## 5. PENDING anchors — RES002@PENDING_MERGE

- `packages/control-plane/src/resume-orchestration.ts` — does NOT exist at 0fd7230a; the in-flight branch
  `origin/task/v0.4-RES002-resume-orchestration` (tip d28cd20) carries only the bound pack
  `docs/implementation/v0.4/execution-packs/RES002/0fd7230a/`. Read the resume entry from the bound RES002
  EXECUTION_CONTRACT: protocol `RELEASED → RESUMING [fresh owner gen N+1] → prepare/materialize → restore →
  READY`, pre-claim `NO_VALID_CHECKPOINT` typed failure (adjudicated Q1-A), failure restores RELEASED; module
  name per RES002 write set `packages/control-plane/src/resume-orchestration.ts`. API002's resume route consumes
  this entry exactly as the release route consumes `ReleaseOrchestrationService.release`. **Re-anchor symbol-level
  at bind after the RES002 merge; never from this draft.**
- Downstream WIR001 inputs recorded (not API002 work): `compose.ts:269-276` passes no `environmentService` to
  `createControlPlane` (so `cp.environmentAgents` is null in production composition today); `commands/admin.ts`
  carries no assertion-channel env plumbing. API002's P4/test topology constructs real service instances itself.

## 6. Binding-time re-read checklist (Controller)

1. Replace `RES002@PENDING_MERGE` with the exact merge SHA; re-read the merged `resume-orchestration.ts` surface.
2. Re-read the live integration SHA/tree; fill `base_sha`/`base_tree`/`branch`/`manifest_sha`; set readiness.
3. Adjudicate Q1..Q8 on #110 (Q1 includes the channel-credential vs new-IAM interpretation record).
4. Re-verify every §2–§5 anchor at the bind tree (store line numbers are 0fd7230a-specific).
5. Confirm the route table (§2 of EXECUTION_CONTRACT) and the P4 topology (Q7) as bound.
6. Verify S4 is still un-held (UX001/UX002 not merged) and the registration region is unchanged.
7. Only then emit the Builder dispatch. This analysis dispatch does not do step 7.
