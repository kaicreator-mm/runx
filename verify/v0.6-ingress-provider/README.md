# verify/v0.6-ingress-provider — Q06-E3-SUCCESSOR (#362 remediation #3) external ingress provider qualification

## Binding

| field | value |
|---|---|
| Task | #362 (v0.6 Q07 version closure) — subtask Q06-E3-SUCCESSOR |
| Acceptance criteria | `verify/v0.6-release-qualification/RELEASE-HOLD.md` line 68 — remediation #3: Q06 real ingress-provider/domain |
| Claim | `Q06P-20261013T072510Z-A3DA876` (posted on #362 before any test: kaicreator-mm/runx#issuecomment-6140509299) |
| Source baseline | worktree `runx-i362-q06prov` @ `a3da87687ceb7cde2ccbe88b2c3515e0c3b86825` (tree `542c20ccdc9f5f153fb1ada003a33d79ebb2eb31`), branch `task/runx-i362-q06prov` |
| Source writes | none — read-only validation |
| Predecessor | #360 terminal `BLOCKED_MISSING_EVIDENCE`: guard/currentness local E3 `ALL_ORACLES_PASS` (`verify/v0.6-service-ingress/`), external provider tuple NOT RUN |
| Host | Windows 10.0.26300 x64 + WSL2 Ubuntu (user `cc`, node v24.21.0, native dockerd 29.x), **WSL2 networking mode = `mirrored`** (`wslinfo --networking-mode`), Windows node v24.21.0 |
| Date | 2026-10-13T07:25Z – 07:47Z |

## Part 1 — credential / external-path inventory (real probes, all recorded in `inventory/`)

| # | probe | command evidence | result |
|---|---|---|---|
| I1 | provider credential env vars, Windows side (exact names: `CLOUDFLARE_API_TOKEN/KEY/ACCOUNT_ID/EMAIL/TUNNEL_TOKEN`, `CF_API_TOKEN/KEY/ACCOUNT_ID/TUNNEL_TOKEN`, `NGROK_AUTHTOKEN/API_KEY/TOKEN`, `TUNNEL_TOKEN/AUTHTOKEN`, `TAILSCALE_AUTHKEY`, `FRP_TOKEN/FRPS_TOKEN`, `CLOUDFLARE_ORIGIN_CERT`; values never printed) | `win-env-credentials.txt` | **ALL ABSENT**; no env NAME matches provider pattern |
| I2 | same exact-name probe, WSL side + rc/profile grep | `wsl-env-credentials.txt` (script `env-credentials-probe.sh` / `wsl-probes.sh`) | **ALL ABSENT**; `(none)` |
| I3 | tunnel tools on PATH, Windows (`cloudflared ngrok frpc frps tailscaled tailscale` + version + standard install dirs) | `win-tools.txt` | **ALL ABSENT** (no cloudflared/ngrok/tailscale dirs) |
| I4 | tunnel tools on PATH, WSL + standard config dirs + running processes + systemd units | `wsl-tools.txt` | **ALL ABSENT**; no tunnel processes or units |
| I5 | existing exposure of shared dev infra (how gitea/woodpecker are exposed) | `win-docker-exposure.txt`, `wsl-docker-exposure.txt`, compose `verify/woodpecker-local/docker-compose.yml` | ecf-wp-gitea `ROOT_URL=http://172.17.0.1:3000/`, `DOMAIN=172.17.0.1` — **host-port publishes only, no domain, no TLS, no tunnel**; not usable as an external provider tuple |
| I6 | public egress IP (direct + via proxy, multiple independent endpoints) | `public-ip-2.txt`, `wsl-public-ip.txt` | egress `45.192.138.104` (api.ipify.org / members.3322.org / cloudflare trace agree; identical from Windows and WSL — mirrored mode shares the host egress). **Egress ≠ inbound**: no router/NAT port-forward control, no external vantage available to demonstrate inbound reachability |
| I7 | GitHub secrets (potential provider credentials) | `gh-secrets-2.txt` | repo Actions secrets `{"total_count":0,"secrets":[]}` (rc=0); org secrets 404. GitHub API **cannot return secret values by design** — confirmed unreadable even if any existed |
| I8 | DNS/domain control (hosted-zone credentials: AWS/DO/DNSimple/Hetzner/GoDaddy/Name.com/Vercel/Netlify; `aws`/`wrangler` CLI) | `dns-domain-control.txt` | **ALL ABSENT**; no managed domain, no hosted zone, no registrar tooling on this host |

**Inventory verdict: branch (b).** No Cloudflare (or any other ingress provider) credential, no
tunnel tooling, no managed domain, no DNS control, and no inbound-capable path exists on this
host. Per RELEASE-HOLD remediation #3 ("Without provider/domain credentials no external E3 can
be executed"), the **real external provider E3 is NOT executable here** — recorded truthfully as
the Q07 negative evidence: exactly what is missing is an approved temporary domain + provider
profile (e.g. Cloudflare tunnel token + a zone this program controls).

## Part 2 — strongest feasible LOCAL external-path upgrade (DIAGNOSTIC ONLY, not release qualification)

To close the biggest process gap of the #360 predecessor (its external client was another
container on the *same* WSL dockerd kernel), this run re-executed the guard/currentness oracles
with the client compartment being a **Windows host process — a separate OS kernel and separate
TCP stack** — connecting over real TCP to the guard bound inside WSL (WSL2 `mirrored` mode,
LAN-IP path `http://192.168.100.245:18091`, first-probe RTT 53 ms; loopback fallback unused).

Topology (per `events.ndjson`, torn down at the end):

```
Windows host client (client-external.mjs, node v24.21.0, Windows TCP stack)
   │  real TCP over WSL2 mirrored networking (LAN IP :18091)
   ▼
q06p guard  = REAL createV06CellIngressGuard (packages/network/src/v06-ingress-guard.ts)
   │ fresh POST /currentness per request + 400-500ms stream revalidation
   ▼
q06p CP     = REAL createV06IngressCurrentnessReader over REAL SqliteStore
              (packages/control-plane/src/v06-ingress-currentness.ts), CAS rollover
   ▼
q06p-worker = node:24-alpine container on isolated bridge q06pnet 172.31.204.0/24,
              ZERO published ports, request-counting server (`docker logs` = hit counter)
```

### Oracle results — `LOCAL_EXTERNAL_PATH_DIAGNOSTIC_PASS` (`client-events.ndjson`, `client-result.json`, `e3-result.json`)

| # | oracle (remediation #3 / Q06 tests) | observed |
|---|---|---|
| H1 | stable endpoint through guard | 2x `200` body exactly `worker-response-v1\n` over Windows→WSL TCP (latency 7 ms / 10 ms) |
| H2 | per-request CP currentness | CP read counter `before=4 after=5` for one request — fresh read every request, no success cache |
| H8 | authenticated policy | unauthenticated caller (harness classification header) → `503 POLICY_DENIED` **while the route is still current** — deny is policy, not staleness |
| H5 | existing stream revocation + revalidation | live stream cut at chunk **4 of 100** (natural end 40 s away) 1612 ms after `POST /roll` epoch→4 / route_generation→8 |
| H3 | epoch rollover + FAILED provider withdraw → old route deny, never hits retired execution | harness stub `withdrawRoute=false` (D-09e failure condition; no real provider exists — disclosed); old route → `503 EXPOSURE_STALE` on repeat requests; **worker hit-count audit via `docker logs q06p-worker`: after_ready=1, final=5, expected=5** — every denied request and the stream added ZERO worker hits; retired execution never invoked |
| H7 | provider receipt never implies HEALTHY | stub receipt `observed_health=healthy` ignored — guard still `503 EXPOSURE_STALE` |
| H4 | CP outage | `503 INGRESS_UNAVAILABLE` immediately — deny, never stale-allow |
| H6 | Worker has no public IP / no bypass | `docker port q06p-worker` empty; direct `http://172.31.204.20:8080` from the Windows compartment → `TimeoutError` (no route into the docker bridge subnet); only ingress is the guard |

WSL-side bootstrap evidence: `events.ndjson` (`ENV`, `READY` three-element probe: strict body
form `^worker-response-v1\n$` + CP reads `^\d+$` ≥1 + worker request-log lines ≥1; `H3` hit-count
audit; `CLEANUP`), `e3-result.json`, `bootstrap.log`.

## Truthful disclosures

- **The real external provider tuple is NOT RUN.** No Cloudflare/other provider credential or
  domain exists here (Part 1). The failed-withdraw condition is exercised faithfully at the
  provider boundary (stub `withdrawRoute=false`), exactly as in #360; there is no real tunnel
  transport, no DNS/domain control, and no internet-reachable endpoint in this evidence.
- **The Windows→WSL path is a real cross-OS-boundary TCP path but NOT an independent physical
  host path**: WSL2 `mirrored` mode shares the host's interfaces and egress IP. It proves the
  guard/currentness behavior under a second, independent network compartment (separate kernel +
  TCP stack), nothing more.
- The guard's reverse proxy, the CP HTTP surface, and the client are harness transport
  (evidence-dir code); all admission/currentness decisions come from the unmodified product
  guard + currentness reader over a real SqliteStore.
- `public_visibility_approved=false` and `visibility=authenticated` throughout; the unauthenticated
  negative (H8) is expressed via a harness classification marker documented in `guard-server.mts`.
- Exposure remains **UNAVAILABLE**; this diagnostic must never be cited as a provider
  qualification or release PASS.

## Disposition

```ini
DISPOSITION=BLOCKED_MISSING_EVIDENCE
EXTERNAL_PROVIDER_E3=NOT_RUN_NO_CREDENTIALS
LOCAL_EXTERNAL_PATH_DIAGNOSTIC=LOCAL_EXTERNAL_PATH_DIAGNOSTIC_PASS
RELEASE_QUALIFIED=NO
EXPOSURE_STATE=UNAVAILABLE
Q07_PROPAGATION=HOLD_FOR_CJ6_EXTERNAL_EXPOSURE
```

## Remaining gap for CJ6 / RELEASE-HOLD remediation #3 (precise)

1. Approved temporary domain + real provider profile (e.g. Cloudflare zone + tunnel token, or
   equivalent) provisioned by the program — nothing on this host satisfies it (I1–I4, I7, I8).
2. With those: internet-reachable stable endpoint through the guard (real tunnel transport),
   real DNS record under program control, authenticated/public policy exercised from a genuinely
   external vantage (not the same machine / LAN).
3. Real provider withdraw (and its failure) observed on the provider API, not a stub boundary.
4. Real provider/tunnel outage + recovery (false-health detection against a real provider),
   provider-side cleanup receipts.
5. Re-run of the H1–H8 oracle set with 1–4 so the external tuple is executed, then
   `QUALIFIED_EXTERNAL_PROVIDER` or `NOT_QUALIFIED_DISABLED` can be recorded.

## Cleanup record

- q06p-worker container removed (rc=0), q06pnet network removed (rc=0), guard/CP processes
  killed; `docker ps -a | grep q06p_` → none; ports 18080–18100 free (`inventory/post-docker-ps.txt`).
- Shared services before/after preserved: `postgres-18`, `verdaccio-npm-cache`,
  `woodpecker-agent-local` up; `seaweedfs` Exited (was already Exited before the run, untouched);
  `ecf-wp-gitea-1` / `ecf-wp-woodpecker-server-1` up (their restart timestamp during the window
  comes from another concurrent session, not this task — this run only created `q06p*` resources).
- No real external service was touched (none existed to touch); no secret value was ever printed.
