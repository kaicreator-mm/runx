# U02 EVIDENCE — v0.5.1-u02-view r2-20261010 (#265 rework of PR #267)

## Identity

```ini
TASK_ID=U02
ISSUE=265
PR=267 (existing branch, append-only; no force-push, no new PR)
BRANCH=task/v0.5.1-u02-265
BASE=version/v0.5.1
REWORK_OF=review 5478972114 (issue #273 terminal 6097607411): CHANGES_REQUIRED P1=3 P2=2
FIX_BEFORE_HEAD=9ff5966ddc5383b5a2360fad773817e9e499103d
FIX_BEFORE_TREE=59ff969c41f6f6397a177311cee996158c60f6e1
WORKTREE=C:\xDev\kAiCreator\runx\runx-i265-r2
RESCUE_CLAIM=issuecomment-6099464299 (zcode-r2-u02-20261010T0000Z-r2owner)
TERMINAL_STATUS=LOCAL_VALIDATED
MERGE=NOT_PERFORMED (CONTROLLER_ONLY_AFTER_FRESH_EXACT_HEAD_REVIEW)
```

A commit cannot embed its own hash: the exact final branch HEAD sha and tree
sha are published in the issue #265 terminal comment and the PR description
(verifiable with `git rev-parse HEAD` / `git rev-parse HEAD^{tree}` on
`task/v0.5.1-u02-265`). `FIX_BEFORE_*` are the review-verified rework
starting points, recorded here as committed bytes.

## Changed files (vs 9ff5966, path list)

```text
M packages/admin/src/ui/console-observations.ts
M packages/admin/test/console-observations.test.ts
A verify/v0.5.1-u02-view/r2-20261010/EVIDENCE.md
A verify/v0.5.1-u02-view/r2-20261010/RUN-LOG.md
A verify/v0.5.1-u02-view/r2-20261010/SHA256SUMS
A verify/v0.5.1-u02-view/r2-20261010/raw/fail-first-red.out.txt
A verify/v0.5.1-u02-view/r2-20261010/raw/test-green.out.txt
A verify/v0.5.1-u02-view/r2-20261010/raw/typecheck.out.txt
```

Nothing else changed: no `server.ts`, no `pages.ts`/nav, no
`ui/environment-pages.ts`, no control-plane source, no CP resource APIs, no
frozen S0/Product/L2 files, no `pnpm-lock.yaml`, no `main`, no other
worktree. r1 evidence (`r1-20261010/`) untouched.

## Git blob SHAs of touched source/test files

```text
1c62fe60f87cc697012f25b0be5d8392e605e5dd  packages/admin/src/ui/console-observations.ts
ed42a102c8375e1f52fce3726d1e8c9d86f1f942  packages/admin/test/console-observations.test.ts
```

## Review findings → fix mapping (all five, same fixture suite, no waivers)

### F273-01 (P1) — unredacted error detail echoed credentials
Review oracle: `transport_error.message` ("Authorization: Bearer
U02_CANARY…") reached `detail` via `projectReadOutcome` (~L199–207) and
`projectNetworkProbe` (~L455–462); `redactSecretMaterial` covered only ok
values; `source` was echoed raw.
Fix: (a) transport failures now surface ONLY a bounded non-sensitive
taxonomy code (`transportErrorCode`: whitelisted errno/TLS tokens, else
generic `transport_error`) — the raw message is never echoed; (b) new
string-level `redactCredentialMaterial` scrubber (URL query credentials,
Authorization/Bearer, `key=value`/`key: value` pairs, URL userinfo) applied
at the two projection choke points — `observation()` for every detail line
and `provenanceOf()` for every source label — so no free-text path can leak
credential material. Tests: 6 (review oracle, secret key=value, probe
userinfo+query `?token=` canary, errno-survives, credential-bearing
`source`, 401/503 positive taxonomy control). Canary appears NOWHERE in
serialized projections (see RED oracle in `raw/fail-first-red.out.txt` vs
GREEN).

### F273-02 (P1) — old network probe falsely live KNOWN
Review oracle: `freshness` constructed but never consulted; success with
`listener_observed=true` always KNOWN even when `observedAt` predates
`maxAgeSeconds`.
Fix: `projectNetworkProbe` now enforces the now/observed_at/max-age
boundary — old success = STALE (value retained, never healthy/KNOWN); ok
probe with missing observation timestamp = UNKNOWN (no currentness
evidence); boundary inclusive (`now-at == maxAge` still KNOWN, 1ms past is
STALE); degraded probe (`listener_observed=false`) UNKNOWN regardless of
age/stamp; probe 401/403 = DENIED, other HTTP errors = UNAVAILABLE.
Tests: 7 (review oracle with `now=2026-10-10T12:00Z/maxAge=60/observed
2026-10-09T12:00Z` → STALE; missing stamp → UNKNOWN; boundary pair;
degraded pair; 401 → DENIED; 503 → UNAVAILABLE; fresh success → KNOWN).

### F273-03 (P1) — reuse metrics KNOWN without scoped-owner provenance
Review oracle: `projectReuseSource({…,tenant:null,telemetry:{hits:7,
saved_bytes:100,measurement_quality:"observed"}})` → KNOWN attributed to
`owner_api`; foreign/unproven tenants could be relabeled.
Fix: KNOWN now requires PROVED provenance — non-null authenticated caller
`tenant`, non-null `telemetry_tenant` stamp equal to it, and
`telemetry_authority === "owner_api"` (new explicit input fields; no new CP
API invented). Gates fail closed with zero metric disclosure: null caller
tenant → UNKNOWN (UNSCOPED_CALLER); missing envelope stamp → UNKNOWN
(TELEMETRY_TENANT_UNPROVEN); mismatched tenant → DENIED
(TENANT_SCOPE_MISMATCH); non-owner authority → UNKNOWN
(TELEMETRY_AUTHORITY_UNPROVEN). No hits/saved_bytes values appear in any
non-KNOWN serialization. Tests: 5 (null-tenant oracle, foreign-tenant
DENIED, untrusted authority, missing stamp, matched provenance positive
control with exact metrics).

### F273-04 (P2) — verified zero jobs not EMPTY
Review oracle: `projectJobSummary({tenant:"default",outcome:{kind:"ok",
value:[]}}).state === "known"`.
Fix: zero-row success projects EMPTY with the legitimate zero count
preserved (`{jobs_total:0,by_state:{}}`, detail null), and STALE past the
freshness window. Tests: 2.

### F273-05 (P2) — provider live verification without timestamp
Review oracle: `{live_verified:true,verified_at:null}` returned KNOWN with
`observed_at:null`.
Fix: KNOWN requires a non-null `verified_at` (bare flag → UNKNOWN
LIVE_VERIFICATION_UNPROVEN, observed_at null); optional
`now`/`maxAgeSeconds` freshness demotes an outdated verification to STALE.
Tests: 3 (null-timestamp oracle → UNKNOWN, stale verification → STALE,
fresh positive control → KNOWN).

Contract preserved: absence != zero, no evidence is never fabricated, and
the six-state vocabulary KNOWN/EMPTY/UNKNOWN/UNAVAILABLE/DENIED/STALE is
unchanged; module stays leaf-style pure projection (zero imports, no I/O,
no timers, no routes).

## Test / typecheck statuses (raw captures in raw/)

| Check | Command | Status |
| --- | --- | --- |
| Fail-first RED (F273 negatives vs pre-fix implementation) | `pnpm --filter @ecf/admin test` | exit 1 — 16 failed / 170 passed / 4 skipped; the 16 are exactly the new F273-01..05 oracles (raw/fail-first-red.out.txt) |
| Full `@ecf/admin` suite after fix | `pnpm --filter @ecf/admin test` | exit 0 — 186 passed / 4 skipped (190); `console-observations.test.ts` 60/60 (37 r1 + 23 new); r1 baseline 163 passed / 4 skipped included, zero regressions (raw/test-green.out.txt) |
| Typecheck | `pnpm --filter @ecf/admin typecheck` | exit 0 — clean (raw/typecheck.out.txt; attempt-1 failure was a strict-index error in the new helper, fixed, see RUN-LOG) |

New negative/freshness oracles added: 19 (16 fail-first RED + 3 additional
guards: degraded-probe pair, probe-503, zero-jobs-stale); plus 4 positive
KNOWN controls. All canaries in evidence are synthetic `U02_CANARY_*`
fixtures; outputs sanitized (no real credential material).

## Not run

Browser E3 (Q02), ST-SEC01, CJ02 real E3, hidden validation, Release.
Merge is Controller-owned after a fresh exact-head review of PR #267.
