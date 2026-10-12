# S01 (#275) — Admin effective-tenant security scoping — LOCAL evidence (r1-20261011)

- SESSION: zcode-s01-20261011-mainpar (sole LOCAL_CLAIM holder, issuecomment-6105412661)
- WORKTREE: C:\xDev\kAiCreator\runx\runx-i275-s01 (clean exclusive)
- BRANCH: task/v0.5.1-s01-275
- BASE: version/v0.5.1@d96f40438f3ff18f3f1a5715020942a806405a34 (verified LIVE; T01 PR #266 merged 95302538)
- HEAD/TREE: reported in the PR body and the issue STATUS comment (computed at commit time; NO self-merge)
- MERGE: NOT_PERFORMED (CONTROLLER_ONLY_AFTER_FRESH_EXACT_HEAD_REVIEW)

## Write set (exactly the claim)

- packages/admin/src/ui/environment-pages.ts (tenant selector + forwarding removed)
- packages/admin/src/application-api.ts (pre-sign effective-tenant scope ONLY; frozen S0 API001 schema untouched — `git diff --stat -- packages/contracts` is EMPTY, see raw/diff-stat.txt)
- packages/admin/src/server.ts (narrow legacy security handler ranges, every hunk carries an explicit `S01 (#275)` reservation/rationale comment)
- packages/admin/test/security-tenant-scope.test.ts (new, 34 tests)
- packages/admin/test/application-api.test.ts + ui-environments.test.ts (only the two oracles of the intentionally-changed behavior, see below)
- verify/v0.5.1-s01/**

No pages.ts (U01), no successor facade, no CP APIs, no CLI config, no contracts changes. pnpm-lock.yaml unchanged (`pnpm install --frozen-lockfile`, exit 0).

## Security semantics implemented

Deployment-effective tenant pin (single-tenant Product Amendment §2 ST-SEC01): every admin principal — session user or Bearer API token, ANY role including admin — is pinned to its own stored tenant as the immutable deployment-effective tenant. Target objects and current state are authorized BEFORE any privileged effect; denies are typed; CP outage fails closed (no fake-empty success, known/unknown/timeout counts never converted to 0).

1. tenantFilter(): pin for every role (admin no longer undefined ⇒ cross-tenant).
2. GET /jobs: `?tenant=` query parameter dead (no foreign CP lookup); admin tenant filter input removed from /jobs and /jobs/new; JSON-mode sample pinned.
3. POST /jobs: FORM foreign `tenant` field rejected pre-submit; raw-JSON foreign `spec.job.tenant` rejected pre-submit; same-tenant/absent pinned to the effective tenant (positive preserved).
4. GET /jobs/:id: tenant isolation for EVERY role, deny BEFORE the logs/evidence/artifacts fan-out.
5. POST /jobs/:id/cancel: authorize target (cp.getJob) BEFORE cancelJob; CP outage fails closed (typed error, zero cancel calls).
6. GET /leases: pinned filter for every role; GET /instances/:id foreign ⇒ same not-found page as absent (no existence oracle).
7. POST /leases/:id/release: NEW pre-check (lookup + tenant) before releaseLease; CP outage fails closed.
8. WebSSH open/close and break-glass ssh-open/ssh-close: authorize lease target BEFORE the effect.
9. /search: job/lease rows pinned to the caller tenant (no foreign leakage through search).
10. users: create with foreign tenant rejected (no store write); disable/enable + password rotation of a foreign-tenant user rejected (target authorized first); create form defaults to the pinned tenant.
11. tokens: foreign-tenant mint rejected; foreign-tenant revoke rejected; minted plaintext now renders in the POST response ONLY — no token material in any redirect Location.
12. Woodpecker/agent secrets never echoed back by GET /woodpecker; blank secret fields on save PRESERVE stored credentials (function preserved, leak closed).
13. application-api.ts (API002): admin cross-tenant selection (query tenant ≠ principal tenant) denied 403 BEFORE deriveApplicationTenant/audit/signing — zero assertion/CP calls, no audit row; foreign `build.source.tenant` denied pre-sign; frozen S0 helper untouched. Same-tenant selection stays a 200 non-event. UI /environments page no longer forwards tenant/audit_reason at all and renders NO tenant selector (admin included); local-owner users/operators positives unchanged.

## Fail-first evidence (raw/)

- fail-first-test.log — new suite run against BASE source (implementation stashed, final test file), exit code 1: 23 failed | 11 passed (34). The 11 passes are pure positive/guard rows (same-tenant positives, S0 strictness, CSRF/role ceiling, CP-typed not_visible surfacing) that were already true.
- green-security-test.log — same suite with implementation, exit 0: 34 passed.
- green-admin-full.log — full @ecf/admin suite, exit 0: 174 passed | 4 skipped (178). Re-run confirmed (no port flake).
- green-cli-regression.log — @ecf/cli impacted-package regression, exit 0: 77 passed | 1 skipped (78).
- typecheck.log — `pnpm -r typecheck`, exit 0 (all packages Done).
- diff-stat.txt — working-tree diff stat; `packages/contracts` section EMPTY (frozen S0 API001 schema byte-identical).

## Intentional behavior changes to prior oracles (review pointers)

- application-api.test.ts API002-P3: "audited selection => readable + audit row" replaced by "any cross-tenant selection (even audited) is denied pre-sign, zero gateway calls, no audit row" (mandated by #275 tests: deny BEFORE signing, no foreign rows). The "selection without a reason => 403/no audit/no calls" and "same-tenant selection never records a cross-tenant row" oracles pass unchanged.
- ui-environments.test.ts MN-legacy-regression: "admin audited cross-tenant selection keeps its fixed semantics through the UI" replaced by "no tenant selector rendered (admin included); foreign query params never forwarded; API002 surface still 403s a foreign selection pre-sign".

## Local validation statement

All tests/typecheck above ran locally on Windows (Git Bash, node v24.21.0, pnpm 10.15.1). This is LOCAL_VALIDATED evidence only — it does NOT claim real ST-SEC01, CJ02, Hidden or Release gates.
