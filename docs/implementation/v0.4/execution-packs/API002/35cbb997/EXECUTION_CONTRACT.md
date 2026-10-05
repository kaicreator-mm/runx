# API002 execution contract — Authenticated Application API Adapter

> **BOUND — authoritative state.** Bound by zcode-kimi-ctrl-runx-v04 (v0.4 Program Controller, Issue #195)
> as pack `v0.4-API002-35cbb997-E1` to `version/v0.4.0@35cbb9970627f1bd2edda450aa9bd823b5241144` (tree
> `f8072d8df5a3e0847088ada2ce9b3b3dbc377e85`); `PACK_CURRENT` for dispatch `v0.4-API002-B1`. Q1–Q8 resolved
> (CONTROLLER_ADJUDICATION #110 comment 5985651646). Any wording below describing this pack as a DRAFT, unbound,
> advisory, non-executable or `PACK_INVALID` describes the pre-binding preparation state and is superseded. The
> builder re-verifies every file:line anchor in IMPLEMENTATION_MAP against the bound base before editing; symbol
> mismatch => STOP with TASK_PACK_DEFECT. Provenance of the draft header:

**Issue** `#127`; `RISK=high`; `REVIEW_POLICY=required` + **mandatory security review focus** (authentication,
principal propagation, per-object authorization — W2-R1 line 20); `L3_REQUIRED=YES` (auth);
`AGENT_FREEDOM=F1_BOUNDED_IMPLEMENTATION`; `EXECUTOR=Strong-capable required for L3/principal propagation;
lower-cost may implement route mechanics against the bound pack` (W2-R1 §API002 header).

## 1. Required end state (per kernel)

Frozen semantic kernels (W2-R1 §API002, copied verbatim — the Builder names every test with its oracle ID):

- **API002-K1** — domain entry ⇒ CP-verified principal assertion bound to (method, path, body hash, nonce, expiry).
- **API002-K2** — tenant(effective) = tenant(principal) for non-admin, independent of request fields.
- **API002-K3** — mutate ⇒ role ∈ {operator, admin} ∧ object visible ∧ (session ⇒ CSRF valid).
- **API002-K4** — read(object) ⇒ visible(principal, object) for every object kind including logs/evidence/signed artifact.
- **API002-K5** — response(mutation) reports durable op state, never optimistic success.

**K1 end state.** The admin application routes resolve the caller through the EXISTING admin identity machinery —
`authFrom` (session cookie `ecf_session` or Bearer api token; `packages/admin/src/server.ts:465-483`,
`resolveApiToken` `packages/admin/src/users.ts:264-270`, `getSession` `users.ts:227-238`) — into the frozen
`ApplicationPrincipal` {subject: user|machine, role, tenant} (`packages/contracts/src/application-api.ts:125-151`).
Every domain-bound request is carried to CP by a SIGNED REQUEST-BOUND ASSERTION — `AdminControlPlaneAssertion`
{key_id, payload, proof} (`application-api.ts:307-314`) whose payload binds method, absolute path, body sha256,
tenant, role, issued_at/expires_at window, nonce and operation key (`:280-305`) — and the CP-side boundary module
verifies it via the frozen port `ApplicationAssertionVerifier` (`:337-339`) + `admitAdminControlPlaneAssertion`
(`:379-419`) BEFORE any domain service is touched. `admitAdminControlPlaneAssertion` fails closed with outcome
`unavailable` when the verifier is unconfigured (`:385-391`): the new routes MUST surface that failure and MUST NOT
fall back to the legacy `requireAdmin` service token (`packages/control-plane/src/api.ts:107-112`) or to
`X-Tenant`/`X-Role` headers or body/query tenant fields as authority. The bare CP service token remains what it is
today — the legacy Job/pool/lease/woodpecker/node-image route guard — and is never principal proof (W2-R1 §API002
Contract; L2 §9). Nonce acceptance is single-use (`ApplicationAssertionVerification.nonce_accepted`, `:333-339`);
expiry uses the frozen freshness predicate (`isApplicationAssertionFresh`, `:355-369`).

**K2 end state.** For non-admin principals the effective tenant is `principal.tenant` under every request shape:
`deriveApplicationTenant` (`application-api.ts:248-271`) rejects any divergent requested tenant with `forbidden`;
forged `X-Tenant`/`X-Role` headers are never read by any API002 code (nothing reads them at base — grep 0 hits — and
none may be introduced); body/query tenant fields map only through the frozen helper. Admin cross-tenant targeting
exists only as the explicit audited selection (`AdminCrossTenantSelection` `:187-193`, enforced at `:231-241` and
`:263-271`). The CP gateway derives its internal `TrustedRuntimePrincipal` {tenant, isAdmin}
(`packages/control-plane/src/runtime-revisions.ts:34-37`) ONLY from the verified assertion payload — never from the
raw HTTP request.

**K3 end state.** Every mutating route enforces, in order, before any effect: authenticated principal
(existing `requireRole` discipline, `server.ts:485-510`); role ∈ {operator, admin} via the frozen
`authorizeApplicationAction` viewer rule (`application-api.ts:211-242`); per-object visibility (K4 machinery);
and CSRF for session-authenticated mutations (existing per-session token check, `server.ts:501-507` — body `_csrf`
equals the session CSRF; Bearer/machine calls carry no CSRF requirement, unchanged existing semantics).
`isApplicationMutation` (`application-api.ts:173-185`) is the frozen mutation-action vocabulary.

**K4 end state.** Every read and mutation runs per-object authorization through the object's owning domain
authority: environments via `EnvironmentService.get/list` + `requireEnvironment` not-visible/tombstoned discipline
(`packages/control-plane/src/environments.ts:378-410`, `:785-801`); revisions/build ops via
`RuntimeRevisionService.getRevision/listRevisions` and the build-operation records' tenant
(`packages/control-plane/src/runtime-revisions.ts:624-631`, store records `store/sqlite.ts:621-628`); executions
and history via `EnvironmentService.listHistory` (`environments.ts:702-737`); checkpoints via
`getEnvironment().current_checkpoint_id` + `store.getCheckpoint` (`store/sqlite.ts:4011`) with the
`ApplicationCheckpointSummary` absent/current distinction (`application-api.ts:651-688`); logs/evidence as private
refs resolved only through their owning object (`EnvironmentExecution.stdout_ref/stderr_ref`,
`packages/contracts/src/environment.ts:252-254`; build `log_ref`/`provenance_ref`,
`runtime-revisions.ts:81-96`). Guessed or foreign IDs return the PINNED not-visible shape —
`notVisibleApplicationError` (`application-api.ts:532-534`, message literal `"resource not visible"`,
`operation_id: null`, schema-pinned at `:477-484`) — indistinguishable from absent for non-admin. Signed artifact
access is issued ONLY after the same check, through `StorageBackend.getSignedUrl(key, ttl, "read")`
(`packages/contracts/src/io.ts:82-86`), short-lived, response-only, never persisted
(`ApplicationTransientEvidenceAccess` `:1100-1115`; `DurablePrivateReferenceSchema` rejects URLs `:99-108`).

**K5 end state.** POST handlers return only the frozen nonterminal acceptance shapes —
`ApplicationAcceptedOperation` (`application-api.ts:815-856`, superRefine rejects terminal outcomes and
COMPLETED/FAILED phases at acceptance) or the execution-admission equivalent — and lifecycle truth is observed by
polling `ApplicationOperationPollResponse` (`:1033-1087`), whose outcome is derived by
`applicationOutcomeFromOperation` (`:579-601`) from the durable `EnvironmentOperation` phase; `ambiguous` is the
only permitted non-authoritative state (`:603-613`, `:1050-1070`) and can never override a terminal phase.
Failures surface truthful terminals (`API002-F1`); retries with the same idempotency key observe the same durable
op (`resolveApplicationIdempotency` `:1129-1134` over the domain's key→input authority; `API002-F2`).

## 2. Route family (draft F1 mapping — Controller confirms/adjusts at bind)

L2 §9 proposed grouping under `/api/v1/...`, implemented in the admin service over the CP domain services
(W2-R1 §API002 Contract; exact route strings are F1 choices inside the write set):

| Route (draft) | Action | Method/CSRF | Response DTO family |
|---|---|---|---|
| `/api/v1/builds` | build:create | POST, mutation | `ApplicationBuildCreateRequest` → `ApplicationAcceptedOperation`-shaped build op acceptance |
| `/api/v1/builds/:operationId` | build:read | GET | `ApplicationBuildStatusResponse` |
| `/api/v1/runtime-revisions/:revisionId` | runtime-revision:read | GET | `ApplicationRuntimeRevisionDetailResponse` |
| `/api/v1/runtime-revisions/:revisionId/evidence` | runtime-evidence:read | GET | private evidence refs (`ApplicationPrivateEvidence`) |
| `/api/v1/environments` | environment:list | GET | `ApplicationEnvironmentListResponse` |
| `/api/v1/environments` | environment:create | POST, mutation | `ApplicationAcceptedOperation` |
| `/api/v1/environments/:envId` | environment:read | GET | `ApplicationEnvironmentDetailResponse` |
| `/api/v1/environments/:envId/execute` | environment:execute | POST, mutation | execution admission (nonterminal) |
| `/api/v1/environments/:envId/executions` | execution:read | GET | `ApplicationExecutionHistoryResponse` |
| `/api/v1/environments/:envId/executions/:executionId` | execution:read | GET | `ApplicationExecutionResultResponse` |
| `/api/v1/environments/:envId/executions/:executionId/logs` | log:read | GET | `ApplicationExecutionLogResponse` |
| `/api/v1/environments/:envId/save` | environment:save | POST, mutation | `ApplicationAcceptedOperation` (action=save) |
| `/api/v1/environments/:envId/release` | environment:release | POST, mutation | `ApplicationAcceptedOperation` (action=save_then_release) |
| `/api/v1/environments/:envId/resume` | environment:resume | POST, mutation | `ApplicationAcceptedOperation` (action=resume_current) |
| `/api/v1/environments/:envId/delete` | environment:delete | POST, mutation | `ApplicationAcceptedOperation` (action=delete) |
| `/api/v1/environments/:envId/operations/:opId` | operation polling | GET | `ApplicationOperationPollResponse` |
| `/api/v1/environments/:envId/checkpoint` | checkpoint:read | GET | `ApplicationCheckpointSummaryResponse` |
| `/api/v1/environments/:envId/checkpoint/artifact` (draft) | transient-evidence:read | GET | `ApplicationTransientEvidenceAccess` (signed URL; Q5) |

Mutations are asynchronous with truthful polling; Save eligibility/conflict, Release-as-save-then-release,
Resume current-checkpoint success/failure distinctions and logical Delete/purge-pending truth follow PRD §4.8
through the frozen DTOs (`ApplicationLifecycleMutationRequest` `application-api.ts:930-982`;
`saveOutcomePreservesReleaseTruth` `:1148-1154`; `checkpointStatusPermitsResume` `:686-688`;
`environmentIsTombstoned`/`applicationActionAllowedAfterTombstone` `:1136-1147`).

## 3. Authority and dependency boundaries

- **API001 is the S0 contract authority — consumed, never edited.** Every DTO, the Principal/action/scope
  vocabulary, the assertion payload/verifier port, the safe-error vocabulary and the outcome helpers live in
  `packages/contracts/src/application-api.ts` (merged @ff843e2, bound pack
  `docs/implementation/v0.4/execution-packs/API001/855850e1/`). Any needed contract change routes as
  `TASK_PACK_DEFECT`/contract amendment to the Controller (W1-R1 S0) — never a local edit.
- **Domain logic stays with core owners.** RT003 (`runtime-revisions.ts`), ENV002/ENV003 (`environments.ts`,
  `environment-agent-registry.ts`), CHK002 (`checkpoint-save.ts`), RES001 (`release-orchestration.ts`, merged
  @0fd7230a), RES002 (`resume-orchestration.ts`, PENDING) are consumed through their public service surfaces.
  API002 adds no lifecycle state, no admission rule, no store write, no capture/restore/orchestration internals.
- **Agent authentication stays separate.** The agent gateway (`agent-gateway.ts:137-141`) and the Environment
  agent registry routes (`environment-agent-registry.ts:390-397`) keep their own Bearer agent-token
  authentication + ENV003 exact owner/op fencing. API002 never reuses, relaxes or extends agent credentials as
  principal proof (W2-R1: "Agent result endpoints keep separate agent authentication + ENV003 fencing").
- **Existing admin identity machinery is the ONLY principal source.** Sessions (`users.ts:219-238`) and API
  tokens (`users.ts:246-270`) resolve to role+tenant; machine credentials inherit role+tenant (PRD §3.2) through
  the same resolution (`authFrom` synthetic token user, `server.ts:465-477`). No new user store, role source,
  tenant source, operation store or object-visibility authority is created (W2-R1 forbidden: "new IAM";
  ARCHITECTURE_CONTRADICTION class — see MANIFEST Q1 interpretation note).
- **Legacy routes unchanged.** The existing admin HTML/JSON routes (`server.ts:541-2528`) and the CP Job API
  (`api.ts:116-298`) keep their exact current contracts and auth semantics (`API002-F3`; the legacy CP
  `requireAdmin` stays open-when-unconfigured exactly as today — the fail-closed rule is for NEW routes only,
  `API002-N6`). New capability is never exposed through an unauthenticated legacy route.
- **No UI, no S5, no CLI.** `pages.ts` untouched (UX001); root manifests/lockfile/CLI composition untouched
  (WIR001). The `compose.ts`/`commands/admin.ts` composition gaps are recorded WIR001 inputs (MANIFEST Q2/Q3).
- **S4 first holder.** API002 registers its routes additively in the admin server without restructuring existing
  registrations; UX001 later owns the shared UI router/menu.

## 4. §3c/§3d applicability

DISPATCH-PROTOCOL-v0.4 §3c applies in full: every kernel/must-not is enforced at an exported surface (frozen S0
schemas/types + the new modules' constructors), and TEST_MATRIX.yaml carries direct-construction adversarial
negatives (DC-*) plus must-not cases (MN-*) for each; the Builder's report contains the §3c-B coverage table;
the Controller runs the §3c-D pre-review gate. §3d applies: P0/P1 (or explicitly-marked blocking P2) block merge;
delta re-review from R2; round cap 2; pack/manifest defects are Controller-fixed, never review rounds.

## 5. Real integration (API002-P4)

`API002-P4` is the real admin↔CP authenticated-channel tuple (W2-R1 "Real integration"). Local multi-process is
acceptable and the topology must be recorded (MANIFEST `real_integration_profile` + Q7): two real HTTP listeners
(admin + CP api) on loopback, real signed assertion over the wire, verification enforced before domain entry,
operator-session and machine-Bearer variants, secret supplied by operator configuration (value never recorded).
An in-process `fetchImpl` swap alone is not the P4 tuple unless the Controller explicitly accepts and records the
downgrade at bind.

## 6. Validation gates after Controller binding

Run on the final exact code commit C in the separately dispatched Local Validator stage:

```text
pnpm install --frozen-lockfile
pnpm --filter @ecf/admin test        # or the vitest project filter for admin
pnpm --filter @ecf/control-plane test
pnpm typecheck
pnpm test
```

Commit public-safe exact-head evidence under `verify/v0.4-api002/<run-id>/` (raw `.txt` + `SHA256SUMS`): head/tree,
base, host/OS/Node/pnpm/git identity, command exits/test counts, P4 topology record, sanitised results, explicit
non-claims (e.g. dev fs/mem backends cannot sign URLs — typed-unavailable outcomes are the expected dev behavior,
not a PASS of OSS signed delivery). Route/poll tests never prove OSS signing, real provider effects or UI behavior
(VAL001/INT001/UX001 ownership).

## 7. Stop conditions

Stop and route to the Controller (`EXECUTION_PACK_INVALID` / `TASK_PACK_DEFECT` / `ARCHITECTURE_CONTRADICTION`,
#110 with a copy on #127) without weakening an oracle or widening scope if:

- `RES002@PENDING_MERGE` is still unreplaced, or any Q1..Q8 is unresolved at Builder claim time;
- any `PENDING_CONTROLLER_BIND` / `PENDING` manifest field remains at claim time;
- any declared `material_paths` changed after binding without an explicit impact/rebind decision;
- any RES002-surface or store anchor no longer matches the merged tree (symbol-level identity is the anchor of
  record; mismatch ⇒ STOP, never a fuzzy re-anchor);
- implementing the frozen behavior would require a new IAM store, a new role or a third credential kind beyond
  session + api-token + the internal-channel credential interpreted in bound Q1 (ARCHITECTURE_CONTRADICTION);
- an S0 contract change appears necessary (route to contract amendment; never edit `application-api.ts`);
- a required edit falls outside `allowed_write_set` (including CLI composition, pages.ts, agent auth modules);
- an exact public/security semantic choice cannot be derived within F1 from the frozen authorities;
- required local gates cannot run after execution starts — report BLOCKED with command/exit/raw evidence.

## 8. Review and completion

After separately authorized Builder implementation and Local Validator evidence, one focused PR targets
`version/v0.4.0`. A fresh independent exact-SHA Strong-capable reviewer performs the MANDATORY SECURITY REVIEW
(REVIEW_CHECKLIST.md sections C–F are the security core: assertion binding/nonce/expiry, fail-closed
configuration, per-object authorization on every kind, CSRF, error/URL leakage) plus the full W2-R1 oracle set.
Review PASS is API002 concern evidence only — not WIR001/UX001/UX002/INT001/VAL001 or Release PASS. The bound
pack's L3 `docs/implementation/v0.4/l3/API002_application-api-adapter.md` maps the role/action/object matrix to
routes, the assertion flow to code, and every kernel/oracle to its test.
