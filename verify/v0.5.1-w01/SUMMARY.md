# W01 LOCAL VALIDATION EVIDENCE — Issue #304 / PR #307

```ini
VALIDATOR_RUN_ID=localval-w01-304-20261011-zcode-win32
CLAIM=https://github.com/kaicreator-mm/runx/issues/304#issuecomment-6110839173
VALIDATED_HEAD=99140f0c574c5f685d48c5a0fb67636869277856 (PR #307 exact head at claim time)
REPAIR_COMMIT=058200c (this branch: admin test-store isolation, see below)
BASE=version/v0.5.1@7514d74d85749b1ae7fac48e7fa89d84379f8ad6
HOST=win32, node v24.21.0 (fnm), pnpm 10.15.1, Git Bash; isolated worktree C:\xDev\kAiCreator\runx\i304-w01val
FETCH=live GitHub via tools/mirror-update.sh (refs/pull/307/head verified == EXACT_HEAD before work)
```

## Verdict

**LOCAL GATE: PASS with findings.** P0=0, P1=0, P2=2 (one repaired in-PR, one
reported for Controller disposition — outside the W01 write set). No frozen
S0/contracts file touched; no Q01/Q02/Q03/Q04 claim made.

## What ran (all real, exit codes recorded in logs/)

1. **Fail-first RED mutations** (each byte-exact restored, SHA256 verified —
   see logs/SHA256SRC-before.txt vs SHA256SRC-after-restore.txt):
   - M1 CLI tenant provenance (`compose.ts` ignores configSource) → focused
     CLI compose RED (expected null, got "default").
   - M2 Admin observations tenant guard disabled → foreign-viewer RED.
   - M3 CSRF: single-layer mutations (W01 `csrfVerified` flag; then A01 facade
     guard) both stay GREEN — defense-in-depth holds (fail-secure). Compound
     3-layer mutation (requireRole session-POST check + W01 flag + facade
     guard) → forged-CSRF negative RED. Proves the negative bites the property.
   - M4 CP verifier key parity broken (`secret:` constant) → genuine-signature
     RED (401 instead of admission).
2. **Focused suites GREEN after restore** (focused-3suites-GREEN):
   admin w01-successor-routing 12/12, control-plane w01-real-successor-route
   5/5, cli compose 7/7.
3. **Full `pnpm test`**: 148 files passed, 6 skipped (host-gated browser/real
   registry suites — Q01/Q02 scope), exit 0, ~37s.
4. **`pnpm -r typecheck`**: 13 packages, exit 0.
5. **Real-host integration (e2e-w01-final.log, 21/21 checks)**: separate OS
   processes, real TCP, real sqlite:
   - `ecf serve` (CP, K01 sqlite) ← `ecf admin` (AdminStore session + CSRF,
     real A01 signer) → CP 202 → **Job physically persisted** in cp.sqlite
     pinned to the effective tenant, state Queued (row dumped post-shutdown).
   - Idempotent replay: same intent+key → same job_id, created=false, exactly
     one row.
   - Mixed-tenant: legacy-owner READY revision → 404 not_visible (existence
     hiding), zero rows.
   - Wrong-secret signer admin → CP 401 before K01, zero new rows.
   - Direct-crafted subject-bound HMAC assertion over real socket: admitted
     once; identical replay → 401 (nonce), zero effect.
   - Unproven tenant (config file without tenant): CP invoke → typed 503;
     Admin from-revision → typed 503 before CP; observations → 503; K01 zero
     rows.
   - `ECF_TENANT` env poison: process refuses startup, exit 2, typed
     validation error.
   - Single-active boundary: second `serve` on the same K01 sqlite file
     refuses startup (process-lifetime exclusive lock), exit 1.
   - Listener topology: netstat shows `127.0.0.1:<port> LISTENING` only (no
     0.0.0.0 / LAN binding).

## Findings

- **[Fixed in this PR branch, commit 058200c] Focused-suite defect at
  99140f0c**: `unconfigured effective tenant and signer` looped two distinct
  deployments over ONE beforeEach sqlite dir; second `createUser` hit
  UNIQUE(users.username) → suite red 11/12 (reproduced at the exact head:
  logs/focused-admin-prefix-99140f0c-RED.log). Repair: fresh mkdtemp store
  dir per iteration (each case is a distinct deployment). Test-only; no
  product source touched.
- **[P2, needs Controller disposition — OUTSIDE W01 write set] Sub-second
  assertion freshness race**: the merged A01 signer
  (`packages/admin/src/application-api.ts signApplicationAssertion`) stamps
  `issued_at` with millisecond precision, while the frozen admission window
  (`isApplicationAssertionFresh`, contracts) is evaluated by the CP against a
  **second-floored** clock (`nowIso()` truncates ms). A same-second localhost
  evaluation therefore computes `issuedMs > nowMs` → typed 401 "assertion is
  outside its validity window". Reproduced deterministically
  (e2e log: `P2 ms-precision same-second repro: 401`); second-precision client
  stamps pass 3/3. The real Admin facade positive needed boundary-aligned
  retries (attempts recorded in the log). Fail-closed direction (no security
  exposure) but an availability wart for the successor lane on low-latency
  links. Fix belongs to API002/C02 frozen scope (signer stamps second
  precision, or admission allows ≥1s skew) — **not repaired here**.
- Note (no action): running the full suite on Windows rewrites
  `packages/network/test/__snapshots__/gateway-config.test.ts.snap` line
  endings (CRLF⇄LF, zero content diff); restored, not committed.

## Honest scope limits

- ST-SEC01 external-attacker posture, 390px browser E3 flow, CJ02 real
  Worker/registry build pipeline, Hidden/packaging/release: **NOT RUN** —
  reserved for Q01 #308 / Q02 #309 / Q03 #310 / Q04 #311 per the frozen DAG.
- The READY revision used by the positive path was seeded through the real
  `SqliteStore.insertPrebuiltReady` API (fixture), because producing a READY
  revision end-to-end requires the CJ02 build/commit pipeline (out of W01
  scope). K01 admission, tenant pinning, idempotency and persistence on that
  revision are fully real.
- All credentials in logs/scripts are synthetic test values; no secrets.
