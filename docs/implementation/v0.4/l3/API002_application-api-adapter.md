# L3 — API002 Authenticated Application API Adapter (v0.4, #127)

Pack `v0.4-API002-35cbb997-E1` · base `version/v0.4.0@35cbb9970627f1bd2edda450aa9bd823b5241144` ·
dispatch `v0.4-API002-B1` · operator `zcode-kimi-bld-api002`.

## 1. Modules and boundaries

| Module | Concern |
|---|---|
| `packages/contracts/src/application-api.ts` | **S0, read-only.** Every DTO, `ApplicationPrincipal`, the assertion payload/envelope/verifier port, `admitAdminControlPlaneAssertion` (fail-closed), safe-error vocabulary, outcome helpers. Zero edits. |
| `packages/admin/src/application-api.ts` (new) | Admin half of the bound-Q1 channel: principal resolution from the EXISTING `authFrom` machinery (session cookie / Bearer api token), frozen `deriveApplicationTenant` with the audited admin cross-tenant selection (audit row written BEFORE the CP call, bound Q8), HMAC request-bound assertion signing, the invoke transport to the CP, and the additive S4 route registration entry `registerApplicationApiRoutes(app, deps, helpers)`. |
| `packages/admin/src/server.ts` (S4 slot, additive) | `AdminServerConfigSchema` + `applicationAssertionSecret`/`applicationAssertionKeyId` (env `ECF_APPLICATION_ASSERTION_SECRET` / `ECF_APPLICATION_ASSERTION_KEY_ID` in `main()`); one additive `registerApplicationApiRoutes(...)` block before `return { app, store, config }`. Zero legacy registration lines touched (UX001 owns the later router/menu refactor). |
| `packages/admin/src/index.ts` (additive) | `export * from "./application-api.ts"`. |
| `packages/control-plane/src/application-gateway.ts` (new) | CP verification boundary: `createHmacApplicationAssertionVerifier` (HMAC-SHA256 over the canonical payload, constant-time proof/key compare, single-use nonce store, fail-closed), `createApplicationGateway` (admission via `admitAdminControlPlaneAssertion` BEFORE any domain entry; `TrustedRuntimePrincipal` from the verified payload only), the internal route table, and `registerApplicationRoutes(api, gateway)` mirroring the `environmentAgents.registerRoutes` precedent (server.ts:222). Production composition of the services + verifier is a recorded WIR001 input (bound Q2-A). |

Not touched: `packages/contracts/**`, `packages/cli/**` (S5/WIR001), `pages.ts` (UX001),
`agent-gateway.ts` / `environment-agent-registry.ts` (agent-auth owners), `store/sqlite.ts`
(#196 lane), root manifests / lockfiles.

## 2. Assertion flow (API002-K1)

1. Admin route handler → existing `requireRole(min)` (401 unauthenticated / 403 rank / **403 per-session
   CSRF for session POSTs**) — all before any adapter or domain code.
2. `resolveApplicationPrincipal`: session user → subject kind `user`; Bearer api token → subject kind
   `machine` with the `resolveApiToken`-stored role+tenant (no third identity source exists).
3. Tenant derivation: frozen `deriveApplicationTenant` — non-admin tenant is the principal tenant under
   every carrier; admin cross-tenant only via `?tenant=&audit_reason=`, audited admin-side first
   (`audit_log` action `application.cross_tenant`), then the assertion carries the resulting effective
   tenant only (bound Q8; S0 payload stays CLOSED).
4. Assertion: `AdminControlPlaneAssertion {key_id, payload, proof}`; payload binds method, absolute path,
   sha256 of the exact forwarded body, tenant, role, `issued_at < expires_at` (120 s), a random single-use
   nonce and the route-derived `operation_key`. Proof = HMAC-SHA256 over the canonical (stableStringify)
   payload with the operator-configured shared secret.
5. Transport: one `POST /v1/application/invoke` envelope `{assertion, principal{tenant,role}, request{method,
   path, body}}`. The assertion is the ONLY authentication — the legacy static service token is never
   attached and never accepted as principal proof; agent tokens are never principal proof; `X-Tenant` /
   `X-Role` headers are never read anywhere.
6. CP gateway recomputes the expected binding from the forwarded facts and admits through the frozen
   `admitAdminControlPlaneAssertion` (binding → freshness `[issued_at, expires_at)` → verifier proof/nonce).
   Fail-closed: `verifier == undefined` ⇒ every route returns the typed `unavailable` outcome with ZERO
   domain calls (admin-side unconfigured secret also short-circuits to typed 503 before any network call).
7. Domain dispatch uses `TrustedRuntimePrincipal {tenant: payload.tenant, isAdmin: false}` — the application
   principal's ONLY cross-tenant authority is the audited selection carried as the payload tenant (bound
   Q8); domain-level platform-admin visibility is deliberately never derived from the HTTP surface.

## 3. Role / action / object → route matrix (K2/K3/K4)

| Route (admin surface) | Action | Method/CSRF | Visibility authority | Min role |
|---|---|---|---|---|
| `/api/v1/environments` | environment:list | GET | `EnvironmentService.list` (tenant-scoped, tombstones hidden) | viewer |
| `/api/v1/environments` | environment:create | POST | RT003 revision + ENV002 create (durable CREATE op) | operator |
| `/api/v1/environments/:envId` | environment:read | GET | `EnvironmentService.get` (not-visible == absent) | viewer |
| `/api/v1/environments/:envId/execute` | environment:execute | POST | ENV002 `claimOperation("EXECUTE")` admission | operator |
| `/api/v1/environments/:envId/executions[/:executionId][/logs]` | execution:read / log:read | GET | `EnvironmentService.listHistory` + per-execution lookup; logs via `StorageBackend.getBytes` | viewer |
| `/api/v1/environments/:envId/save` | environment:save | POST | CHK002 `CheckpointSaveService.claim` (durable SAVE op) | operator |
| `/api/v1/environments/:envId/release` | environment:release | POST | RES001 `ReleaseOrchestrationService.release` | operator |
| `/api/v1/environments/:envId/resume` | environment:resume | POST | RES002 `ResumeOrchestrationService.resume` (+ composition-provided worker identity; unconfigured ⇒ typed unavailable) | operator |
| `/api/v1/environments/:envId/delete` | environment:delete | POST | ENV002 `claimOperation("DELETE")` admission | operator |
| `/api/v1/environments/:envId/operations/:opId` | poll (environment:read) | GET | **environment-row-first (bound Q4)**: env visibility BEFORE the op row is read; `op.env_id` must equal the authorized env | viewer |
| `/api/v1/environments/:envId/checkpoint[/artifact]` | checkpoint:read / transient-evidence:read | GET | env visibility + `store.getCheckpoint` identity checks; signed URL only AFTER authz via `getSignedUrl(key, ≤300 s, "read")`, opaque `durable_ref`, response-only; non-OSS backend ⇒ typed unavailable (never a fabricated URL) | viewer |
| `/api/v1/builds` | build:create | POST | RT003 `requestBuild` with the payload tenant forced into `build.source.tenant` | operator |
| `/api/v1/builds/:operationId` | build:read | GET | store record tenant == payload tenant | viewer |
| `/api/v1/runtime-revisions/:revisionId[/evidence]` | runtime-revision:read / runtime-evidence:read | GET | `RuntimeRevisionService.getRevision` tenant scope | viewer |

Every foreign/guessed id of every kind returns the pinned
`{code: "not_visible", message: "resource not visible", operation_id: null}` (HTTP 404) — byte-identical to
absent for non-admins. Every mutation response is a frozen S0 shape: `ApplicationAcceptedOperation` while the
durable op is nonterminal, else the `ApplicationOperationPollResponse` of the durable op (an already-terminal
op can never be claimed as an acceptance — the S0 superRefine forbids it and the adapter reports the durable
truth in the poll shape instead). Domain failures keep the durable op FAILED/ambiguous and surface through
polling with sanitized safe errors (`saveOutcomePreservesReleaseTruth`, `applicationOutcomeFromOperation`).

Mutation acceptance details (K5): same idempotency key + same input observes the same durable op (ENV002
claim/observe, CHK002 observe-before-claim, RES001/RES002 content-derived op ids); same key + different
input conflicts before any effect.

## 4. Recorded implementation decisions (within F1 / bound adjudications)

- **Owner projection seam.** `ApplicationEnvironmentView` requires the full `RuntimeOwner` for environments
  with a live owner, but the public `Store` interface exposes no RuntimeOwner read (the
  `environment_runtime_owners` row is internal). The gateway takes an injected `ownerProjection` dep and
  returns the typed `unavailable` outcome for owned-environment views when it is unconfigured (fail-closed,
  never a fabricated owner). Supplying the public store read primitive + wiring is a **WIR001 input**
  (store DDL/reads are the store owners' surface; `sqlite.ts` was read-only for this lane).
- **`isAdmin: false` at the domain principal.** The audited-selection RESULT travels as the payload tenant
  (bound Q8). Deriving domain-level `isAdmin` from the assertion role would let an unaudited admin bypass
  per-object tenant checks (violating API002-P3 `missing_selection_forbidden`), so the gateway never does.
- **Resume worker identity.** `ResumeRequest.worker` is a composition-resolved identity (RES002 Q6/WIR001);
  the gateway exposes a `resumeWorker` dep and returns typed unavailable when unconfigured.
- **Nonce retention clock.** The verifier's single-use window is measured on the SAME clock the freshness
  admission uses (injected in tests, real clock in production); retention = assertion expiry + TTL, so a
  replay is rejected at least throughout every possible freshness window.
- **Response status mapping (admin).** `not_visible`→404 (indistinguishable from absent), `forbidden`→403,
  `unauthenticated`→401, `invalid`→400, `conflict`/`ambiguous`→409, `unavailable`→503; transport
  unreachable/malformed ⇒ typed 503. N6: unconfigured channel ⇒ every new route 503 typed-unavailable, legacy
  routes byte-identical.

## 5. Kernel / oracle → test mapping (§3c-B coverage table)

| Kernel / oracle | Code location | Tests |
|---|---|---|
| K1 assertion binding/nonce/expiry | `application-api.ts` signer; `application-gateway.ts` verifier + `admit` | CP: `DC-K1-binding-fields` ×6, tampered proof, unknown key_id, `DC-K1-expiry-boundary`, `DC-K1-nonce-replay`, fail-closed admission; P4 (real channel) |
| K1 fail-closed unconfigured (N6) | gateway `verifier == undefined`; admin transport unconfigured | CP `DC-K1-verifier-unconfigured` (zero domain calls); admin `N6` (503 typed, legacy identical) |
| K1 no agent/service-token principal proof | gateway (assertion-only route) | CP `DC-MN-no-agent-channel-reuse`; admin F3 (invoke rejects bare token) |
| K2 tenant invariance (N3/N4/P3) | admin `deriveApplicationTenant` + audit; gateway `trustedPrincipal` | admin `N4` (headers/body/query), `N3` (token ceiling), `P3` (audited cross-tenant + audit row); CP tenant-divergence + forged-carrier cases |
| K3 mutation role+CSRF (N1/N7) | admin `requireOperator`/`requireViewer` discipline | admin `N1` (7 mutating routes × session+token, zero CP calls), `N7` (missing/wrong CSRF, bearer exempt); CP viewer-mutation re-check |
| K4 per-object authz (N2) | gateway handlers over the owning domain authorities | CP `N2` (10 foreign/guessed kinds, pinned shape), env-row-first polling (store-call counter), foreign build/revision |
| K4 signed URLs (Q5) | gateway `handleCheckpointArtifact` | CP `DC-K4-signed-url-after-authz` (a/b/c); admin `DC-MN-signed-url-not-persistable` |
| K5 durable truth (F1/F2/P1) | S0 shapes + adapter response mapping | CP F1 (save fail via polling), release terminal via polling, F2 idempotency+conflict, `DC-K5-acceptance-truth`; admin `P1` (full lifecycle), `P2` (machine Bearer equivalence), `F2` |
| Legacy regression (F3) | — | admin `F3` + `DC-MN-legacy-surface-untouched`; existing admin (57) + CP (393) suites green |
| P4 real channel | two real HTTP listeners + real HMAC over the wire | `verify/v0.4-api002/run-20261005-b1/06-p4-topology.txt` (operator-session + machine-Bearer variants; pids/ports/secret provenance, never the value) |

Non-claims: route/poll tests never prove OSS signed delivery (dev/fs backends yield typed unavailable), real
provider effects, or UI behavior (VAL001/INT001/UX001 ownership). RES002 full resume-success oracles remain
RES002's own suite; API002 proves the resume route wiring + truthful typed-failure/success surfacing.

## 6. WIR001 inputs recorded (not API002 work)

1. Production composition: construct `EnvironmentService`/`RuntimeRevisionService`/`Release`/`Save`/`Resume`
   + the HMAC verifier from `ECF_APPLICATION_ASSERTION_SECRET` and call
   `registerApplicationRoutes(cp.api, createApplicationGateway(deps))` in `createControlPlane`
   (server.ts already anticipates `environmentService?`).
2. Public Store read primitive for the live `RuntimeOwner` + wire it as the gateway `ownerProjection`.
3. Resume worker identity resolver (`resumeWorker`) for real deployments.
4. Admin CLI env plumbing for `ECF_APPLICATION_ASSERTION_SECRET`/`_KEY_ID` (`commands/admin.ts`).

---

# Appendix — Context upload family (dispatch `v0.4-API002-CTX1`, #212)

S0 gap repair per the controller adjudication (#212 comment 6006947308): frozen W2-R1 §API002 lists
"builds/context upload" among the route families and PRD §4.7/journey 19 requires authorized context
upload, but the merged S0 had no upload DTO — `BuildSource` only referenced an already-uploaded
`context_ref`+`context_hash`. Authorized amendment: **additive S0 edit, zero deleted lines**.

## A.1 Amendment scope (additive only)

| Surface | Additive change |
|---|---|
| `packages/contracts/src/application-api.ts` (S0) | `ApplicationContextUploadRequestSchema` (opaque base64 context bytes bounded by `APPLICATION_CONTEXT_UPLOAD_MAX_BYTES` = 64 MiB, `dockerfile_path` = the existing RT001 `DockerfilePathSchema` reused verbatim via the frozen `BuildSource` field schemas, optional `source_revision`; strict — NO caller-chosen key/tenant/uploader field), `ApplicationContextUploadResponseSchema` (`{api_version, context_ref, context_hash, uploaded_by, dockerfile_path}`, `context_hash` pinned to lowercase sha256 hex), the `build:context-upload` action vocabulary entry + its `MUTATING_ACTIONS` registration, `applicationPrincipalSubjectRef`. Zero deleted lines (git numstat on C: additions only). |
| `packages/admin/src/application-api.ts` | `POST /api/v1/builds/context` registration (`requireOperator` first: 401/403-rank/403-CSRF all before adapter code), S0 pre-validation via `stripS0` (typed 400 with zero CP calls), and the transport envelope now carries `principal.subject` from the resolved `ApplicationPrincipal` so the CP can derive `uploaded_by`. |
| `packages/control-plane/src/application-gateway.ts` | Route-table entry `POST /api/v1/builds/context → build:context-upload`; `handleContextUpload` (admission → strict S0 parse → decode → decoded-length re-check → `buildContextObjectKey(tenant, sha256)` → `StorageBackend.put` + head + readback size/SHA-256 verification per CHK002 transport discipline); envelope `principal.subject` (nullish) and the per-route body bound (the 1 MiB envelope bound stays exact for every pre-existing route; only the upload route may carry up to `APPLICATION_CONTEXT_UPLOAD_MAX_B64_CHARS` + wrapper). |

## A.2 Upload flow (AC-CTX-1)

1. Admin route → `requireOperator` (session CSRF / Bearer discipline unchanged) → tenant derivation
   (`deriveApplicationTenant`; admin cross-tenant only via the audited selection, audit row first).
2. S0 strict pre-validation admin-side (typed 400 before any network call), then the signed
   request-bound assertion (`operation_key = build:context-upload`) over the exact body string.
3. CP gateway: assertion admission → viewer re-check (`build:context-upload` is a mutation) → strict
   S0 parse → base64 decode + decoded-length re-check → `context_hash = SHA-256(exact submitted bytes)`
   → `context_ref = build-contexts/tenants/<payload tenant>/sha256/<hash>/context.bin`
   (**CP-derived, content-addressed, tenant-scoped; the caller never chooses any part**).
4. `StorageBackend.put` (immutable completed put) then head + readback: observed size and SHA-256 must
   equal the submitted bytes exactly, else typed failure (`conflict` for divergence,
   `operation_failure` for put/readback non-completion, `unavailable` for unconfigured storage) —
   never a success without durable backing proof.
5. Response `{api_version, context_ref, context_hash, uploaded_by, dockerfile_path}` feeds
   `BuildSource` verbatim; `build:create` consumes it end-to-end (RT003 `requestBuild` with the
   payload tenant forced into `build.source.tenant`, unchanged).

## A.3 Recorded implementation decisions

- **`uploaded_by` derivation.** The frozen S0 assertion payload binds tenant/role but carries no
  subject identity, and the authorized amendment does not touch the payload schema. The resolved
  admin-side subject (existing `authFrom` machinery only — session user id or Bearer token name)
  rides the assertion-authenticated invoke channel as `principal.subject` (optional, nullish,
  never read from raw HTTP), and the CP derives `uploaded_by = applicationPrincipalSubjectRef(subject)`
  (`user:<id>` / `machine:token:<name>`). Tenant/role remain payload-bound authorities; the subject
  never widens any authorization decision. Absence fail-closes the upload route with typed
  `unavailable` — no anonymous uploads.
- **Idempotency is content addressing, not a key store.** Identical bytes + payload tenant ⇒ identical
  `context_ref` and a single object (re-put of the same content is byte-identical); different bytes ⇒
  different hash ⇒ different ref. `BuildSource.source_id`/`source_revision` stay caller-chosen at
  `build:create` time (RT001 semantics unchanged).
- **Size bound layering.** The 64 MiB bound is enforced (a) in the S0 schema via exact padded-base64
  length arithmetic (no decode allocation needed to reject), (b) admin-side pre-forward (typed 400,
  zero CP calls), (c) CP-side on the decoded byte length BEFORE any storage effect, and (d) by the
  invoke envelope body ceiling for the upload route only. Rejecting *before full body buffering*
  rides the deployment HTTP body limit (composition input below) — the JSON single-body transport
  style buffers by design ("stream or single body per existing transport style", adjudication).
- **Foreign-existence/leakage posture unchanged.** Upload has no per-object read (the object key is
  derived, never guessed-then-checked), forged carriers are rejected at the strict envelope/DTO, and
  every typed error body passes the N8 sensitive-text scan.

## A.4 Oracle → test mapping (AC coverage)

| Acceptance case | Tests |
|---|---|
| AC-CTX-1 route family + end-to-end | CP `application-gateway-context-upload.test.ts` (upload stores + verified readback; upload → `build:create` BuildSource verbatim, durable record source facts); admin `application-api-context-upload.test.ts` (operator session + CSRF, machine Bearer, idempotency through the real channel, end-to-end build) |
| AC-CTX-2 security negatives | CP: viewer forbidden (zero puts), forged secret/proof/key_id, envelope tenant divergence, unknown envelope carriers invalid, body-injected tenant/uploader rejected, malformed dockerfile_path typed-invalid, oversized typed-invalid before storage, subject-absent fail-closed, per-route transport bound, error-body safety. Admin: viewer 403 zero CP calls, session-no-CSRF 403 zero CP calls, S0 pre-validation typed 400 zero CP calls (dockerfile/base64/api_version/body carriers), headers never read, operator cross-tenant selection forbidden, N6 unconfigured 503, adapter-level oversized typed 400 with zero transport calls |
| AC-CTX-3 idempotency/fidelity | CP: same bytes+principal ⇒ same ref + one object; different bytes ⇒ different ref; payload-tenant scoping; corrupted readback (flipped byte, same size) ⇒ typed conflict; missing readback / failed put ⇒ typed operation_failure; unconfigured storage ⇒ typed unavailable |
| AC-CTX-4 S0 additive | `git diff --numstat` on C: `packages/contracts/src/application-api.ts` additions only, zero deletions; contracts `application-api-context-upload.test.ts` (9 oracles incl. the exact 64 MiB boundary pair and strict-DTO carrier rejection); pre-existing contracts suites unchanged |

Non-claims (upload family): no real OSS multipart/streaming upload proof (dev `mem`/`fs` backends
exercise the same `StorageBackend.put`+readback contract in tests; the OSS path is the storage
owner's surface); no proof that bodies above the admin deployment HTTP body limit reach the adapter
(that limit is composition-owned — see A.5); build execution itself is RT002/RT003 ownership (the
fake backend proves admission + fingerprint honesty only).

## A.5 Composition inputs recorded (not this lane)

1. Admin deployment body limit: `createAdminServer`'s Fastify instance keeps the platform default
   (1 MiB) JSON body limit; uploading contexts larger than that requires a raised/per-route
   `bodyLimit` at the composition layer (server.ts is outside this lane's write set). The typed
   64 MiB bound is enforced by the adapter/gateway regardless.
2. Production storage for `build-contexts/**` rides the already-composed `storage` dep
   (`composition.ts` wires `base.storage` into the gateway when configured); unconfigured stays
   typed `unavailable` (fail-closed, N6 discipline).

# Appendix B — Principal-subject binding (dispatch `v0.4-API002-SUBJ1`, #214)

Repair of the seam recorded in appendix A.3 and flagged as finding F1 in the PR #213 review
(comment 6007632390): `principal.subject` rode the admin→CP invoke channel OUTSIDE the
HMAC-covered `ApplicationAssertionPayload`, so an active on-path attacker could rewrite the
subject of an in-flight invoke and forge `BuildSource.uploaded_by`.

## B.1 Mechanism — HMAC input-domain extension, zero S0 schema change

The frozen `ApplicationAssertionPayloadSchema` is `.strict()`; it cannot carry a subject field
and the S0 amendment path was NOT needed. Instead the proof domain was extended (the dispatch's
preferred option):

```
proof = HMAC-SHA256(secret,
          applicationAssertionSigningInput(payload)   // canonical payload, unchanged
        + "\n"                                        // collision-free separator
        + applicationSubjectBindingInput(subject))    // canonical subject line, new
```

`applicationSubjectBindingInput` (mirrored byte-for-byte in `packages/admin/src/application-api.ts`
and `packages/control-plane/src/application-gateway.ts`):

- absent subject ⇒ the fixed line `application-assertion-subject-v1:null`
  (`APPLICATION_SUBJECT_BINDING_DOMAIN`);
- present subject ⇒ `stableStringify({credential_name, kind, subject_id, username})` with the
  nullish display fields normalized to `null` — every identity-bearing field is covered.

The `\n` separator cannot be smuggled through either component (stableStringify JSON-escapes
newlines inside strings; the domain tag carries none). Admin signer
(`signApplicationAssertion`) computes the proof over `principal.subject` — exactly the value the
transport then places in the envelope — and the gateway recomputes over the subject that
ACTUALLY arrives, so an added, removed or altered subject fails the proof check closed.

## B.2 Gateway enforcement — channel-wide, before domain entry

`admit()` wraps the configured verifier in a per-request adapter
(`assertionSubjectBoundVerifier`) that routes the frozen
`ApplicationAssertionVerifier.verify(assertion)` call made by
`admitAdminControlPlaneAssertion` through the HMAC verifier's `verifySubjectBound(assertion,
envelope.principal.subject ?? null)`:

- HMAC verifier (production composition): recomputes the proof over the arriving subject —
  binding is enforced for EVERY action, not just the upload family.
- A custom verifier that never adopted the subject-binding domain cannot cover a subject: an
  envelope carrying one is rejected fail-closed (`unauthenticated`); subject-less envelopes
  still delegate unchanged.
- `AdmittedRequest.subject` is therefore the proof-covered value, and
  `handleContextUpload` derives `uploaded_by` from it only.
- The handler-level absent-subject fail-close (`unavailable`, zero puts) is retained as defense
  in depth: a subject-less signature plus a subject-less envelope still cannot upload.

Compatibility: assertions signed with the pre-#214 two-argument proof (canonical absent line)
verify exactly as before for subject-less envelopes — the read-style flows and the composition
suite's mirror signer are unchanged.

## B.3 Oracle → test mapping (AC coverage)

| Acceptance case | Tests |
|---|---|
| AC-SUBJ-1 signer binds subject | admin `application-api-subject-binding.test.ts`: recorded transport envelopes prove `proof == applicationAssertionProof(secret, payload, resolvedSubject)` and `≠` every other coverage (session user + machine Bearer); canonical line mirrors the gateway helper byte-for-byte over the full subject matrix; CP `application-gateway-subject-binding.test.ts`: canonical stability/divergence + proof-domain divergence oracles |
| AC-SUBJ-2 (a) tampered/subject swapped | CP: five tamper shapes (swapped id, swapped kind, altered username, dropped username, machine swap) ⇒ typed `unauthenticated`, zero puts, zero domain calls; admin: real transport envelope replayed against the real loopback CP gateway with a swapped wire subject ⇒ `unauthenticated`, zero storage effects |
| AC-SUBJ-2 (b) absent subject | CP: subject stripped after signing ⇒ `unauthenticated` at admission; subject injected onto a subject-less signature ⇒ `unauthenticated`; pre-subject legacy shape (signed absent + wire absent) ⇒ handler fail-close `unavailable`, zero puts (unchanged); admin: wire-stripped replay ⇒ `unauthenticated` |
| AC-SUBJ-2 (c) no regression | all pre-existing suites green: CP application-gateway (28), application-gateway-context-upload (17, helper re-signed with the subject), composition (13); admin application-api (18), application-api-context-upload (13); full workspace typecheck + vitest |
| AC-SUBJ-2 (d) channel-wide | CP: `environment:list` READ with swapped subject ⇒ `unauthenticated`, zero `list` calls (identical envelope with the covered subject ⇒ 200); `build:create` MUTATION with swapped subject ⇒ `unauthenticated` before domain entry; admin: `environment:list` replay variant |

Non-claims (subject binding): the canonical helper remains a two-copy wire-format mirror (same
discipline as `applicationAssertionSigningInput`; cross-package equality is test-pinned, not
shared-module-enforced); the frozen `ApplicationAssertionVerifier.verify(assertion)` port is
unchanged — the per-request adapter is gateway-internal; on-path attacker models beyond
subject rewriting (full envelope replay with a stolen secret, transport compromise) remain
outside HMAC scope.
