# verify/v0.6-ingress-managed-tunnel — Q06-MANAGED-TUNNEL-E3 (#362 remediation #3)

## Binding

| field | value |
|---|---|
| Task | #362 (v0.6 Q07 version closure) — subtask **Q06-MANAGED-TUNNEL-E3** |
| Acceptance criteria | `verify/v0.6-release-qualification/RELEASE-HOLD.md` remediation #3 + controller convergence note (operator-managed stable tunnel or equivalent provider; quick tunnels only diagnostic; verify real provider-side withdraw/outage/restore + external old-route/CP-off/stream evidence) |
| Claim | `Q06T-20261013T101856Z-3375DFD` role=LOCAL_Q07_EXTERNAL_PROVIDER_VALIDATOR (posted before any test: kaicreator-mm/runx#issuecomment-6143397228 → actual id in the issue thread; claim body precedes all tests) |
| Source baseline | `planning/v0.6-task-dag` @ `3375dfd2ce155460343f31023bdc1d0370b653bf` (tree `4ab46cc1826de2b889bb99ee47681b63a161c10a`, verified == dispatch EXPECTED_TREE) |
| Source writes | none — read-only validation (only this new `verify/v0.6-ingress-managed-tunnel/` directory) |
| Predecessors | #360 (guard currentness local E3; external tuple NOT RUN) → #415 (BLOCKED_MISSING_EVIDENCE; credential inventory proved NO Cloudflare/account-based provider exists on this host; Windows→WSL diagnostic 8/8) → **this run: operator-managed real provider + genuinely external vantage** |
| Date | 2026-10-13T10:18Z claim · 12:33Z–13:00Z final oracle chain (runs 1–22 with all root causes in events.ndjson RERUN notes) |

## Result

```ini
REAL_E3=EXECUTED
E3_ORACLES=ALL_PASS (H1,H2,H8,H5,H7,H3,H1r,H4,H9,H6 = 10/10)
DISPOSITION=REAL_MANAGED_TUNNEL_EXTERNAL_VANTAGE_EXECUTED
PROVIDER=operator-managed frp 0.61.2 on independently booted Aliyun Ubuntu Build Host (i-0jl3a4wvpy4an4awj33n, cn-wulanchabu, public 8.130.176.84)
HOSTNAME=8-130-176-84.sslip.io (public magic DNS -> the program-owned EIP; no account-based DNS zone exists on this host — #415 inventory)
VANTAGE=the cloud host itself, curling the PUBLIC hostname over the real internet path
QUICK_TUNNELS=NOT_USED (controller: random per-session hostname cannot close stable CJ6)
SOURCE_WRITES=NONE
```

## Topology

```
Worker compartment = WSL2 Ubuntu host processes, bound 127.0.0.1 ONLY:
  q06t-worker  127.0.0.1:18081  counting server (retired execution exec-01 / route g7)
  q06t-worker2 127.0.0.1:18082  counting server (replacement execution exec-02 / route g8)
Product processes (all REAL product code, read-only imports):
  guard-1 127.0.0.1:18091  createV06CellIngressGuard pinned to route_generation 7 -> worker1
  guard-2 127.0.0.1:18093  createV06CellIngressGuard serving the rolled route g8 -> worker2
  CP      127.0.0.1:18092  createV06IngressCurrentnessReader over REAL SqliteStore
                           (node:sqlite — the product store has no native deps; the
                            #415 README's "better-sqlite3" wording was stale)

MANAGED TUNNEL / PROVIDER PLANE (the real external provider of this E3):
  frps 0.61.2 on the Aliyun Ubuntu Build Host:
    control 0.0.0.0:7000  (SG: workstation NAT pool /24 only)
    route g7 -> public TCP 7501, route g8 -> public TCP 7502 (SG 0.0.0.0/0 — the public ingress)
    provider admin API 0.0.0.0:7555, basic auth (SG: workstation NAT pool /24 only)
  frpc 0.61.2 on WSL: OUTBOUND-ONLY registration; the Worker compartment accepts
  no inbound anything (workers/guards loopback-only; the tunnel is the sole ingress).
```

The provider client implements the product's `V06CloudflareTunnelClient` seam
(`packages/network/src/v06-cloudflare-tunnel-adapter.ts` — "the client is
intentionally injected: credentials stay in operator/Cell configuration") over
the REAL frp control plane, wrapped by the product adapter + product boundary
functions (`ensureV06IngressProviderRoute` / `withdrawV06IngressProviderRoute`
from `packages/network/src/v06-ingress-provider.ts`). ensure/observe verify the
route FROM THE EXTERNAL VANTAGE through the real provider edge — never from
inside the Worker compartment.

## Oracles (all requests from the external vantage over the public hostname)

| # | Oracle | Result | Key evidence |
|---|---|---|---|
| H1 | stable endpoint through guard | PASS | 2× external `200` `worker-response-v1` + `x-q06t-guard: guard-q06t` via `8-130-176-84.sslip.io:7501`; product ensure → `READY` receipt |
| H2 | per-request CP currentness | PASS | CP reads before=5 after=6 for ONE external request — fresh read, no success cache |
| H8 | authenticated policy | PASS | unauthenticated caller → `503 POLICY_DENIED` while route still current (next authenticated probe `200`) |
| H5 | existing live stream revoked | PASS | external SSE cut at chunk 15/100 immediately after CP rollover to epoch 4 / route g8; revoked marker overtaken by socket destroy (disclosed) |
| H3 | epoch rollover + FAILED provider withdraw | PASS | REAL provider-boundary rejection: frps admin API DELETE → **HTTP 405** (the provider control plane refuses this withdrawal channel; no working DELETE even with good creds — measured); product → `WITHDRAW_UNCERTAIN`; frps API still lists the proxy (tunnel physically up receipt); old route → `503 EXPOSURE_STALE` ×2; retired worker hits 8==8 (never invoked) |
| H7 | provider receipt ≠ HEALTHY | PASS | paired receipts at the same moment: frps provider plane says `q06t-route-g7` ONLINE while the external request through it is `503 EXPOSURE_STALE` |
| H3d | real withdrawal | PASS | product `WITHDRAWN`; provider edge port 7501 dead (no listener; external refused in 1 ms); retired worker hits still 8 across the whole oracle; frps admin-API list lags minutes behind physical removal (disclosed receipt) |
| H1r | replacement route through product boundary | PASS | `ensureV06IngressProviderRoute` → `READY` (route g8 / lease-02 / epoch 4 / exec-02); external 200 via :7502; new-execution worker2 hits counting |
| H4 | CP outage | PASS | external → `503 INGRESS_UNAVAILABLE` immediately; restore → `200` again |
| H9 | REAL provider outage/restore | PASS | frps killed → external :7502 refused, provider client observe → null (not HEALTHY), worker2 hits unchanged; frps restarted → frpc re-registers → route healthy again |
| H6 | Worker no public IP / no bypass | PASS | workers+guards bound `127.0.0.1` only (ss receipt); external direct attempt against the workstation worker port → timeout `000` (no 200); the managed tunnel is the sole ingress (route control 200) |

## Honest disclosures (what this does and does not qualify)

- **frp is an operator-managed equivalent provider**, per the controller's
  "or equivalent provider" wording — a REAL externally-routed managed tunnel
  with a real control plane (auth-protected admin API, registration,
  deregistration, outage/restore semantics), run on independently booted cloud
  infrastructure. It is NOT Cloudflare; no Cloudflare/account-based credential
  exists on this host (#415 inventory stands).
- **Domain control is IP-lifecycle control**: `8-130-176-84.sslip.io` is public
  magic DNS resolving the program-owned public IP for the E3 window; DNS-record
  CRUD under a program-owned zone was NOT exercised (no zone exists). The
  hostname is stable for the route lifecycle (the CJ6 "stable" property holds
  per-route, not per-session like quick tunnels).
- The guard/CP/worker HTTP glue is harness transport; every admission,
  currentness, stream-revalidation, provider-ensure/observe/withdraw decision
  is made by unmodified product code.
- The failed-withdraw condition is exercised at the REAL provider boundary
  (the provider's own API refusing the withdrawal request, tunnel staying up),
  not a boolean stub.
- Worker compartment = WSL host processes bound loopback-only. The #415 form
  (containers on a docker bridge) could not be used: after this VM boot,
  host→docker-bridge TCP is broken in mirrored mode (ICMP ok,
  container↔container ok, host→container TCP times out on every bridge; worked
  in #415's boot). A WSL restart was not acceptable (sibling sessions). The
  loopback form is strictly stronger isolation-wise: zero externally addressable
  surface. Disclosed in events run4 note + driver ENV comment.

## Environment facts discovered (full provenance in events.ndjson RERUN notes)

1. wsl.exe kills the whole process tree of a session when the invocation exits;
   plain `nohup` and `cd && nohup` children die with it — `setsid` (new session,
   stdin `</dev/null`) survives across sessions (run-6/7 root cause; also the
   spawn script must hold the session ~2s past the background fork so the child
   reaches setsid — run-15).
2. wsl.exe ARG transport destroys `$(...)` command substitution and `$!`
   expansion inside `bash -c` scripts (proved minimal: identical script from a
   file expands fine; plain `$?` survives). PID handling therefore uses
   child-self-reported pid files + `xargs -r kill`, never `$(cat …)` (run-4/5).
3. WSL bash: `pkill -f` patterns always match their own carrier cmdline when
   the payload path appears in the script — replaced by port-based `fuser -k`
   spawn hygiene (run-2/3).
4. node/undici `fetch` from WSL to a Windows-loopback service TIMES OUT under
   mirrored networking while curl to the same endpoint succeeds (isolated with
   a minimal probe) — CP relocated into WSL (run-11/12).
5. WSL curl ignores the `127.*` no_proxy glob and wsl.exe eats single quotes,
   making `--noproxy '*'` a shell glob over /root's files — all bypasses are
   the unquoted `--noproxy 127.0.0.1` (run-10..14).
6. Workstation egress IP rotates inside its NAT pool (`45.192.138.104 → .172`,
   measured) — /32 SG rules silently drop traffic; widened to the pool /24.
7. frps admin-API proxy list lags minutes behind physical proxy removal;
   withdrawal authority = edge port dead + external refused (WITHDRAW receipts).

## Cost & provider identity

- frps ran on the SAME spot instance as the Q02 sibling run (no extra compute);
  Q06 traffic < 10 MB. Instance released at the end — see the Q02 evidence dir
  `teardown.json` (zero-residual receipts for the whole cloud footprint).

## Cleanup receipt

- WSL: frpc killed, workers/guards/CP killed by port (`ss` listeners LEFT:
  `NONE`), pid/log files removed — `e3-result.json` `cleanup`.
- HOST_B: frps killed (`NO_FRPS`), `/root/q06t` removed; SG rules released with
  the security group at `host-b.mjs teardown` (receipt in the Q02 dir).

## Files

- `e3-managed-tunnel.mts` — driver (product provider adapter + boundary + guards/CP orchestration + external vantage oracles)
- `guard-server.mts` — REAL createV06CellIngressGuard harness (two route generations; loopback-only; pid self-report)
- `cp-server.mts` — REAL createV06IngressCurrentnessReader over REAL SqliteStore (node:sqlite) + /roll /fail /restore /hits control surface
- `worker-server.cjs` — counting workers (hit-counter authority; .cjs because the worktree package.json is type:module)
- `events.ndjson` — append-only: claims/provisioning, runs 1–22 root-cause notes, oracle raw outputs, provider-plane receipts, cleanup
- `e3-result.json` — final verdict/disposition/provider identity/cleanup

## Reproduce

```bash
# prerequisites: HOST_B provisioned (see ../v0.6-nfs-fence-phys/host-b.mjs setup),
# frps at /usr/local/bin/frps on HOST_B + frpc at /usr/local/bin/frpc in WSL
# (both frp 0.61.2 linux_amd64), WSL docker engine NOT required by this run
node --experimental-transform-types verify/v0.6-ingress-managed-tunnel/e3-managed-tunnel.mts
```
