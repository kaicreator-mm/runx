# U02 research report — signed Job-from-Revision API002 successor compatibility E2 (#252)

```ini
ISSUE=#252
ROLE=LOCAL_INDEPENDENT_AUTHENTICATED_CONTRACT_SPIKE
H_U02=PASS
E2_EXECUTION=REAL_SIGNER_AND_GATEWAY_AUTHENTICATION (28/28 green)
BRANCH=research/v0.5.1-signed-job-admission-compat
BASE=SOURCE_MAIN@d0e4dc6aa364b75a2ca9c87c5ec1b204a07fe2d6 (tree 34361a9d45540412fbd4e57a5b04baa01ea3acd3)
PRODUCTION_FILES_MODIFIED=NONE
RUN=runs/2026-10-10-r1/ (raw logs + SHA256SUMS)
PLATFORM=node v24.21.0 / pnpm 10.15.1 / vitest 5.0.1 / Windows win32 x64 (MINGW64_NT-10.0-26300)
```

## What ran (real components, no mocked cryptography)

Two-process topology on real loopback ports, mirroring the shipped
`packages/admin/test/application-api.test.ts` harness:

- **CP side:** real Fastify app; unchanged legacy gateway
  (`createApplicationGateway` + `registerApplicationRoutes` over real
  `SqliteStore`/`EnvironmentService`/`RuntimeRevisionService`) AND the
  research-only successor invocation endpoint; ONE shared REAL
  `createHmacApplicationAssertionVerifier` instance (nonce single-use is
  channel-wide in-process).
- **Admin side:** real `createAdminServer` (real AdminStore sessions, Bearer
  api tokens, audit store) + research-only successor facade route.
- **Signer:** real `signApplicationAssertion` (HMAC over canonical payload +
  canonical subject, #214 subject binding). **Every** successor assertion in
  the suite is produced by it; every verification goes through the real
  verifier via frozen `admitAdminControlPlaneAssertion`.
- **Only fakes (Issue-sanctioned):** the successor Job submit effect sink
  (counter + payload capture) and the loopback transport. No real Job owner.

## Verified properties (test IDs in `u02-signed-job-admission.e2e.test.ts`)

1. **Fallback necessity (R3):** the UNCHANGED legacy gateway refuses even a
   validly signed successor envelope (`not_visible`, zero domain effect) —
   `matchApplicationRoute` has no Jobs route; the frozen S0 enum has no
   successor member (R4). The R2-B §7 dedicated versioned endpoint + typed
   envelope is therefore required, and was prototyped research-only.
2. **Positives (P1–P3):** session operator (user subject), machine Bearer
   token, and same-tenant admin each reach EXACTLY ONE research effect with
   the correct payload — tenant pinned to the deployment tenant, revision_id
   + idempotency_key intact, `submitted_by` = the HMAC-covered subject ref
   (`user:<id>` / `machine:token:ci-bot`). Zero legacy-gateway entries.
3. **Ingress denials, zero effects (N1–N5):** no-credentials 401 and
   missing/wrong session CSRF 403 return the EXACT legacy typed bodies
   (literal-equality pinned against the real legacy routes on the same app);
   viewer role 403 (legacy parity); unknown Bearer 401; the CP static service
   admin token alone never becomes an end-user principal (typed `invalid` on
   the endpoint; an attacker-secret-signed envelope fails proof closed).
4. **Tamper matrix, all before any effect (T1–T8):** altered body / tenant /
   role → `forbidden` binding mismatch; altered subject / nonce →
   `unauthenticated` (proof covered); expired window (backdated signing
   clock, full facade flow) → `unauthenticated`; legacy operation key on the
   successor path → forbidden; duplicate nonce: first admitted once, exact
   replay rejected (`nonce was already used`).
5. **Fail-closed configuration (C1–C2):** unconfigured admin channel → typed
   503 before any network call; unconfigured CP verifier → typed
   `unavailable`, zero effects.
6. **One-deployment tenant policy (C3–C5):** historic foreign-tenant
   principal denied by the pre-sign deployment pin; audited admin
   `?tenant=foreign` rejected BEFORE signing (query ban; no audit row, no CP
   call); even same-tenant query rejected — the successor accepts NO
   query-controlled overrides.
7. **Legacy preservation (R1–R5):** legacy create/list keep exact S0 shapes;
   existing query behavior over the real signed channel documented
   (admin-consumed `tenant`/`audit_reason` fine; any remaining query — e.g.
   `limit=5` — hits the strict legacy envelope → typed `invalid` 400, the
   preflight-flagged wire risk, confirmed as CURRENT behavior);
   `APPLICATION_API_CONTRACT_VERSION`, the 17-action enum and the exact S0
   file bytes (sha256 LF `4ee8e54e…`) intact; final effect hygiene: exactly
   the 4 positive effects, nothing else.
8. **No regression:** shipped suites green in this worktree without any
   production edit — admin application-api 18/18, control-plane
   application-gateway + subject-binding 49/49 (`legacy-suites.txt`).

## Not proven / explicit limits

- **Nonce anti-replay scope:** in-process only (single verifier instance,
  one process), per R2-B §7 F251-01 "no untested distributed uniqueness
  claim". Multi-process/after-restart replay remains a deployment-semantics
  item; the in-memory Map is the existing real behavior.
- **Job semantics out of scope:** the successor payload's revision
  existence/state/binding is NOT validated (the effect is the sanctioned
  fake); one-Job/one-Revision durable binding is #253/U03 territory. This
  spike proves AUTHENTICATION/admission compatibility only.
- **Facade ingress guard:** the admin `requireRole` closure is not exported,
  so the research facade resolves identity through the SAME AdminStore
  machinery (`getSession`/`resolveApiToken`) and replicates the guard shape;
  equivalence to the real ingress is pinned by exact-body/status parity
  tests (N1/N2/N3), not by code reuse.
- **The deployment-tenant pre-sign pin is a research prototype** (facade +
  CP mirror). It is NOT production code; productionizing it is a Task-DAG
  decision after L2 Freeze.
- **Candidate nomenclature only:** `POST /api/v1/jobs/from-revision`,
  `job:submit-from-revision`, version `0.5.1-jfr-candidate-1` are NOT a
  preapproved final interface (Issue constraint).
- CJ02 real Dockerfile→worker and ST-SEC01 real security remain
  Release-level gates, untouched by this PASS.

## Coordination

Research branch only — no merge to main/version, PR #245 untouched, no
production Task DAG created, #246 fixture not duplicated. Evidence:
`runs/2026-10-10-r1/{vitest-e2,legacy-suites,typecheck-s0}.txt` +
`SHA256SUMS`. Exact branch HEAD/tree recorded on the Issue terminal comment.
