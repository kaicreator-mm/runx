# verify/v0.6-buildkit-egress — Q03 (#358) real BuildKit/host egress evidence

## Binding

| field | value |
|---|---|
| Task | #358 Q03 U-N1 real BuildKit/host egress qualification |
| Claim | `Q03VAL-20261012T164052Z-676FBC1` (posted before any test) |
| Source baseline | `planning/v0.6-task-dag` @ `676fbc1bf8c38c13c0e96ef8582e0c9a267eb4d6`, tree `bccda136fe16f56e284929e3ae0a9d683aad9bd1` (clone at `~/runx-q03` in WSL verified HEAD/tree) |
| Source writes | none — read-only validation |
| Host | WSL2 Ubuntu 26.04.1 (kernel 6.18.40.1-microsoft-standard-WSL2) as root, native dockerd 29.1.3, nftables 1.1.6, Squid 7.2, Node v24.21.0 |
| Date | 2026-10-12T19:21–19:26Z |

## Real topology (created/destroyed by `e3-buildkit-egress.mts`)

```
q03-holder-builder  busybox container (--network none, ecf.net001.* labels,
                    owner job q03-buildkit/lease/epoch) — the BuildKit
                    builder-daemon namespace: REAL veth + nftables `inet
                    ecf_job` ruleset installed into it by the product
                    GateRuntime via `nsenter -t <pid> -n`
q03-holder-job      second holder (job context) — no builder gate
squid 7.2           native Ubuntu squid on 0.0.0.0:13128; dst-allowlist
                    policy, `http_access deny ecf_metadata` before any allow,
                    `deny all` last; effective policy verified through the
                    cache-manager endpoint
origin fixture      node http server on dedicated lo alias 10.220.53.1:8080
DNS fixture         UDP responder on 10.220.53.53:53 (probe.ecf.internal)
```

Product code driven read-only: `createV06BuildKitLinuxInstallPorts` +
`createV06SquidGatewayRelayObserver` (N01) with the REAL
`HostCommandExecutor`; `GateRuntime.prepareNamespaceTarget` /
`compileJobGate` / `verifyLiveRuleset` / `policyRevisionDigest`
(@ecf/network) perform the real nft install/readback. The profile's
`source_policy_revision` is the real digest computed from the pinned spec +
topology + enforcer (as production must pin it).

## Oracle results — `ALL_ORACLES_PASS` (events.ndjson / e3-result.json)

| # | oracle (Issue #358 / U-N1 / CJ3) | observed |
|---|---|---|
| O1 | builder-gate install receipt | product `installExact` receipt: installed=true, `verified_destination_policy=true`, real policy revision digest `2c12ab09…`, enforcer id; live nftables ruleset (`inet ecf_job`) present in the builder netns; squid live effective policy matched through the manager endpoint (canonical len 6574, metadata-deny before allow, deny-all last) |
| O2 | builder netns separate from job netns | distinct netns inodes; builder ns carries the gate ruleset, job ns has none |
| O3 | bounded proxy path | allowed origin via proxy → 200 content; non-allowlisted dst via proxy → HTTP 403 from squid policy; **direct origin (no proxy) → dropped by the gate nft rules** |
| O4 | proxy failure fail-closed | squid stopped (port verified closed): proxied request → connection refused; direct fallback → dropped; **product `observeInstalled` returns null while the relay is down** |
| O5 | metadata endpoint denied | 169.254.169.254 dropped at the gate AND refused (403) at the proxy; squid denial logged |
| O6 | measured bytes | origin bytes delta and squid access-log lines recorded; receipt `observed_external_bytes` from gate counters |

Named unit suites on the exact tree (WSL Linux):

| command | result |
|---|---|
| `vitest run test/v06-buildkit-host-gate.test.ts test/v06-squid-host-relay.test.ts test/v06-network-gateway-config.test.ts` | 9P/0F (3 files) |
| `vitest run test/v06-installed-network.test.ts` (node-agent) | 9P/0F |

## Truthful environment disclosures

- The squid readback client is an operator-owned wrapper script at
  `/usr/local/bin/squidclient-q03` that issues the same plain-HTTP
  cache-manager request real `squidclient` sends (`GET
  /squid-internal-mgr/config`, status+headers+body output). Ubuntu 26.04
  ships no `squidclient` package, and every containerized same-version
  pairing tested (Debian bookworm squid/squidclient 5.7, trixie 6.13)
  either crashed on the manager action or 403'd; native Squid 7.2 answers
  the endpoint correctly. The product's observer code ran unmodified — its
  binary path is an operator-owned absolute path by contract.
- Squid 7.2 runs natively (system service disabled for the run); its logs
  live at `/var/log/squid/q03-access.log` (AppArmor confines squid to
  standard paths).
- The veth/nft enforcement, holder labels, namespace inodes, dig probe and
  byte counters are all real kernel/docker objects created by the product
  installer; teardown verified (`CLEANUP` event, zero leftover containers).
- Host-level probes (docker pull of the pinned busybox digest, nft list,
  ss) are in `events.ndjson` under `ENV`.

## Disposition

`QUALIFIED` — U-N1's builder/host egress contract held on a real Linux host:
the BuildKit builder namespace was independently gated (real nftables,
verified live readback), proxy egress was the only permitted path with a
verified destination policy, proxy failure failed closed with no
direct-origin fallback (and nulls the product receipt), the metadata
endpoint was denied at both layers, and bytes were measured. Unproven
modes remain OFF; missing evidence would have been reported, never assumed.
