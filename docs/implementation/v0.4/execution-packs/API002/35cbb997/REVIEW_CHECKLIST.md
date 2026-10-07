# API002 review checklist — PREP draft (security review focus)

> **DRAFT / NOT BOUND.** Mechanically check this list only after Controller binding (Q1..Q8 adjudicated on #110,
> `RES002@PENDING_MERGE` replaced with the exact merge SHA, anchors re-verified at the live integration base).
> Any unchecked item means `REVIEW_PASS` is forbidden. This review is the W2-R1 MANDATORY SECURITY REVIEW focus
> (authentication, principal propagation, per-object authorization) — sections C–F are the security core. Items
> citing RES002 surfaces are checked against the **merged** RES002 tree, never this draft's branch snapshot.

## A. Authority / binding

- [ ] Exact Task Pack ref is `b418ca97edda627557426fefdc7db75162f69424:.../WAVE2-R1.md#api002--authenticated-application-api-adapter`, blob `2a55c8fc7c62051f5d8cf5f3348d5475950f9e42`; W1-R1 common rules normative (S0–S5; S4 order API002→UX001→UX002; S5 WIR001-only).
- [ ] `RES002@PENDING_MERGE` is gone; the exact 40-hex merge SHA is bound and matches integration history; API001@ff843e2, RT003@23b62f2d, ENV003@b95c830e, CHK002@690b0ff7, CHK003@31cdf27 (+SEC1) still match.
- [ ] Exact `base_sha/base_tree` equal the live integration identity used to cut the task branch; `manifest_sha` filled; readiness no longer DRAFT_NOT_BOUND.
- [ ] Controller explicitly adjudicated Q1 (channel build + credential interpretation), Q2 (CP seam + WIR001 handoff), Q3 (S4 mechanics + config plumbing), Q4 (polling route + not-visible-first), Q5 (signed-URL point/TTL/dev behavior), Q6 (build family surface), Q7 (P4 topology), Q8 (audit location); EXECUTION_CONTRACT, IMPLEMENTATION_MAP and TEST_MATRIX are mutually consistent with the adjudications.
- [ ] L3 `docs/implementation/v0.4/l3/API002_application-api-adapter.md` exists: role/action/object→route matrix, assertion flow, kernel/oracle→test mapping.

## B. Write-set / edit discipline

- [ ] Diff contains only the bound allowed-write-set paths.
- [ ] `packages/contracts/**` unchanged (S0); `pages.ts` unchanged (UX001); `packages/cli/**` and root manifests unchanged (WIR001/S5); `agent-gateway.ts`/`environment-agent-registry.ts` unchanged (agent-auth owners); no Store DDL (`store/schema.ts` untouched).
- [ ] `git diff --numstat` proof: `server.ts` (admin) shows zero deleted lines outside the additive registration/config block; legacy route registrations not reordered.
- [ ] No new package/dependency (node:crypto is built-in); no lockfile change.

## C. SECURITY — authentication & principal propagation (K1/K2)

- [ ] Principal resolution uses ONLY the existing admin machinery: session cookie `ecf_session` → `getSession` (users.ts:227-238) or Bearer → `resolveApiToken` (users.ts:264-270); no third identity source; machine subject kind = machine with inherited role+tenant (PRD §3.2/§3.3).
- [ ] Every domain-bound request carries an `AdminControlPlaneAssertion` bound to method, absolute path, body sha256, tenant, role, issued_at/expires_at, nonce, operation_key (application-api.ts:280-305); the signer never lets a caller-supplied field determine tenant/role (K2).
- [ ] CP verification happens BEFORE domain entry through `ApplicationAssertionVerifier` + `admitAdminControlPlaneAssertion` (application-api.ts:337-339, :379-419); `TrustedRuntimePrincipal` (runtime-revisions.ts:34-37) is derived ONLY from the verified payload.
- [ ] Binding enforcement: every binding-field divergence (method/path/body-hash/tenant/role/operation-key) rejected before verifier/nonce consultation (`API002-DC-K1-binding-fields`); body hash actually covers the sent body (not a constant).
- [ ] Expiry window `issued_at <= now < expires_at` with boundary forms tested; expired ⇒ unauthenticated (`API002-DC-K1-expiry-boundary`).
- [ ] Nonce is single-use: replay rejected (`API002-DC-K1-nonce-replay`); nonce store failure behaves fail-closed, never fail-open.
- [ ] Replay protection, proof verification and key identity (`key_id`) use constant-time comparisons where applicable (HMAC precedent agent.ts:173-191).
- [ ] Channel credential is exactly the bound-Q1 interpretation (operator-configured shared secret / key registry by `key_id`); NO new IAM store, role, or credential kind; any drift toward one is ARCHITECTURE_CONTRADICTION routing, not a local workaround (`API002-DC-MN-no-new-iam`).
- [ ] Fail-closed: verifier unconfigured ⇒ every new route typed-unavailable with zero domain calls (`API002-N6`, `API002-DC-K1-verifier-unconfigured`); no fallback to the legacy service token, `X-Tenant`/`X-Role` headers, or body/query tenant.
- [ ] The bare CP service token (`requireAdmin`, api.ts:107-112) is never accepted as principal proof on new routes; agent tokens (agent-gateway.ts:137-141) are never accepted as principal proof (`API002-DC-MN-no-agent-channel-reuse`).

## D. SECURITY — per-object authorization (K3/K4)

- [ ] Every route maps to exactly one `ApplicationAction`; viewer mutation denied on all of MUTATING_ACTIONS (`API002-N1`, `API002-DC-K3-viewer-mutation-matrix`).
- [ ] Effective tenant for non-admin = principal.tenant under every carrier; divergence forbidden via `deriveApplicationTenant` (`API002-N4`, `API002-DC-K2-tenant-invariance`).
- [ ] Per-object visibility enforced on EVERY kind — environment, execution history/result, execution logs, checkpoint summary, runtime revision, build op/evidence, signed artifact — using the owning domain authority (requireEnvironment discipline environments.ts:785-801; getRevision/listRevisions runtime-revisions.ts:624-631; listHistory :702-737; getCheckpoint sqlite.ts:4011) (`API002-N2`, `API002-DC-K4-notvisible-shape`).
- [ ] Polling route establishes environment visibility BEFORE reading the op row; op.env_id must equal the authorized env (`API002-DC-K4` polling clause; bound Q4).
- [ ] not-visible is indistinguishable from absent for non-admin: pinned literal message, `operation_id: null`, indistinguishable status/shape (`NotVisibleApplicationErrorSchema` :477-484).
- [ ] Admin cross-tenant only with explicit audited selection + non-empty audit_reason; audit row recorded admin-side before the CP call (bound Q8) (`API002-P3`, `API002-DC-K2-admin-unaudited`).
- [ ] Tombstoned environments hidden and rejecting (environments.ts:797-800; `environmentIsTombstoned` application-api.ts:1136-1147); Delete purge-pending truthfully surfaced.

## E. SECURITY — CSRF & session discipline (K3)

- [ ] Session-authenticated mutations require the per-session CSRF token (server.ts:501-507 discipline applied to every new mutating route); missing/wrong CSRF ⇒ 403 with zero domain calls (`API002-N7`, `API002-DC-K3-csrf-precondition`).
- [ ] Bearer-authenticated mutations remain CSRF-exempt (existing semantics, unchanged); no new cookie/token mechanics introduced.
- [ ] No authorization-only UI enforcement anywhere (UI is UX001; API002 is route+CP enforcement).

## F. SECURITY — error, leakage & signed-URL handling (K4/K5)

- [ ] Every public error passes the API001 safe vocabulary; `not_visible` shape pinned; no credentials/URLs/foreign existence in any error body or log (`API002-N8`; `isSafeApplicationPublicText` :438-443).
- [ ] Signed URLs issued ONLY after per-object authorization, via `StorageBackend.getSignedUrl(..., "read")`, short-lived (bound-Q5 TTL), response-only; never persisted in logs, provenance, durable refs or errors (`API002-DC-K4-signed-url-after-authz`, `API002-DC-MN-signed-url-not-persistable`); dev fs/mem backends yield typed unavailable (no fabricated URL).
- [ ] Durable private references stay opaque (no URLs/signed-query shapes — `DurablePrivateReferenceSchema` :99-108).
- [ ] Evidence and fixtures contain no credentials, no signed URLs, no private Hidden data (W1-R1 global forbidden scope).
- [ ] Assertion secrets/keys never logged or echoed; P4 evidence records secret provenance (env var name), never the value.

## G. Protocol truth (K5) + idempotency

- [ ] POST acceptance only nonterminal (`ApplicationAcceptedOperation` superRefine); polling outcome derived from the durable op phase; ambiguous within frozen rules only; environment_state projection lifecycle-truthful (`API002-F1`, `API002-DC-K5-acceptance-truth`).
- [ ] Same key + same input ⇒ same op; same key + different input ⇒ conflict; retries perform no second effect (`API002-F2`).
- [ ] Resume route consumes the merged RES002 entry (typed NO_VALID_CHECKPOINT vs CHK003 failure classes flow through safe errors truthfully); release route consumes RES001 `release()` outcomes 1:1 (released/save_failed/ambiguous/not_owner/observe_existing → frozen DTO states).

## H. §3c invariant enforcement + evidence

- [ ] Every kernel/must-not enforced at an exported surface (S0 schema/constructor or new module boundary), never helper-only; every DC case enters through a public boundary.
- [ ] TEST_MATRIX coverage table maps every kernel to ≥1 positive, ≥1 negative and ≥1 direct-construction case; every frozen W2-R1 oracle (P1–P4, N1–N8, F1–F3) present; none deleted or weakened.
- [ ] Builder report contains the §3c-B coverage table (checklist item + kernel/oracle ID → code location → test names); Controller ran the §3c-D pre-review gate.
- [ ] P4 tuple: real admin↔CP HTTP channel per bound Q7 topology (or the explicitly recorded Controller-accepted downgrade); evidence under `verify/v0.4-api002/**` raw `.txt` + `SHA256SUMS`, exact candidate SHA/tree, commands/exits/counts, explicit non-claims (OSS signing, provider effects, UI).
- [ ] Legacy regression green: existing admin + CP suites pass unchanged (`API002-F3`).
- [ ] §3d bar respected: only P0/P1 (or explicitly-marked blocking P2) block merge; delta re-review from R2; round cap 2.

## I. Scope stop checks

- [ ] No new IAM/store/role/token kind; no new Environment DB; no S0 edits; no historical/rollback restore endpoints; no public CLI parity; no UI pages; no agent-auth changes; no persisted signed URLs; no trusting caller tenant/role; no optimistic success.
- [ ] Any missing seam (Q1–Q8 unresolved, RES002 placeholder set, anchor drift, needed S0 change) routed to the Controller — never worked around silently.
