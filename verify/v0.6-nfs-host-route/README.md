# verify/v0.6-nfs-host-route — Q03 successor (#362 RELEASE-HOLD remediation #2) dedicated Cell/NFS host-route E3

## Binding

| field | value |
|---|---|
| Task | #362 subtask Q03-E3-SUCCESSOR (ROLE=LOCAL_Q07_NFS_HOST_ROUTE_NETWORK_VALIDATOR) |
| Claim | `Q03R-20261013T073423Z-A3DA876` (posted before any test: kaicreator-mm/runx#362 comment-6140646767) |
| Source baseline | exact `a3da87687ceb7cde2ccbe88b2c3515e0c3b86825`, tree `542c20ccdc9f5f153fb1ada003a33d79ebb2eb31` (WSL clone `~/runx-q03r`, HEAD/tree verified in `setup-stdout.log` and in the run's `ENV identity` event) |
| Source writes | none — read-only validation |
| Host | WSL2 Ubuntu, kernel `6.18.54.1-microsoft-standard-WSL2`, native dockerd `29.1.3`, nftables `1.1.6`, native Squid `7.2`, Node `v24.21.0`, root; driver run with `node --experimental-transform-types` |
| Date | 2026-10-13T08:25–08:26Z (final run) |
| Resource namespace | ALL resources `q03r_*` / port **13138** (NOT the #358 predecessor's 13128) / lo aliases `10.220.79.1`+`10.220.79.53` / cell net `172.31.79.0/24` / gate veth seq 249 (`10.221.249.0/30`) — independent of #358 (10.220.53.x, seq 233) and of sibling agents q02f_/q06p_/q07r_ |

## Verdict

**`QUALIFIED_LOCAL_NFS_HOST_ROUTE`** — all six remediation-#2 oracles passed on a real, dedicated, independently-named NFS/Cell host route (events.ndjson / e3-result.json). This is a local single-kernel qualification of the host-route network contract only; it does not upgrade CJ3's cross-host or full-protocol scope, and it does not lift the release HOLD by itself.

## Real topology (created/destroyed by `e3-nfs-host-route.mts`)

```
q03r-host        busybox holder (--network none, ecf.net001.* owner labels,
                 job q03r-nfshost/q03r-lease-1/epoch 1) — the DEDICATED
                 NFS/Cell host netns; product GateRuntime.prepareNamespaceTarget
                 installed the real nft `inet ecf_job` ruleset into it via
                 `nsenter -t <pid> -n` (receipt enforcer_id ecf-enf-q03r)
q03r-nfsclient   privileged container sharing q03r-host's netns
                 (--network container:q03r-host) — the real kernel nfs4 mount
                 TRAVERSES the gate
q03r-ganesha     172.31.79.11 on q03r-nfsnet (q05-ganesha image: ubuntu 24.04 +
                 nfs-ganesha + nfs-ganesha-vfs + rpcbind + nfs-common) —
                 NFSv4.1 private export /ws, Access_Type=NONE except CLIENT
                 blocks for 172.31.79.0/24 and 10.221.249.0/30 (ganesha-q03r.conf)
squid 7.2        OWN native instance on 0.0.0.0:13138 (/root/q03r/squid.conf):
                 dst-allowlist (10.220.79.1), `http_access deny ecf_metadata`
                 before every allow, `deny all` last; live effective policy
                 verified through the cache-manager endpoint (canonical len 6547)
origin fixture   node http server on lo alias 10.220.79.1:8080
DNS fixture      UDP responder on lo alias 10.220.79.53:53 (probe.q03r.ecf.internal)
```

## Product face under test (read-only, unmodified)

- `cell_host` is a first-class network context: `V06NetworkContextSchema` (`packages/contracts/src/v06-network.ts`) + `admitV06NetworkEffect` (context mismatch → `WRONG_CONTEXT`).
- `qualifyV06NetworkEffect` (`packages/control-plane/src/v06-network-effect.ts`) qualifies the cell_host route with an `http` binding ("Cell storage host is not a Job dependency relay"), install receipt + fresh `observeInstalled` re-read + admission, fail-closed.
- `compileV06GatewayConfig` (`v06-network-gateway-config.ts`) REFUSES to reuse the Job squid profile for cell_host — observed live: `"v0.6 Cell-host network requires separate trusted host route"`.
- Real enforcement core: `GateRuntime.prepareNamespaceTarget` / `compileJobGate` / `verifyLiveRuleset` / `policyRevisionDigest` / `parseGateCounters` (`@ecf/network`) + `createV06SquidGatewayRelayObserver` (real cache-manager readback).
- All imported product modules are byte-identical to the #358 Q03 commit (`git diff 676fbc1..a3da876` on the touched files is empty), so the predecessor's recorded receipt digest is recomputable: **recomputed `2c12ab09afae…` == recorded `2c12ab09afae…`** (product `policyRevisionDigest` over #358's pinned intent).

**Operator seam (disclosed):** the product ships no cell-host enforcer factory (`createV06BuildKitLinuxInstallPorts` hard-refuses non-builder contexts, and its header documents "X01 alone may compose/configure this on the trusted deployment host"). This driver composes the cell-host route installer from the SAME exported product mechanisms (`createCellHostRouteInstallPorts` inside the driver): holder-label owner check, `network_context:"cell_host"` + http-only binding, real `GateRuntime` install, real relay observation, receipt assembled via `V06NetworkEffectReceiptSchema` — with `observed_cell_bytes` carried from the gate's `ecf:allow:internal` counter (the NFS storage leg) instead of a hardcoded 0. Qualification, schemas and admission remain 100% product code.

## Oracle results — `QUALIFIED_LOCAL_NFS_HOST_ROUTE` (all raw output in events.ndjson)

| # | oracle (remediation #2 / dispatch B / U-N1 / CJ3) | observed |
|---|---|---|
| O1 | host-path enforcement + effective network revision + independence | `qualifyV06NetworkEffect(cell_host/http)` → **QUALIFIED**; receipt installed=true, verified_destination_policy=true, enforcer ecf-enf-q03r; live netns nft carries `ecf:policy-rev=1bbbd10b0b94808d` (exact product readback). Negatives: installer rejects a `buildkit_builder` profile on this route; `admitV06NetworkEffect` → `{admitted:false, reason:"WRONG_CONTEXT"}`. Unauthorized direct dsts DROPPED (origin direct `wget … RC=1`; foreign 203.0.113.10 direct `RC=1`) |
| O2 | source integrity | Real `mount -t nfs4 -o vers=4.1,sec=sys 172.31.79.11:/ws` from INSIDE the gated netns (privileged client sharing the holder netns) → gated readback sha256 `467dacd9e71f83d6…` == server-side seed sha256, 5536B exact; gated-route write verified server-side (canary `d3351fe1…` == `printf`-computed hash); proxied origin content sha256 `9a74b024…` == served-body hash (86B) |
| O3 | metadata deny | gate level: direct `wget http://169.254.169.254/…` timed out dropped, gate counter `metadataDropBytes=300` (5 packets); proxy level: `HTTP/1.1 403 Forbidden` from squid (no no_proxy bypass — request really traversed squid); squid access log metadata denials=1 |
| O4 | bounded origin/proxy | allowlisted origin via proxy → 200 + exact content (`q03r-origin-content path=/npm/express …`, RC=0); non-allowlisted dst via proxy refused by squid policy (RC≠0); squid `TCP_DENIED` logged |
| O5 | proxy-down fail-closed | squid stopped (port 13138 listeners=0, targeted shutdown of THIS instance only): proxied request → `can't connect … Connection refused`; direct fallback → still DROPPED by the gate; product `observeInstalled` → **null** |
| O6 | measured bytes | dual source: origin served delta 77B, squid access-log origin lines 3, gate `ecf:allow:egress-proxy` counter 11595B == receipt `observed_external_bytes` 11595; NFS storage leg counted by the gate internal-allow counter: 23436B/85 packets == receipt `observed_cell_bytes` 23436 |

## Distinctness from the #358 BuildKit/Job netns evidence

1. **Digest independence (cryptographic):** this route's `source_policy_revision` = `1bbbd10b0b94808d…` ≠ recomputed #358 digest `2c12ab09afae…` (different topology seq/resolver/proxy `10.221.249.1:13138`/internalCidrs/enforcer id). The #358 recomputation proves the comparator itself is faithful.
2. **Instance independence:** separate holder container/netns (`q03r-host`, inode 4026533177 in the final run), separate squid instance (port 13138, own config/log/authority id `q03r-squid-authority`), separate enforcer id `ecf-enf-q03r`, separate origin/DNS/lo-alias space.
3. **Context isolation (product-enforced):** `compileV06GatewayConfig` refuses the Job squid profile for cell_host; the route installer refuses builder-context profiles; `admitV06NetworkEffect` returns `WRONG_CONTEXT` for a cross-context receipt — a #358-style builder receipt can never qualify this route.

## Honest disclosures

- **Docker 29 raw-PREROUTING anti-spoof provisioning (root-caused via the debug-*.sh scripts kept here):** docker installs `-t raw -A PREROUTING -d <container-ip>/32 ! -i <its bridge> -j DROP` per container. The NFS-host route's storage traffic arrives on the gate veth (not the storage bridge) and was blackholed BEFORE FORWARD. The driver installs two scoped operator ACCEPT rules — `-t raw -I PREROUTING 1 -s 10.221.249.0/30 -d 172.31.79.11/32 -j ACCEPT` and `-I DOCKER-USER 1 -s 10.221.249.0/30 -d 172.31.79.0/24 -j ACCEPT` — then asserts their presence (`host_route_provision` event) and removes both in cleanup. This is host-routing provision for the approved internal storage leg; the GATE still meters/bounds the path (internalCidrs; O6 counts its bytes).
- **squidclient shim:** Ubuntu ships no squidclient package; `/usr/local/bin/squidclient-q03r` (operator-owned, driver-created, removed at teardown) issues the same plain-HTTP cache-manager GET real squidclient sends; the product observer's canonicalizer stays authoritative. Same approach as #358.
- The NFS ready probe is a CAPABILITY probe (bridge-side real mount + sha256 of the seed) executed before any oracle; the oracle itself re-does the mount THROUGH the gated route.
- `debug-*.sh` / `debug-print-ruleset.mts` / `q03r-ruleset.nft` are the root-cause investigation trail (docker raw-DROP discovery); `setup-stdout.log` / `run-stdout.log` are the full console captures. Earlier failed attempts (2 assertion bugs, 1 missing `nc` binary in the ubuntu client image, the docker raw-DROP blackhole) are part of the honest history — the final verdict comes only from the recorded final run.
- The gate compiler's identity type is Job-shaped (`jobId/leaseId/epoch`); the holder carries `owner-kind=job` labels for the holder-current check while the PROFILE's `network_context:"cell_host"` is what semantically marks this as the Cell-host route.

## Cleanup (verified after the run)

`cleanup.rcs=[0,0,0,0,0]`, `leftoverQ03rContainers=0`; lo aliases removed; raw/DOCKER-USER provision rules removed (`raw_rules=0`, DOCKER-USER empty); `/root/q03r` + shim removed. Shared services verified intact AFTER the run on both engines: Windows `postgres-18 (healthy)`, `verdaccio-npm-cache`, `woodpecker-agent-local` (seaweedfs stopped-by-design, untouched); WSL `ecf-wp-*`, buildx builders, and sibling `q02f-*` containers untouched.

## Local gate

`tools/task-check.sh <worktree>` after commit: **全绿, exit 0** — lint+typecheck+test (`Test Files 168 passed | 6 skipped (174)`, `Tests 2197 passed | 86 skipped (2284)`); the raw log is gitignored (`.log`) and kept only in the local evidence directory. Worktree pushed nowhere; no task-done performed.
