# verify/v0.6-service-ingress — Q06 (#360) Service/Ingress currentness evidence

## Binding

| field | value |
|---|---|
| Task | #360 Q06 real Service/Ingress currentness qualification |
| Claim | `Q06VAL-20261012T164052Z-676FBC1` (posted before any test) |
| Source baseline | `planning/v0.6-task-dag` @ `676fbc1bf8c38c13c0e96ef8582e0c9a267eb4d6`, tree `bccda136fe16f56e284929e3ae0a9d683aad9bd1` |
| Source writes | none — read-only validation |
| Host | WSL2 Ubuntu 26.04.1 root, native dockerd 29.1.3 (user-defined bridges isolated), Node v24.21.0; guard/CP processes on the Linux host |
| Date | 2026-10-12T19:43Z |

## Real topology (per run, torn down in `events.ndjson` CLEANUP)

```
q06-worker  busybox httpd on q06net (172.31.202.0/24) — ZERO published ports
q06-client  busybox on the isolated q06ext bridge (can only reach the guard's
            published port via host-gateway)
P1  CP currentness source: REAL createV06IngressCurrentnessReader over a REAL
    SqliteStore (v0.6 exposure/service records created and CAS-updated through
    the store's own APIs; env/owner/execution/live-agent projections supplied
    by the harness rig — same shapes the X01 suite pins)
P2  guard endpoint: REAL createV06CellIngressGuard (G01) behind a harness
    reverse proxy (D-09d's "controlled Cell reverse-proxy ingress"), one FRESH
    CP read per request, stream revalidation every 500ms with hard socket cut
```

## Oracle results — `ALL_ORACLES_PASS` (events.ndjson / e3-result.json)

| # | oracle (Issue #360 / D-09d-e / CJ6) | observed |
|---|---|---|
| G1 | stable endpoint through guard | external client → guard → private worker: `worker-response-v1` (twice) |
| G2 | per-request CP currentness | CP read counter 0→2 for 2 requests (no success caching) |
| G3 | forced epoch rollover + FAILED provider withdraw | provider stub `withdrawRoute=false` (tunnel "stays up"); old endpoint → **503 `EXPOSURE_STALE`** |
| G4 | CP outage | new requests → **503 `INGRESS_UNAVAILABLE`** (deny immediately, never stale-allow) |
| G5 | existing stream revocation | rollover mid-stream → connection cut after 4 chunks (stream's natural end is much later) |
| G6 | no direct Worker bypass | worker container IP from q06ext → **timeout** (bridge isolation); `docker port` empty |
| G7 | provider receipt never implies HEALTHY | stub receipt `observed_health=healthy` ignored — guard still denies on stale currentness |

Named local suites on the exact tree were exercised through the shared
validation runs (control-plane 642P incl. `v06-ingress-currentness`,
network 217P incl. guard/provider tests — see Q01/Q03 suite logs).

## Truthful disclosures

- **External provider tuple NOT RUN**: no Cloudflare (or other ingress
  provider) credentials/domain exist on this host. The failed-withdraw oracle
  is exercised faithfully at the provider boundary (`withdrawRoute` returns
  false — exactly the D-09e failure condition); the real internet-facing
  tunnel transport was not executed. Exposure therefore stays UNAVAILABLE
  for production; this evidence qualifies the guard/currentness mechanism
  itself on a real network path, not the chosen external provider.
- The guard's reverse proxy and P1's HTTP surface are harness transport
  (evidence-dir code); ALL admission/currentness decisions come from the
  unmodified product guard + currentness reader.
- Worker "no inbound public IP" is modeled as zero-published-ports on an
  isolated bridge (no route from the external network except through the
  guard); the netns-level bypass denial for workers is proven separately in
  the Q03 E3.

## Disposition

`BLOCKED_MISSING_EVIDENCE` for the full external-route qualification (the
chosen external ingress provider tuple could not be executed — no credentials
available on this host), **with the guard currentness core proven
local-real**: epoch rollover, failed withdraw, CP outage, stream revocation,
no-bypass and receipt-is-not-health all held with recorded evidence. Exposure
remains UNAVAILABLE; no silent waiver and no release claim. Propagates HOLD
context to Q07 for any Frozen Product P0 journey depending on external
Service exposure.
