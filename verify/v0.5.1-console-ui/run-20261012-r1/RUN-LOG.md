# Q02 #309 — v0.5.1 Console UI real validation RUN-LOG (r1, 2026-10-12)

```ini
TASK=Q02
ISSUE=#309
CONTROLLER=#258
VALIDATOR_RUN_ID=localval-q02-309-20261012-zcode-win32
LOCAL_VALIDATION_CLAIM=issuecomment-6112209179
SUBJECT=version/v0.5.1@7d3e3e8fd2e632367c4ff5db7a92a576d4992c1d
WORKTREE=C:\xDev\kAiCreator\runx\i309-q02val (branch task/v0.5.1-q02-309, evidence-only)
SOURCE_EDITS=NONE (tracked tree clean before and after; only verify/v0.5.1-console-ui/** added)
VERDICT=LOCAL_VALIDATION_PASS_WITH_FINDINGS (P0=0 P1=0 P2=1 P3=2)
CHECKS=70 PASS / 0 FAIL
```

## Environment

- Windows win32 (10.0.26300), node v24.21.0, pnpm 10.15.1 (`pnpm install --frozen-lockfile`, lockfile byte-identical)
- playwright 1.63.0 / chromium 153.0.8010.12 (real headless)
- docker 29.7.2 + buildx 0.36.1-desktop; disposable authenticated `registry:2` (htpasswd) on 127.0.0.1:5056

## Topology (no mocks on any asserted path)

1. Real `ecf admin --dev` (CLI composition root): AdminStore sqlite + embedded CP (real sqlite + fs storage)
   + REAL RT002 buildx adapter + principalChannel HMAC; explicit `tenant: tenant-q02-console` (T01/W01 pins).
2. Real chromium sessions: desktop 1280, mobile 390x844 (isMobile, DPR3, touch, **video**), JS-disabled context.
3. Second real `ecf admin` (standalone) with `ECF_CP_URL=http://127.0.0.1:9` (dead) = CP-outage honesty surface.
4. Real jobs: UI → Admin `/api/v1/jobs/from-revision` (session CSRF or Bearer) → signed A01 assertion → real HTTP CP
   `/v1/job-from-revision/invoke` → K01 JobService → physical cp.sqlite rows (checked after process shutdown).

Exact driver command:

```
node verify/v0.5.1-console-ui/e2e-q02.mjs . verify/v0.5.1-console-ui/run-20261012-r1
```

## Fixture disclosure (labeled; W01 #304 precedent)

- `rev-q02-ready` + `rev-q02-foreign-ready` seeded via real `SqliteStore.insertPrebuiltReady` before start.
- Users seeded via real `AdminStore.createUser` (admin/operator/viewer, all with the effective tenant).
- Everything asserted afterwards crosses real HTTP, a real browser, or a real sqlite file.
- The REAL build journey is fully real end-to-end: real tar upload → real buildx build (alpine:3.19) →
  real authenticated push → real independent registry verification → READY revision → workload submit → Queued job.

## Results

70/70 checks PASS (CHECKS.json; driver console: driver-console.log). Coverage map to the frozen Task Pack:

| Task Pack item | Evidence |
|---|---|
| REAL browser 390px mobile screenshot/DOM | raw/m390-*.png (20 pages), raw/mobile-390-session.webm, no horizontal overflow, no clipping |
| keyboard/focus/responsive on built Admin | S9 keyboard checks (focus + native details toggle), 640px nav rail reachability check |
| JS disabled no-JS GET/POST | S11: login, workload POST (202 Queued), environments create+build, nav disclosure — all without JS |
| six-menu IA | S5: exactly 概览/负载/资源/环境/集成/设置; 20 nav hrefs all resolve (no dead anchors) |
| /jobs/new old deep link | S5: simple + ?mode=json forms render with POST action preserved |
| /environments/new context upload/Build/READY poll | S8/S9: real upload → real buildx → PUBLISHED → READY revision projected; bad-base build → terminal failure-family, never success; unknown op → 404 |
| /workloads/new SSR positive/negative + idempotent retry | S6: 202 Queued; retry same key → same job created=false; ?query→403; invalid→400; no-CSRF→403; foreign→not_visible; nonexistent→not_visible; browser retry preserves hidden key (S9); physical: one row per key (S13) |
| viewer zero submit | S6: viewer GET blocked (no form), viewer POST 403 zero effects; S8 viewer /environments/new read-only |
| session CSRF | S6/S7: missing → 403 bad csrf; token path CSRF-exempt; S12 form withheld when unreachable |
| token routing | S7: operator mint shown once, never echoed; Bearer→202 on W01 facade; forged→401; unauth→401; foreign-tenant mint rejected typed |
| pending/FAILED/AMBIGUOUS/CP outage never READY | outage→typed unavailable, never READY (S12); foreign/absent→not_visible; real buildx failure→FAILED/PUBLICATION_AMBIGUOUS honest render, no env-create form (S8) |
| accepted Queued never terminal | data-job-terminal="false" everywhere; job detail Queued, no terminal claim; physical rows still Queued after shutdown (S13) |
| XSS source escape | reflected revision_id and argv `<script>` escaped on accepted + job detail pages (S6) |
| U01 carried P2s | duplicate aria-current **confirmed live** (see findings); extraNav href escaping **not reproduced** (all mounted hrefs are static constants) |

## Findings (FINDINGS.json)

1. **P2 — U01-P2-duplicate-aria-current (carried from U01 #264 review; confirmed live).**
   On any "jobs"-active page (e.g. /jobs), `aria-current="page"` renders **3 times** — /jobs, /jobs/new and the
   extraNav /workloads/new share nav key `jobs`, and every item with the active key claims current.
   Accessibility/semantics wart on the merged U01 surface. Source READ_ONLY here: routed for Controller
   disposition (owner U01/pages.ts; smallest remedy: aria-current only on the exact href match).
2. **P3 — q02-tokens-err-flash-dropped.** POST /tokens typed rejection redirects to `/tokens?err=令牌租户固定…`
   but GET /tokens never renders the err query — the operator sees no visible rejection feedback
   (S01-owned legacy surface; typed rejection + zero mint effects intact).
3. **P3 — q02-building-render-not-captured.** The nonterminal BUILDING poll render is unreachable through the
   UI: `POST /api/v1/builds` executes the backend synchronously, so the browser reaches the poll page only after
   the operation is terminal. Pending-never-READY stays covered by outage/unavailable + not_visible surfaces;
   the BUILDING renderer itself is proven by U03 unit tests (pure renderer).

## Scope honesty

- CJ02 on WSL (real Dockerfile→signed Job→actual Worker, isolated registry infra) is Q03 #310 scope — NOT RUN here.
  The build here used the real buildx backend against a disposable local authenticated registry; jobs were asserted
  to stay Queued (no worker), which is exactly the frozen "accepted Queued never terminal" property.
- `not_ready` revision-truth branch (existing-but-non-READY revision) is unreachable against a real store by
  schema design (`runtime_revisions CHECK (state='READY')`); UI truth surfaces proven: ready/not_visible/unavailable.
- All credentials in evidence are synthetic; raw logs are redacted (secrets, session tokens, API tokens).
- Dashboard job counts cross-checked against physical sqlite rows — consistent at every observed timestamp.

## Evidence manifest

- `CHECKS.json` / `FINDINGS.json` — machine-readable results (70 checks, 3 findings)
- `driver-console.log` — full driver stdout (redacted)
- `raw/00-preflight.log` — subject SHA + clean-tree proof
- `raw/10-admin-dev.log`, `raw/11-admin-outage.log` — real process logs (redacted)
- `raw/http-traces.log`, `raw/nav-hrefs.txt`, `raw/registry-*.json`, `raw/cp-jobs-final.json`
- `raw/dom-*.html` — 18 DOM/source snapshots (accepted/retry/outage/XSS/build pages)
- `raw/shot-*.png` (desktop), `raw/m390-*.png` (20 mobile pages), `raw/mobile-390-session.webm` (video)

SHA256 of every committed byte: `SHA256SUMS.txt` (generated post-commit-tree, see below).
