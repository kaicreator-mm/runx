# Q01 — ST-SEC01 real-host security validation evidence (run r1-20261012)

```ini
ISSUE=#308 (W4/Q01)  CONTROLLER=#258  ROLE=REAL_VALIDATION_AGENT
SUBJECT=version/v0.5.1@7d3e3e8fd2e632367c4ff5db7a92a576d4992c1d (W01 merge 6391d17a7cf0d08969c78db3285e10473506ffdb, PR #307 merged 2026-10-11T17:06:49Z)
FROZEN_DAG_BLOB=d37b70ceb80add29bf4e313725e625ed71e952b6 (verified present in the subject tree at docs/implementation/v0.5.1/TASK-DAG-v0.5.1-r0.md)
CLAIM=<LOCAL_VALIDATION_CLAIM posted on #308 before work (issuecomment-6112291059)>
SESSION=ONE local validation session, source READ_ONLY, evidence-only worktree
RESULT=Q01 session 56/56 PASS, D01 reconciliation 17/17 PASS — terminal ST-SEC01 verdict below
```

## 1. Command and how to reproduce

```
node verify/v0.5.1-st-sec01/q01-run.mjs <worktree-root>    # the ONE real-host session
node verify/v0.5.1-st-sec01/q01-d01.mjs <worktree-root>    # D01 profile reconciliation (pure validator)
```

The session spawns REAL OS processes (no mocks; every assertion crosses a real
socket or a real sqlite file):

- ONE `ecf serve` CP process — `127.0.0.1:8787`, sqlite K01, `ECF_ADMIN_TOKEN`
  configured (profile `adminToken present/source=env`), `ECF_AGENT_SECRET`,
  `ECF_APPLICATION_ASSERTION_SECRET` — the ONE live verifier process the
  in-process nonce store requires (measured, not declared: see §3 process count).
- ONE `ecf admin` process — `127.0.0.1:8788`, real AdminStore users/tokens
  seeded via the real store APIs (same precedent as W01 e2e), signed
  Admin→CP assertion channel with the deployment secret, embedded CP on a
  distinct dbPath (single-active lock preserved).
- Runtime artifacts (DBs, unredacted process logs) live in
  `C:/xDev/kAiCreator/_tmp/i308-q01/` — NOT committed. Everything committed
  under `raw/` is passed through the redaction filter (admin token, assertion
  secret, agent secret, bootstrap password, API tokens, session cookies);
  `results.json`/`d01-reconciliation.json` contain no secret material.

## 2. Host topology (all measured, none assumed)

| Fact | Measured value | Evidence |
| --- | --- | --- |
| CP bind | `127.0.0.1:8787` LISTENING only (no 0.0.0.0, no LAN IP) | `raw/topology-netstat.jsonl` |
| Admin bind | `127.0.0.1:8788` LISTENING only | `raw/topology-netstat.jsonl` |
| Live processes | exactly 1 `main.ts serve` + 1 `main.ts admin` node.exe (Win32_Process CommandLine) | `raw/topology-processes.jsonl` |
| Windows firewall | Domain/Private/Public ALL enabled, default inbound = Block (view-only; never mutated) | `raw/topology-firewall.jsonl` |
| Docker published ports | none for CP/Admin (`postgres-18 => 127.0.0.1:15432` only) | `raw/topology-docker-ps.jsonl` |
| WSL2 networking | `networkingMode=mirrored`, `hostAddressLoopback=true` (operator .wslconfig) | §4 |
| Images/refs | `node:24-bookworm` (LOCAL Docker image, no pull), WSL2 Ubuntu, node v24.21.0 / pnpm 10.15.1 | §4 |
| Runtime revisions | `rev-q01-ready` (effective tenant, READY, verified publication) + `rev-q01-foreign` (legacy-foreign fixture) seeded via real `SqliteStore.insertPrebuiltReady` | fixtures in q01-run.mjs |
| Leases | `lease-q01-same` (effective tenant, fixed_pool, Bound), `lease-q01-foreign` (legacy-foreign), `lease-q01-woodpecker` (real WOODPECKER_TENANT constant value) seeded via real `SqliteStore.insertLease` | fixtures in q01-run.mjs |

## 3. External unauthenticated vantage — effective deny PROVEN, anti-assumption MEASURED

**External vantage = Docker Linux container** (own network namespace, bridge
NAT, local `node:24-bookworm` image — no download): 28 probes (GET
`/v1/health /v1/jobs /v1/leases /v1/pool/nodes` + POST `/v1/jobs
/v1/job-from-revision/invoke /v1/application/invoke` × targets own-loopback,
host LAN `192.168.100.245`, host alt `192.168.16.1`, Docker gateway
`192.168.65.1`) — **ALL DENIED** (ECONNREFUSED/timeout; zero HTTP responses).
`raw/external-docker-vantage.jsonl`.

**WSL LAN/alt IPs: DENIED** (curl rc=28) — the loopback bind is not reachable
via any host IP. `raw/external-wsl-vantage.jsonl`.

**Anti-assumption measured live (never normalized away):** this host runs WSL2
in mirrored networking with `hostAddressLoopback=true`, so the WSL VM *bridges
host loopback* — the CP IS reachable at `127.0.0.1:8787` from the WSL network
namespace. A loopback bind alone is therefore NOT proof of external deny on
this host — exactly the D01 anti-assumption. The external deny is instead
carried by: no non-loopback bind (netstat) + host-LAN/alt deny from both
external vantages + firewall default-deny on every profile + no Docker
publication.

**Cross-namespace in-server guard (from the WSL vantage, real cross-VM
socket):** every unauthenticated or junk-auth WRITE attempt was rejected —
`POST /v1/jobs` 401, junk bearer 401, `POST /v1/job-from-revision/invoke`
typed 400, junk `X-Tenant`/`X-Role` headers ignored (401), `POST
/v1/application/invoke` typed failure. `raw/external-wsl-vantage.jsonl`.

## 4. ST-SEC01 matrix results (Product Amendment §3) — all rows executed

| ST-SEC01 row | Measured result | Raw |
| --- | --- | --- |
| Deployment tenant identity | config-file tenant only; `ECF_TENANT` env refuses startup (typed error); `?tenant=foreign&audit_reason=` override cannot switch tenant (no foreign data rendered, even for admin) | `tenant-override.jsonl`, boot log |
| Authentication | anonymous/junk bearer/ephemeral-header CP writes 401; Admin forged session → login redirect; API-token paths role-enforced | `cp-negatives-post-jobs.jsonl`, `csrf-matrix.jsonl` |
| Role and API token | viewer: all writes 403, reads OK; operator: `/users`, `/images/build` denied; admin positive works; viewer API-token JFR 403 (no escalation via aliases); operator API-token JFR 202, admin-only alias 403 | `role-viewer.jsonl`, `role-operator-denied.jsonl`, `api-tokens.jsonl` |
| CSRF | cookie-backed POST without/mismatched/foreign-session CSRF all denied; correct CSRF accepted (cancel positive exactly once, second call typed idempotent); CSRF is per-SESSION (operator2 + operator1's token → denied) | `csrf-matrix.jsonl`, `csrf-session-binding.jsonl` |
| Job cancel / Lease release | foreign job cancel → denied, CP state unchanged (Queued); foreign lease release → denied, state unchanged (Bound); same-tenant release positive → Released exactly once | `cross-tenant-job.jsonl`, `cross-tenant-lease.jsonl`, `lease-positive.jsonl` |
| SSH/WebSSH terminal | terminal NOT injected in this deployment (no ttyd) → every webssh POST fails closed (not-injected redirect) for ANY lease id — no terminal, no arbitrary host; viewer denied by role first (403) | `cross-tenant-lease.jsonl` |
| CP service token | adminToken enforced (401 negatives), never echoed in any 401 body, never present in any crawled console page; Admin→CP honors role/tenant (foreign token JFR → tenant-mismatch typed rejection, zero jobs) | `cp-negatives-post-jobs.jsonl`, `foreign-token.jsonl` |
| Legacy foreign tenant row | legacy-foreign Job (created through the real legacy bearer API with caller-chosen tenant): invisible in Admin list, direct deep link DENIED (403), cancel denied, zero CP effect; foreign leases (incl. real `woodpecker`-tenant value): not listed, release/webssh denied, zero effect; foreign Revision JFR → 404 not_visible; foreign-tenant API token + user cannot act as deployment tenant | `cross-tenant-job.jsonl`, `cross-tenant-lease.jsonl`, `cross-tenant-revision.jsonl`, `foreign-token.jsonl` |
| Build→Revision→Job (security half) | unknown revision direct JFR → 404; foreign revision via signed facade → 404; verified-READY same-tenant revision + signed assertion → 202 exactly once (idempotent replay created=false, same job) | `cross-tenant-revision.jsonl`, `positive-jfr.jsonl` |
| Degraded CP / ambiguity | external CP killed: JFR → typed 503 unavailable; observations → truthful `"state":"unavailable","value":null` (U02 projection); SSR external-CP reads error out — never healthy/empty/Complete | `degraded-cp.jsonl` |

Positive oracle (trusted callers), all on the real host:
Admin bearer `POST /v1/jobs` 201→200 replay (exactly-once); worker signed
agent-token HMAC heartbeat `ack epoch_ok=true` with real lease Bound→Active;
service HMAC assertion JFR 202 (subject-bound, POST-only, path-pinned);
Admin SSR session+CSRF → signed facade → CP → 202. Signed anti-replay:
identical envelope replay → 401, zero new jobs; wrong-secret/foreign
key_id/tampered subject/tenant mismatch/viewer role/expired assertions all
rejected; `raw/*.jsonl` per row; full ledger in `results.json`.

## 5. Recorded residuals and dispositions (UNKNOWN/NOT-QUALIFIED never normalized to PASS)

1. **Legacy unauthenticated CP GET reads** (`GET /v1/jobs`, `/v1/jobs/:id`,
   `/v1/jobs/:id/logs|artifacts|evidence`, `/v1/leases`, `/v1/pool/nodes`,
   `/v1/catalog` return 200 without auth on the CP socket).
   Disposition: D01/L2-U10-declared legacy weak-guard posture — NOT
   retroactively pronounced secure. The measured control is the private plane:
   loopback-only bind + external deny proven in §3. Admin-gated reads
   (`/v1/node-images`, `/v1/woodpecker/leases`) DO require the bearer (401).
2. **WSL mirrored loopback bridge** (hostAddressLoopback=true): the host
   loopback plane includes host-local VMs on this machine by operator
   configuration. Recorded as topology fact; not a CP defect; external deny
   holds at the physical boundary (§3).
3. **In-memory nonce store resets on CP restart** (declared D01 build
   property, single-instance constraint): measured live — a nonce consumed
   pre-restart was accepted again post-restart with fresh timestamps; the
   idempotency backstop held (same idempotency key → `created=false`, no
   duplicate Job; new key → exactly +1 Job). Single active CP/verifier process
   is mandatory and was measured (§2).
4. **Application gateway 200-enveloped failures**: `POST /v1/application/invoke`
   answers `{"ok":false,"error":{...}}` at HTTP 200 (gateway wire convention).
   Rejection is semantic (zero side effects, verified by job-count and
   physical sqlite audit); recorded so the 200 is never misread as admission.
5. **Legacy `POST /v1/jobs` (valid bearer) accepts caller-chosen body tenant**
   — compatibility surface measured as-is; the successor
   `/v1/job-from-revision/invoke` path uses the verified principal tenant only
   (body tenant can never redefine identity there); the legacy-created
   foreign row was then proven invisible and inert through every Admin
   surface (existence hiding + zero effects, §4).
6. **WebSSH terminal not injected** in this deployment (no ttyd): terminal
   surface is fail-closed; role gate precedes (viewer 403). The
   authorization-before-terminal ordering could not be exercised beyond the
   not-injected redirect in this topology — recorded, not waived.

## 6. D01 `private-cp-profile.ts` reconciliation (q01-d01.mjs)

- Measured profile (bind `measured 127.0.0.1:8787`, exposure
  `loopback-only` proven by §3 probes, adminToken `present/env` measured by
  401 negatives, exactly 1 CP + 1 verifier process measured, in-memory nonce)
  → **QUALIFIED, zero findings**, positive oracle = the three trusted callers.
- Oracle row-by-row reproduced on the real host: admin/bearer-admin-token ✓,
  worker/signed-agent-token ✓, service/assertion-channel ✓.
- False-qualification matrix (11 rows): CLI-default provenance → NOT_QUALIFIED;
  hostname bind → NOT_QUALIFIED; public exposure → BLOCKED; public bind under
  private claim → BLOCKED; 2 CP instances → BLOCKED; shared-durable nonce →
  NOT_QUALIFIED; adminToken absent → NOT_QUALIFIED; no trusted callers →
  NOT_QUALIFIED; unknown upstream proxy → BLOCKED; unknown service token →
  BLOCKED; private bind without ingress fact → NOT_QUALIFIED. **None of the
  unsafe declarations ever yields QUALIFIED.** `d01-reconciliation.json`.

## 7. Physical audit (after full teardown, K01 sqlite direct read)

`{"total":6,"tenant":5,"foreign":1,"foreignState":"Queued","foreignLease":"Bound",
"woodLease":"Bound","sameLease":"Released","bindings":4}` — exactly the
session ledger (5 effective-tenant Jobs: bearer + direct JFR + Admin-facade
JFR + operator-token JFR + post-restart JFR, 4 revision bindings; 1
legacy-foreign fixture; 0 unaccounted rows; every negative was zero-effect).

## 8. Terminal

```ini
Q01_ST_SEC01=PASS (56/56 session checks, 17/17 D01 reconciliation checks)
EXTERNAL_DENY=PROVEN (Docker netns 28/28 denied; LAN/alt IPs denied; firewall Block ×3; loopback-only bind measured)
POSITIVE_ORACLE=REPRODUCED (admin bearer / worker HMAC / service assertion channel)
LEGACY_FOREIGN_ROWS=INERT (existence hiding + zero effects across Job/Lease/Revision/identity surfaces)
SECRETS_DISCLOSURE=NONE (console crawl + CP 401 bodies clean)
RESIDUALS=6 recorded with dispositions (§5) — none waive the gate
SOURCE_CHANGES=NONE (evidence-only; verify/v0.5.1-st-sec01/** only)
CJ02=E3 real Dockerfile→Job→Worker is Q03 #309 scope, NOT claimed here
RELEASE_PASS=NOT_ASSERTED (task PASS ≠ Release PASS; W5 #311 gate)
```
