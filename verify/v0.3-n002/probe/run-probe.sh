#!/bin/bash
# run-probe.sh — N002 F3 mechanism probe orchestrator (host side, disposable).
#
# Brings up the emulated-VPC two-container topology (worker + egress host),
# generates per-job gate configs through the REAL @ecf/network modules, then
# executes the N2-P01..P10 scenario matrix + the #78-review repair negatives
# (exact-readback tamper, watchdog bound proof, meter/action failure
# injections, installer cost precondition, hostile metadata topology, all-class
# metadata negatives, real throttle) against the real Linux kernel
# (netns / veth / nftables / squid / dnsmasq / real packets) and collects a
# sanitized evidence bundle. Response bodies are NEVER recorded; metadata is
# probed status-only (R001 evidence discipline).
#
# P2-3 protocol: the run REFUSES to start from a dirty tracked tree; it
# records its exact git HEAD/tree, the executed probe-source digests and the
# generated dist-config digests, and every artifact in the run directory is
# covered by SHA256SUMS.
#
# usage: bash verify/v0.3-n002/probe/run-probe.sh [evidenceRunId]
set -uo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"                # verify/v0.3-n002
REPO="$(cd "$ROOT/../.." && pwd)"                       # repo root
PROBE="$ROOT/probe"
DIST="$ROOT/dist"
RUNID="${1:-run-$(date -u +%Y%m%dT%H%M%SZ)}"
EV="$ROOT/evidence/$RUNID"
RAW="$EV/raw"
NET=ecf-n002-vpc
WORKER=ecf-n002-worker
EGRESS=ecf-n002-egress
WIP=172.28.0.2
EIP=172.28.0.3
mkdir -p "$EV" "$RAW" "$DIST"
DIST_W=$(cygpath -w "$DIST" 2>/dev/null || echo "$DIST")
PROBE_W=$(cygpath -w "$PROBE" 2>/dev/null || echo "$PROBE")

FAILURES=0
PASSCOUNT=0
note() { printf '%s %s\n' "$(date -u +%H:%M:%S)" "$*"; }
json_str() { printf '%s' "$1" | sed 's/\\/\\\\/g; s/"/\\"/g' | tr '\n\r' '  '; }
ev() { # case step obs(raw-json or string)
  local obs="${3:-}"
  if [ "${obs:0:1}" = "{" ] || [ "${obs:0:1}" = "[" ]; then
    printf '{"at":"%s","case":"%s","step":"%s","obs":%s}\n' \
      "$(date -u +%Y-%m-%dT%H:%M:%S.000Z)" "$1" "$2" "$obs" >> "$EV/evidence.jsonl"
  else
    printf '{"at":"%s","case":"%s","step":"%s","obs":"%s"}\n' \
      "$(date -u +%Y-%m-%dT%H:%M:%S.000Z)" "$1" "$2" "$(json_str "$obs")" >> "$EV/evidence.jsonl"
  fi
}
check() { # case step expect actual
  if [ "$4" = "$3" ]; then
    ev "$1" "$2-PASS" "{\"expect\":\"$3\",\"got\":\"$4\"}"; note "PASS $1 [$2]"; PASSCOUNT=$((PASSCOUNT+1))
  else
    ev "$1" "$2-FAIL" "{\"expect\":\"$3\",\"got\":\"$4\"}"; note "FAIL $1 [$2] expect=$3 got=$4"; FAILURES=$((FAILURES+1))
  fi
}
# Git-Bash rewrites POSIX-looking tokens inside docker exec command strings
# (e.g. /probe/x -> C:/Program Files/Git/probe/x); disable per-invocation only,
# because host-side git/docker/node still need normal path translation.
w() { MSYS_NO_PATHCONV=1 MSYS2_ARG_CONV_EXCL='*' docker exec "$WORKER" bash -c "$*"; }
e() { MSYS_NO_PATHCONV=1 MSYS2_ARG_CONV_EXCL='*' docker exec "$EGRESS" bash -c "$*"; }
ns_of() { w "jq -r '.addr.netns' /dist/$1/gate.json"; }

# status-only probes (no response bodies ever recorded) -----------------------
wprobe() { # job url [extra curl args...] -> "HTTP_CODE|ERRMSG"
  # Production parity: a job step INHERITS the scoped proxy env (like the
  # woodpecker env injects http_proxy). The netns nft rules are the actual
  # gate — wprobe_direct proves the no-env adversarial path is dropped.
  local job=$1 url=$2; shift 2
  docker exec "$WORKER" bash -c "
    ns=\$(jq -r '.addr.netns' /dist/$job/gate.json)
    px=\$(jq -r '.addr.proxyEnv // empty' /dist/$job/gate.json)
    if [ -n \"\$px\" ]; then export http_proxy=\"\$px\" https_proxy=\"\$px\"; fi
    ip netns exec \"\$ns\" curl -sS -o /dev/null $* -w '%{http_code}|%{errormsg}' --max-time 8 '$url' 2>/dev/null" || true
}
wprobe_direct() { # adversarial: proxy env cleared + --noproxy
  local job=$1 url=$2; shift 2
  docker exec "$WORKER" bash -c "
    ns=\$(jq -r '.addr.netns' /dist/$job/gate.json)
    ip netns exec \"\$ns\" env -u http_proxy -u https_proxy -u HTTP_PROXY -u HTTPS_PROXY \
      curl --noproxy '*' -sS -o /dev/null $* -w '%{http_code}|%{errormsg}' --max-time 8 '$url' 2>/dev/null" || true
}
code_of() { printf '%s' "$1" | cut -d'|' -f1; }
err_of() { printf '%s' "$1" | cut -d'|' -f2-; }

counters() { # job -> compact json from the LIVE packet counters (both directions)
  w "ip netns exec \"\$(jq -r '.addr.netns' /dist/$1/gate.json)\" nft -j list ruleset | \
     jq -c '{externalBytes: ([.nftables[]? | select(.rule?) | .rule | select((.comment // \"\") | startswith(\"ecf:allow:egress-proxy\")) | .expr[]? | .counter.bytes // 0] | add // 0), metadataDropPackets: ([.nftables[]? | select(.rule?) | .rule | select((.comment // \"\") == \"ecf:deny:metadata\") | .expr[]? | .counter.packets // 0] | add // 0)}'"
}

start_squid() { # job — per-job scoped squid on the egress host
  e "pip=\$(jq -r '.addr.proxyIp' /dist/$1/gate.json); pport=\$(jq -r '.addr.proxyPort' /dist/$1/gate.json)
     ip addr add \"\$pip/32\" dev eth0 2>/dev/null || true
     mkdir -p /var/spool/squid-$1 /var/log/squid
     chown -R squid:squid /var/spool/squid-$1 /var/log/squid 2>/dev/null || chown -R nobody:nogroup /var/spool/squid-$1 /var/log/squid
     # instance wrapper: the generated policy config stays deterministic/pure;
     # per-instance runtime state (pidfile/spool/log) is added at deploy time.
     printf 'include /dist/$1/squid.conf
pid_filename /var/run/squid-$1.pid
coredump_dir /var/spool/squid-$1
cache_log /var/log/squid-$1-cache.log
' > /dist/$1/squid-instance.conf
     squid -N -f /dist/$1/squid-instance.conf -z >/dev/null 2>&1 || true
     nohup squid -N -f /dist/$1/squid-instance.conf >>/var/log/squid-$1.out 2>&1 &
     for i in \$(seq 1 30); do netstat -tln 2>/dev/null | grep -q \":\$pport \" && break; sleep 0.3; done
     netstat -tln 2>/dev/null | grep -q \":\$pport \" && echo SQUID_UP || (echo SQUID_DOWN; head -8 /var/log/squid-$1.out /var/log/squid-$1-cache.log)"
}
stop_squid() { e "p=\$(cat /var/run/squid-$1.pid 2>/dev/null); [ -n \"\$p\" ] && kill \$p 2>/dev/null; true"; }

dns_mode() { e "kill \$(cat /run/dnsmasq.pid) 2>/dev/null; sleep 0.3; dnsmasq --conf-file=/etc/dnsmasq-$1.conf --pid-file=/run/dnsmasq.pid; sleep 0.3; echo DNS_$1"; }
restart_squids() { # flush squid DNS caches after a resolver flip
  for job in "$@"; do
    # the running instance's cmdline contains its instance conf path
    # kill by pidfile (pkill -f would match this very shell's cmdline)
    e "p=\$(cat /var/run/squid-$job.pid 2>/dev/null); [ -n \"\$p\" ] && kill \$p 2>/dev/null; sleep 0.5; rm -f /var/run/squid-$job.pid; nohup squid -N -f /dist/$job/squid-instance.conf >>/var/log/squid-$job.out 2>&1 &"
    for i in 1 2 3 4 5 6 7 8 9 10; do
      e "netstat -tln 2>/dev/null | grep -q \":\$(jq -r '.addr.proxyPort' /dist/$job/gate.json) \"" && break
      sleep 0.5
    done
  done
  sleep 1
}

# monitor control: (re)start/stop the enforcement daemon with an optional
# PATH-injected broken-nft shim for the P1-4 failure negatives. The PATH is
# set EXPLICITLY (container paths only) so no host PATH can leak in.
mon_start() { # [shimdir]
  w "mkdir -p /run/ecf; PATH=\"${1:+$1:}/usr/sbin:/usr/bin:/sbin:/bin\" nohup bash /probe/enforcer.sh monitor >> /run/ecf/daemon.out 2>&1 & echo \$! > /run/ecf/enforcer.pid"
}
mon_stop() { w "kill \$(cat /run/ecf/enforcer.pid) 2>/dev/null" >/dev/null 2>&1 || true; }

# host-side extraction from the compact counters json (no jq on the host)
ext_of() { printf '%s' "$1" | sed -n 's/.*"externalBytes":\([0-9]*\).*/\1/p'; }

# =============================================================================
# P2-3: exact-HEAD execution gate — refuse to run from a dirty tracked tree.
# =============================================================================
DIRTY=$(git -C "$REPO" status --porcelain --untracked-files=no | wc -l | tr -d '[:space:]')
if [ "$DIRTY" != "0" ]; then
  note "FATAL: tracked tree has $DIRTY modified file(s) — commit first (exact-HEAD execution, P2-3)"
  git -C "$REPO" status --porcelain --untracked-files=no | head -20
  exit 1
fi
PROBE_HEAD=$(git -C "$REPO" rev-parse HEAD)
PROBE_TREE=$(git -C "$REPO" rev-parse 'HEAD^{tree}')

note "== N002 F3 mechanism probe — $RUNID =="
ev meta run-start "{\"runId\":\"$RUNID\",\"probePackHead\":\"$PROBE_HEAD\",\"probePackTree\":\"$PROBE_TREE\",\"dirtyTrackedFiles\":$DIRTY,\"execProtocol\":\"clean-committed-exact-HEAD (P2-3)\"}"
# bind the EXECUTED probe/network source bytes to the committed HEAD
git -C "$REPO" ls-tree -r HEAD -- packages/network verify/v0.3-n002 > "$RAW/source-tree.txt"
: > "$RAW/probe-source.sha256"
for f in probe/run-probe.sh probe/enforcer.sh probe/watchdog.sh probe/job-run.sh probe/gen-configs.ts probe/cross-verify.ts; do
  printf '%s  %s\n' "$(git -C "$REPO" show "HEAD:verify/v0.3-n002/$f" | sha256sum | cut -d' ' -f1)" "$f" >> "$RAW/probe-source.sha256"
done

# 1) environment --------------------------------------------------------------
note "building probe images"
docker build -q -t ecf-n002-worker:local -f "$ROOT/docker/worker.Dockerfile" "$ROOT/docker" >"$RAW/worker-image.txt"
docker build -q -t ecf-n002-egress:local -f "$ROOT/docker/egress.Dockerfile" "$ROOT/docker" >"$RAW/egress-image.txt"
docker network create --subnet 172.28.0.0/24 "$NET" >/dev/null 2>&1 || true
docker rm -f "$WORKER" "$EGRESS" >/dev/null 2>&1 || true
docker run -d --name "$WORKER" --privileged --network "$NET" --ip "$WIP" \
  -v "$DIST_W":/dist -v "$PROBE_W":/probe ecf-n002-worker:local >/dev/null
docker run -d --name "$EGRESS" --network "$NET" --ip "$EIP" --cap-add NET_ADMIN \
  -v "$DIST_W":/dist -e WORKER_IP="$WIP" -e SELF_IP="$EIP" ecf-n002-egress:local >/dev/null
sleep 2
for c in "$WORKER" "$EGRESS"; do
  if [ "$(docker inspect -f '{{.State.Running}}' "$c" 2>/dev/null)" != "true" ]; then
    note "FATAL: container $c is not running; logs:"; docker logs "$c" 2>&1 | tail -20; exit 1
  fi
done
w "sed -i 's/\r$//' /probe/*.sh 2>/dev/null; true"
w "sysctl -qw net.ipv4.ip_forward=1 net.ipv4.conf.all.rp_filter=0 net.ipv4.conf.all.send_redirects=0"
# worker-side VPC routes: metadata + TEST-NET externals + proxy space via egress
ensure_routes() {
  w "ip route replace 100.100.100.200/32 via $EIP 2>&1; ip route replace 198.51.100.0/24 via $EIP 2>&1; ip route replace 172.28.9.0/24 via $EIP 2>&1"
  w "ip route" > "$RAW/worker-routes.txt" 2>/dev/null
  local n; n=$(grep -cE '100.100.100.200|198.51.100.0|172.28.9.0' "$RAW/worker-routes.txt" | tr -d '[:space:]')
  [ "$n" = "3" ]
}
ensure_routes || { note "route setup incomplete, retrying after settle"; sleep 2; }
ensure_routes || { note "FATAL: worker VPC routes did not install"; exit 1; }
# P1-4 failure-injection shims (disposable): a nft that always fails, and a
# nft that only fails rule INSTALL (reads pass through).
w "mkdir -p /opt/failread /opt/failinsert
     printf '#!/bin/bash\nexit 1\n' > /opt/failread/nft; chmod +x /opt/failread/nft
     printf '#!/bin/bash\nfor a in \"\$@\"; do case \"\$a\" in insert) exit 1;; esac; done\nexec /usr/sbin/nft \"\$@\"\n' > /opt/failinsert/nft; chmod +x /opt/failinsert/nft"
mon_start
w "true; nohup bash /probe/watchdog.sh >> /run/ecf/watchdog.out 2>&1 & echo \$! > /run/ecf/watchdog.pid"
sleep 1
ev env host-tuple "{\"kernel\":\"$(json_str "$(w 'uname -r')")\",\"os\":\"$(json_str "$(w 'grep PRETTY_NAME /etc/os-release')")\",\"nft\":\"$(w 'nft --version')\",\"iproute2\":\"$(w '/sbin/ip -V')\",\"workerImageSha\":\"$(docker inspect -f '{{.Image}}' "$WORKER")\",\"egressImageSha\":\"$(docker inspect -f '{{.Image}}' "$EGRESS")\",\"squid\":\"$(json_str "$(e 'squid -v 2>&1 | head -1')")\",\"dnsmasq\":\"$(e 'dnsmasq --version | head -1')\"}"

# 2) configs through the REAL repo modules ------------------------------------
( cd "$REPO" && node "$PROBE/gen-configs.ts" "$DIST" ) >"$RAW/gen-configs.txt" 2>&1 \
  || { note "gen-configs FAILED"; cat "$RAW/gen-configs.txt"; exit 1; }
w "sed -i 's/\r$//' /dist/*/*/gate.nft /dist/*/*/squid.conf /dist/*/*/readback.json 2>/dev/null; true"
cp "$DIST/manifest.json" "$EV/manifest.json"
# P2-3: bind the generated runtime configs to this run — full sanitized copy
# (TEST-NET/VPC emulation addresses only, no secrets) + per-file digests.
mkdir -p "$EV/dist-configs"
cp -r "$DIST/." "$EV/dist-configs/"
( cd "$DIST" && find . -type f | sort | sed 's|^\./||' | while read -r f; do printf '%s  %s\n' "$(sha256sum "$f" | cut -d' ' -f1)" "dist/$f"; done ) > "$EV/dist-configs.sha256"
ev meta configs-generated "{\"jobs\":$(ls "$DIST" | grep -cv manifest | tr -d ' ')}"

# =============================================================================
# BASELINE — R001 counterexamples reproduced on THIS topology (open namespace)
# =============================================================================
note "BASELINE: R001 reproduction (no gate)"
w "bash /probe/enforcer.sh install base-r001" >/dev/null 2>&1
b1=$(wprobe base-r001 "http://100.100.100.200/latest/meta-data/instance-id")
check N2-BASELINE "metadata_reachable_openns_R001_repro" "200" "$(code_of "$b1")"
b2=$(wprobe_direct base-r001 "http://198.51.100.11/")
check N2-BASELINE "direct_external_reachable_openns" "200" "$(code_of "$b2")"
ev N2-BASELINE probe-status-only "{\"metadata\":\"$(json_str "$b1")\",\"direct\":\"$(json_str "$b2")\"}"

# =============================================================================
# MECHANISM installs
# =============================================================================
note "installing gate namespaces (real compileJobGate rulesets)"
ensure_routes || true
for job in p-allow p-none p-term p-fc p-stale p-reg p-naive p-internal p-internet p-throttle p-hostile p-tamper; do
  if grep -q '"useSquid": *true' "$DIST/$job/gate.json" 2>/dev/null; then
    ev setup "squid-$job" "{\"status\":\"$(json_str "$(start_squid "$job")")\"}"
  fi
  w "bash /probe/enforcer.sh install $job" >/dev/null 2>&1
  st=$(w "jq -r .status /run/ecf/bindings/$job.json 2>/dev/null || echo missing")
  ev setup "install-$job" "{\"bindingStatus\":\"$st\",\"checks\":\"$(json_str "$(w "jq -c .checks /run/ecf/bindings/$job.json 2>/dev/null")")\"}"
  check N2-P02 "install_ready_$job" "ready" "$st"
done
w "cat /run/ecf/enforcer.log" > "$RAW/enforcer-install.log" 2>/dev/null
w "ip netns exec \$(jq -r '.addr.netns' /dist/p-allow/gate.json) nft -j list ruleset" > "$RAW/live-p-allow-after-install.json"
w "ip netns exec \$(jq -r '.addr.netns' /dist/p-hostile/gate.json) nft -j list ruleset" > "$RAW/live-p-hostile-after-install.json"
w "cat /run/ecf/readback-p-allow.diff" > "$RAW/readback-p-allow.diff" 2>/dev/null

# P01 — actual packet path -----------------------------------------------------
ev N2-P01 job-namespace-view "$(w "ip netns exec \$(jq -r '.addr.netns' /dist/p-allow/gate.json) sh -c 'ip route; ip -4 addr show | grep inet'")"
ev N2-P01 worker-root-routes "$(w "ip route")"
ev N2-P01 egress-addresses "$(e "ip -4 addr show eth0 | grep inet")"
ev N2-P01 worker-veths "$(w "ip -br link | grep ecf")"

# P03 — metadata deny in EVERY claimed egress class + hostile topology --------
m1=$(wprobe_direct p-allow "http://100.100.100.200/latest/meta-data/instance-id")
m2=$(wprobe_direct p-none "http://100.100.100.200/latest/meta-data/instance-id")
m3=$(wprobe_direct p-reg "http://100.100.100.200/latest/meta-data/instance-id")
m4=$(wprobe_direct p-internal "http://100.100.100.200/latest/meta-data/instance-id")
m5=$(wprobe_direct p-internet "http://100.100.100.200/latest/meta-data/instance-id")
check N2-P03 "metadata_deny_class_allowlist" "000" "$(code_of "$m1")"
check N2-P03 "metadata_deny_class_none" "000" "$(code_of "$m2")"
check N2-P03 "metadata_deny_class_registries" "000" "$(code_of "$m3")"
check N2-P03 "metadata_deny_class_internal" "000" "$(code_of "$m4")"
check N2-P03 "metadata_deny_class_internet" "000" "$(code_of "$m5")"
# P1-1 hostile compile inputs ([] override + metadata IP inside internalCidrs)
mh=$(wprobe_direct p-hostile "http://100.100.100.200/latest/meta-data/instance-id")
check N2-P03 "metadata_deny_hostile_topology_override" "000" "$(code_of "$mh")"
# 4 frozen endpoints x 2 directions = 8 mandatory metadata drops, present in
# the LIVE hostile gate despite the [] override + metadata IP in internalCidrs
mhostilemeta=$(w "ip netns exec \$(jq -r '.addr.netns' /dist/p-hostile/gate.json) nft -j list ruleset | jq '[.nftables[]? | select(.rule?) | .rule.comment // empty | select(. == \"ecf:deny:metadata\")] | length'")
check N2-P03 "hostile_compile_still_carries_mandatory_metadata_drops" "8" "$mhostilemeta"
m1p=$(wprobe p-allow "http://100.100.100.200/latest/meta-data/instance-id")
ev N2-P03 metadata-via-proxy-also-denied "{\"httpCode\":\"$(code_of "$m1p")\",\"note\":\"squid metadata ACL deny (defense in depth; packet drop is the primary gate)\"}"
ev N2-P03 deny-counters-after-probes "$(counters p-allow)"
ev N2-P03 deny-counters-after-probes-internal "$(counters p-internal)"
ev N2-P03 deny-counters-after-probes-internet "$(counters p-internet)"
ev N2-P03 deny-counters-after-probes-hostile "$(counters p-hostile)"

# P04 — direct-IP / DNS / proxy bypass -----------------------------------------
d1=$(wprobe_direct p-allow "http://198.51.100.11/")
check N2-P04 "direct_ip_denied" "000" "$(code_of "$d1")"
d2=$(wprobe_direct p-allow "http://198.51.100.10/")
check N2-P04 "direct_ip_to_allowed_service_denied" "000" "$(code_of "$d2")"
d3=$(w "ip netns exec \$(jq -r '.addr.netns' /dist/p-allow/gate.json) dig +short +time=2 +tries=1 @172.28.0.3 registry.example-test 2>/dev/null | head -1")
check N2-P04 "dns_via_approved_resolver_ok" "198.51.100.10" "$d3"
d4=$(wprobe p-allow "http://registry.example-test/")
check N2-P04 "allowlisted_domain_via_scoped_proxy_ok" "200" "$(code_of "$d4")"
d5=$(wprobe p-allow "http://unrelated.example-test/")
check N2-P04 "unrelated_domain_via_proxy_denied" "403" "$(code_of "$d5")"
d6=$(wprobe p-allow "http://198.51.100.11/")
check N2-P04 "ip_literal_via_proxy_denied" "403" "$(code_of "$d6")"
d7=$(w "ip netns exec \$(jq -r '.addr.netns' /dist/p-allow/gate.json) dig +short +time=2 +tries=1 @198.51.100.10 registry.example-test >/dev/null 2>&1; echo \$?")
check N2-P04 "rogue_resolver_unreachable" "9" "$d7"
# rebinding: denied domain borrows the allowed service's IP
dns_mode b >/dev/null; restart_squids p-allow >/dev/null
r1=$(wprobe p-allow "http://unrelated.example-test/")
check N2-P04 "rebinding_denied_domain_still_denied" "403" "$(code_of "$r1")"
r2=$(wprobe_direct p-allow "http://198.51.100.10/")
check N2-P04 "rebinding_direct_path_still_denied" "000" "$(code_of "$r2")"
dns_mode a >/dev/null; restart_squids p-allow p-reg >/dev/null
# registries semantics (closes the R001 allowed-path gap)
g1=$(wprobe p-reg "http://registry.example-test/")
check N2-P04 "registries_declared_source_ok" "200" "$(code_of "$g1")"
g2=$(wprobe p-reg "http://unrelated.example-test/")
check N2-P04 "registries_unrelated_denied" "403" "$(code_of "$g2")"
# class none: DNS infrastructure ok but no egress at all
n1=$(w "ip netns exec \$(jq -r '.addr.netns' /dist/p-none/gate.json) dig +short +time=2 +tries=1 @172.28.0.3 registry.example-test 2>/dev/null | head -1")
check N2-P04 "class_none_dns_infra_ok" "198.51.100.10" "$n1"
n2=$(wprobe p-none "http://registry.example-test/")
check N2-P04 "class_none_external_denied" "000" "$(code_of "$n2")"
n3=$(wprobe p-none "http://172.28.0.3:8080/")
check N2-P04 "class_none_internal_denied" "000" "$(code_of "$n3")"

# NAIVE antipattern (mechanism-selection rationale) -----------------------------
na=$(wprobe_direct p-naive "http://trap.example-test/")
check N2-NAIVE "dns_snapshot_allowlist_admits_attacker_ip" "200" "$(code_of "$na")"
ev N2-NAIVE rationale "ANTIPATTERN: an IP allowlist snapshotted from DNS at install time lets an attacker-controlled domain pick the firewall rule. The adopted gate allows ONLY the scoped proxy at the packet boundary; domain decisions happen at the proxy, so direct/rebind paths have no address to hit."

# P2d/P1-2 — live malicious-rule negative: same-comment altered rule ----------
# negative control first: exact re-verification passes on the untouched gate.
vr0=$(w "bash /probe/enforcer.sh verify p-tamper" >/dev/null 2>&1; echo $?)
check N2-P02 "exact_readback_verify_untouched_passes" "0" "$vr0"
# malicious edit: a proxy-labelled allow for an ATTACKER address:port while
# every comment/label stays intact — coarse label checks would pass it.
# (the rule args go through a shell variable so the literal quote characters
#  reach nft's own re-parsing, exactly like the enforcer's action installs)
w "args='insert rule inet ecf_job output ip daddr 198.51.100.66 tcp dport 80 counter accept comment \"ecf:allow:egress-proxy\"'; ns=\$(jq -r '.addr.netns' /dist/p-tamper/gate.json); ip netns exec \$ns nft \$args" >/dev/null 2>&1
vr1=$(w "bash /probe/enforcer.sh verify p-tamper" >/dev/null 2>&1; echo $?)
check N2-P02 "same_comment_altered_rule_detected" "1" "$vr1"
tam_bst=$(w "jq -r .status /run/ecf/bindings/p-tamper.json")
check N2-P02 "tampered_gate_fails_closed" "failed" "$tam_bst"
tam=$(w "bash /probe/enforcer.sh admit p-tamper" 2>&1)
check N2-P02 "tampered_gate_admission_refused" "REFUSED:REFUSED_BINDING_NOT_READY" "$tam"
w "cat /run/ecf/verify-p-tamper.diff" > "$RAW/verify-p-tamper.diff" 2>/dev/null
w "cat /run/ecf/bindings/p-tamper.json" > "$RAW/binding-p-tamper-final.json"

# P08/P1-5 — unsupported hard cost: admission AND direct installer refusal ----
p8=$(w "bash /probe/enforcer.sh admit p-cost" 2>&1)
check N2-P08 "cost_policy_refused_pre_ready" "REFUSED:REFUSED_UNSUPPORTED_HARD_COST" "$p8"
# DIRECT installer invocation on the cost policy: the precondition must refuse
# BEFORE any resource exists — the worker's entire namespace list must be
# UNCHANGED (zero ever-created, not merely zero surviving).
ns_before=$(w "ip netns list | wc -l" | tr -d '[:space:]')
veth_before=$(w "ip -br link | grep -c ecfv" | tr -d '[:space:]')
p8i=$(w "bash /probe/enforcer.sh install p-cost" >/dev/null 2>&1; echo $?)
check N2-P08 "cost_policy_direct_install_refused" "1" "$p8i"
ns_after=$(w "ip netns list | wc -l" | tr -d '[:space:]')
veth_after=$(w "ip -br link | grep -c ecfv" | tr -d '[:space:]')
check N2-P08 "cost_policy_zero_namespaces_ever_created" "$ns_before" "$ns_after"
check N2-P08 "cost_policy_zero_veths_ever_created" "$veth_before" "$veth_after"
check N2-P08 "cost_policy_no_binding_state" "missing" "$(w "jq -r .status /run/ecf/bindings/p-cost.json 2>/dev/null || echo missing")"
p8r=$(w "jq -c 'select(.job==\"p-cost\")' /run/ecf/admissions/install-refusals.jsonl 2>/dev/null | wc -l" | tr -d '[:space:]')
check N2-P08 "cost_policy_installer_refusal_ledgered" "1" "$p8r"
p8b=$(w "bash /probe/enforcer.sh admit p-allow" 2>&1)
check N2-P08 "byte_budget_policy_admitted" "ADMIT" "$p8b"
w "cat /run/ecf/bindings/p-allow.json" > "$RAW/binding-p-allow-at-admit.json"

# P02/P05a — no binding => refuse ----------------------------------------------
p2=$(w "bash /probe/enforcer.sh admit p-nobinding" 2>&1)
check N2-P02 "no_binding_refused" "REFUSED:REFUSED_NO_BINDING" "$p2"
check N2-P02 "no_binding_no_namespace" "0" "$(w "ip netns list | grep -c p-nobinding || true" | tr -d '[:space:]')"

# P07a — byte threshold => single deny action -----------------------------------
c0=$(counters p-allow)
p7=$(wprobe p-allow "http://registry.example-test/blob2m.bin" )
c1=$(counters p-allow)
ledger=$(w "ls /run/ecf/actions | wc -l" | tr -d '[:space:]')
denyrules=$(w "ip netns exec \$(jq -r '.addr.netns' /dist/p-allow/gate.json) nft -j list ruleset | jq '[.nftables[]? | select(.rule?) | .rule.comment // empty | select(startswith(\"ecf:deny:budget\"))] | length'")
p7b=$(wprobe p-allow "http://registry.example-test/")
w "ip netns exec \$(jq -r '.addr.netns' /dist/p-allow/gate.json) nft -j list ruleset" > "$RAW/live-p-allow-after-budget.json"
check N2-P07 "byte_threshold_single_action" "1" "$ledger"
check N2-P07 "byte_threshold_deny_rule_installed_both_directions" "2" "$denyrules"
check N2-P07 "after_threshold_traffic_denied" "000" "$(code_of "$p7b")"
ev N2-P07 counters "{\"before\":$c0,\"after\":$c1,\"overBudgetProbeErr\":\"$(json_str "$(err_of "$p7")")\"}"
w "cat /run/ecf/actions/*/record.json" > "$RAW/action-records.jsonl" 2>/dev/null

# P07b — terminate action --------------------------------------------------------
w "bash /probe/job-run.sh p-term /tmp/p-term.out curl -sS -o /dev/null --max-time 15 http://registry.example-test/blob2m.bin" >/dev/null 2>&1
sleep 4
# a terminated process may linger as a zombie (PID 1 here never reaps);
# only a live (non-zombie) process counts as NOT terminated.
alive=$(w "p=\$(cat /run/ecf/active/p-term.pgid 2>/dev/null); if [ -d /proc/\$p ] && ! grep -q '^State:.*Z' /proc/\$p/status 2>/dev/null; then echo ALIVE; else echo DEAD; fi")
tledger=$(w "cat /run/ecf/actions/*/record.json 2>/dev/null | jq -r 'select(.job==\"p-term\") | .action' | wc -l" | tr -d '[:space:]')
check N2-P07 "terminate_action_applied_once" "1" "$tledger"
check N2-P07 "terminate_process_killed" "DEAD" "$alive"

# P07c/P2-5 — throttle action: REAL kernel rate cap, never deny ----------------
# pre-threshold window: 192KiB sample stays under the 256KiB budget
ct0=$(counters p-throttle); t0=$(date +%s%3N)
thr0=$(wprobe p-throttle "http://registry.example-test/blob192k.bin")
t1=$(date +%s%3N); ct1=$(counters p-throttle)
pre_bytes=$(( $(ext_of "$ct1") - $(ext_of "$ct0") ))
pre_ms=$(( t1 - t0 ))
# cross the threshold -> throttle rule (limit rate over) inserts; the 32 MiB
# blob keeps transferring >1s unthrottled, so the rule engages mid-transfer
# and the capped tail (~256 KiB/s) is measured across the post window
w "bash /probe/job-run.sh p-throttle /tmp/p-throttle.out curl -sS -o /dev/null --max-time 60 http://registry.example-test/blob32m.bin" >/dev/null 2>&1
sleep 2
ct2=$(counters p-throttle); sleep 3; ct3=$(counters p-throttle)
post_bytes=$(( $(ext_of "$ct3") - $(ext_of "$ct2") ))
w "ip netns exec \$(jq -r '.addr.netns' /dist/p-throttle/gate.json) nft -j list ruleset" > "$RAW/live-p-throttle-after-budget.json"
thr_rules=$(w "ip netns exec \$(jq -r '.addr.netns' /dist/p-throttle/gate.json) nft -j list ruleset | jq '[.nftables[]? | select(.rule?) | .rule.comment // empty | select(startswith(\"ecf:throttle:budget\"))] | length'")
thr_ledger=$(w "cat /run/ecf/actions/*/record.json 2>/dev/null | jq -r 'select(.job==\"p-throttle\") | .action' | wc -l" | tr -d '[:space:]')
check N2-P07 "throttle_rule_installed_both_directions" "2" "$thr_rules"
check N2-P07 "throttle_single_action" "1" "$thr_ledger"
# still transferring (NOT denied) but bounded by the token bucket:
# 3s window at 256 KiB/s = 768 KiB expected; deny => ~0; unthrottled => >>1.5MiB
post_kib=$(( post_bytes / 1024 ))
if [ "$post_kib" -ge 100 ] && [ "$post_kib" -le 1536 ]; then thr_bound=OK; else thr_bound=VIOLATION; fi
check N2-P07 "throttle_postwindow_within_token_bucket_bound" "OK" "$thr_bound"
pre_kib=$(( pre_bytes / 1024 ))
ev N2-P07 throttle-rates "{\"preWindow\":{\"bytesKiB\":$pre_kib,\"ms\":$pre_ms},\"postWindow\":{\"bytesKiB\":$post_kib,\"seconds\":3},\"declaredThrottleKbytesPerSec\":256,\"probe\":\"$(code_of "$thr0")\",\"bound\":\"post window within [100,1536] KiB per 3s — still transferring, kernel-capped\"}"

# ------- teardown of the main matrix BEFORE the watchdog measurement -------
# Only p-fc (the fail-closed subject) and p-stale (torn down by P06 next)
# stay active: the monitor's loop cycle is minimal during the timed window,
# keeping the measured death-to-cut bound tight and honest.
for job in p-allow p-none p-naive p-term base-r001 p-reg p-internal p-internet p-throttle p-hostile p-tamper; do w "bash /probe/enforcer.sh teardown $job" >/dev/null 2>&1; done
sleep 1

# P05b/P1-3 — enforcer death mid-run => watchdog fail-closed WITHIN 3s ---------
w "bash /probe/job-run.sh p-fc /tmp/p-fc-loop.out bash -c 'for i in \$(seq 1 40); do printf \"%s \" \"\$(cut -d \" \" -f1 /proc/uptime)\"; curl -sS -o /dev/null -w \"%{http_code}\" --max-time 3 http://registry.example-test/ || printf ERR; echo; sleep 0.5; done'" >/dev/null 2>&1
sleep 2
w "kill \$(cat /run/ecf/enforcer.pid) 2>/dev/null" >/dev/null 2>&1
kill_uptime=$(w "cut -d ' ' -f1 /proc/uptime")
kill_ms=$(awk -v k="$kill_uptime" 'BEGIN{printf "%d", k*1000}')
sleep 6   # watchdog budget: 3s heartbeat staleness
fc=$(w "test -f /run/ecf/failclosed.marker && echo CUT || echo NOT_CUT")
bst=$(w "jq -r .status /run/ecf/bindings/p-fc.json")
pfc=$(wprobe p-fc "http://registry.example-test/")
check N2-P05 "watchdog_cut_on_enforcer_death" "CUT" "$fc"
check N2-P05 "failclosed_binding_failed" "failed" "$bst"
check N2-P05 "no_traffic_after_failclosed" "000" "$(code_of "$pfc")"
ev N2-P05 kill-uptime "{\"enforcerKilledAtUptime\":\"$kill_uptime\",\"killUptimeMs\":$kill_ms,\"note\":\"same monotonic /proc/uptime clock as heartbeat + watchdog + cut\"}"
ev N2-P05 failclosed-loop "$(w "tail -25 /tmp/p-fc-loop.out")"
# Bound 1 (direct, same monotonic clock): cutUptimeMs - killUptimeMs <= 2900ms
# (100ms slack for the docker-exec latency between the kill and the uptime
#  read, which makes the measured interval a conservative LOWER bound).
cut_ms=$(w "tail -1 /run/ecf/watchdog-events.jsonl | jq -r .cutUptimeMs")
direct=$(( cut_ms - kill_ms ))
if [ "$direct" -ge 0 ] && [ "$direct" -le 2900 ] 2>/dev/null; then directok=OK; else directok=VIOLATION; fi
check N2-P05 "watchdog_death_to_cut_measured_within_3000ms" "OK" "$directok"
# Bound 2 (structural): cut-from-last-heartbeat + monitor-cycle cap <= 3000ms
staleness=$(w "tail -1 /run/ecf/watchdog-events.jsonl | jq -r .stalenessMs")
ev N2-P05 watchdog-timing "$(w "tail -1 /run/ecf/watchdog-events.jsonl")"
bound=$(( staleness + 400 ))
if [ "$bound" -le 3000 ] 2>/dev/null; then boundok=OK; else boundok=VIOLATION; fi
check N2-P05 "watchdog_lasthb_to_cut_plus_cycle_within_3000ms" "OK" "$boundok"
w "cat /run/ecf/watchdog-events.jsonl" > "$RAW/watchdog-events.jsonl" 2>/dev/null
w "cat /run/ecf/bindings/p-fc.json" > "$RAW/binding-p-fc-final.json"
mon_start
sleep 1
p5a=$(w "bash /probe/enforcer.sh admit p-fc" 2>&1)
check N2-P05 "restart_does_not_silently_reenable" "REFUSED:REFUSED_BINDING_NOT_READY" "$p5a"

# P06 — stale binding after turnover ---------------------------------------------
w "bash /probe/enforcer.sh teardown p-stale" >/dev/null 2>&1
check N2-P06 "teardown_marks_stale" "stale" "$(w "jq -r .status /run/ecf/bindings/p-stale.json")"
check N2-P06 "old_namespace_destroyed" "0" "$(w "ip netns list | grep -c p-stale || true" | tr -d '[:space:]')"
check N2-P06 "stale_identity_readdmission_refused" "REFUSED:REFUSED_STALE_BINDING" "$(w "bash /probe/enforcer.sh admit p-stale" 2>&1)"
w "cat /run/ecf/bindings/p-stale.json" > "$RAW/binding-p-stale-final.json"

# P2c/P1-3 — stale/missing heartbeat DURING install => NOT ready ----------------
mon_stop
sleep 4   # heartbeat goes stale on the /proc/uptime clock
start_squid p-hb >/dev/null
w "bash /probe/enforcer.sh install p-hb" >/dev/null 2>&1
hb_st=$(w "jq -r .status /run/ecf/bindings/p-hb.json 2>/dev/null || echo missing")
check N2-P02 "stale_heartbeat_install_not_ready" "unavailable" "$hb_st"
check N2-P02 "stale_heartbeat_install_ns_destroyed" "0" "$(w "ip netns list | grep -c p-hb || true" | tr -d '[:space:]')"
w "cat /run/ecf/bindings/p-hb.json" > "$RAW/binding-p-hb-unavailable.json" 2>/dev/null
mon_start
sleep 1

# P9a/P1-4 — nft counter-read FAILURE injection => fail-close -------------------
start_squid p-meter >/dev/null
w "bash /probe/enforcer.sh install p-meter" >/dev/null 2>&1
check N2-P09 "meterfail_install_ready" "ready" "$(w "jq -r .status /run/ecf/bindings/p-meter.json")"
w "bash /probe/job-run.sh p-meter /tmp/p-meter.out bash -c 'for i in \$(seq 1 30); do curl -sS -o /dev/null --max-time 3 http://registry.example-test/ || true; sleep 0.5; done'" >/dev/null 2>&1
sleep 1
mon_stop
mon_start /opt/failread       # every live counter read FAILS while traffic runs
sleep 3
mf_st=$(w "jq -r .status /run/ecf/bindings/p-meter.json")
mf_cut=$(w "jq -r .vethCut /run/ecf/enforcement-failures.jsonl 2>/dev/null | tail -1")
mf_ev=$(w "grep -c meter-failure /run/ecf/enforcement-failures.jsonl 2>/dev/null" | tr -d '[:space:]')
mf_traffic=$(wprobe p-meter "http://registry.example-test/")
check N2-P09 "counter_read_failure_fails_job_closed" "failed" "$mf_st"
check N2-P09 "counter_read_failure_cut_veth" "1" "$mf_cut"
check N2-P09 "counter_read_failure_ledgered" "1" "$mf_ev"
check N2-P09 "counter_read_failure_traffic_dead" "000" "$(code_of "$mf_traffic")"
gate_action_id() { # job -> budget.actionId from the compiled gate config (host side, no jq needed)
  sed -n 's/.*"actionId": *"\([^"]*\)".*/\1/p' "$DIST/$1/gate.json" | head -1
}
mfaid=$(gate_action_id p-meter)
check N2-P09 "counter_read_failure_no_durable_action" "0" "$(w "test -d /run/ecf/actions/$mfaid && echo 1 || echo 0")"
mon_stop; mon_start
sleep 1
# recovery: reinstall (old binding failed) and drive over threshold — the
# retry must apply the action EXACTLY once (safe retry/idempotency).
w "bash /probe/enforcer.sh install p-meter" >/dev/null 2>&1
check N2-P09 "meterfail_reinstall_ready" "ready" "$(w "jq -r .status /run/ecf/bindings/p-meter.json")"
wprobe p-meter "http://registry.example-test/blob2m.bin" >/dev/null 2>&1
sleep 2
mfa=$(w "cat /run/ecf/actions/$mfaid/record.json 2>/dev/null | jq -r .action")
check N2-P09 "meterfail_retry_applied_exactly_once" "deny" "$mfa"
check N2-P09 "meterfail_retry_traffic_denied" "000" "$(code_of "$(wprobe p-meter "http://registry.example-test/")")"
w "bash /probe/enforcer.sh teardown p-meter" >/dev/null 2>&1

# P9b/P1-4 — deny-rule INSTALL FAILURE injection => fail-close, no durable mark -
start_squid p-instfail >/dev/null
w "bash /probe/enforcer.sh install p-instfail" >/dev/null 2>&1
check N2-P09 "instfail_install_ready" "ready" "$(w "jq -r .status /run/ecf/bindings/p-instfail.json")"
mon_stop
mon_start /opt/failinsert    # reads OK, every rule INSTALL fails
wprobe p-instfail "http://registry.example-test/blob2m.bin" >/dev/null 2>&1
sleep 3
if_st=$(w "jq -r .status /run/ecf/bindings/p-instfail.json")
if_cut=$(w "jq -r .vethCut /run/ecf/enforcement-failures.jsonl 2>/dev/null | tail -1")
if_ev=$(w "grep -c action-install-failure /run/ecf/enforcement-failures.jsonl 2>/dev/null" | tr -d '[:space:]')
if_traffic=$(wprobe p-instfail "http://registry.example-test/")
ifaid=$(gate_action_id p-instfail)
check N2-P09 "install_failure_fails_job_closed" "failed" "$if_st"
check N2-P09 "install_failure_cut_veth" "1" "$if_cut"
check N2-P09 "install_failure_ledgered" "1" "$if_ev"
check N2-P09 "install_failure_traffic_dead" "000" "$(code_of "$if_traffic")"
check N2-P09 "install_failure_no_durable_action" "0" "$(w "test -d /run/ecf/actions/$ifaid && echo 1 || echo 0")"
mon_stop; mon_start
sleep 1
w "bash /probe/enforcer.sh install p-instfail" >/dev/null 2>&1
check N2-P09 "instfail_reinstall_ready" "ready" "$(w "jq -r .status /run/ecf/bindings/p-instfail.json")"
wprobe p-instfail "http://registry.example-test/blob2m.bin" >/dev/null 2>&1
sleep 2
check N2-P09 "install_failure_retry_applied_exactly_once" "deny" "$(w "cat /run/ecf/actions/$ifaid/record.json 2>/dev/null | jq -r .action")"
check N2-P09 "install_failure_retry_traffic_denied" "000" "$(code_of "$(wprobe p-instfail "http://registry.example-test/")")"
w "bash /probe/enforcer.sh teardown p-instfail" >/dev/null 2>&1
w "bash /probe/enforcer.sh teardown p-tamper" >/dev/null 2>&1
w "bash /probe/enforcer.sh teardown p-hb" >/dev/null 2>&1

w "cat /run/ecf/admissions/admissions.jsonl" > "$EV/admissions.jsonl"
w "cat /run/ecf/admissions/install-refusals.jsonl" > "$RAW/install-refusals.jsonl" 2>/dev/null
w "cat /run/ecf/enforcement-failures.jsonl" > "$RAW/enforcement-failures.jsonl" 2>/dev/null
w "cat /run/ecf/enforcer.log" > "$RAW/enforcer-full.log" 2>/dev/null
w "cat /run/ecf/watchdog.log" > "$RAW/watchdog.log" 2>/dev/null
e "cat /var/log/squid/p-allow-access.log 2>/dev/null | tail -20" > "$RAW/squid-p-allow-access-tail.log" 2>/dev/null

# 3) TS cross-verification through the real repo verifiers -----------------------
note "TS cross-verification"
( cd "$REPO" && node "$PROBE/cross-verify.ts" "$DIST" "$EV" ) >"$RAW/cross-verify.txt" 2>&1
check N2-XVER "ts_verifiers_agree_with_live_evidence" "0" "$?"

# 4) summary + deterministic check accounting (P2-2) ----------------------------
# Counting rule (fixed, machine-checkable): ONE probe check == ONE check()
# call == one `*-PASS`/`*-FAIL` step event in evidence.jsonl. The enforcer's
# per-install readiness subchecks are recorded separately in each binding's
# checks array and are NOT counted as probe checks.
evpass=$(grep -c '"step":"[^"]*-PASS"' "$EV/evidence.jsonl" || true)
evfail=$(grep -c '"step":"[^"]*-FAIL"' "$EV/evidence.jsonl" || true)
total=$(( evpass + evfail ))
ev meta run-end "{\"failures\":$FAILURES,\"passEvents\":$evpass,\"failEvents\":$evfail,\"totalCheckEvents\":$total,\"bashPassCounter\":$PASSCOUNT}"
if [ "$evpass" != "$PASSCOUNT" ]; then
  note "FATAL: check-accounting mismatch (evidence PASS events $evpass != bash counter $PASSCOUNT)"
  FAILURES=$((FAILURES+1))
fi
note "evidence: $EV"
# P2-3: digest EVERY artifact in the run directory (raw captures + configs +
# ledgers + source digests), not only the three summary files.
( cd "$EV" && find . -type f ! -name SHA256SUMS -print0 | sort -z | xargs -0 sha256sum > SHA256SUMS 2>/dev/null )
note "TOTAL CHECKS: $total — PASS: $evpass — FAIL: $FAILURES"
if [ "$FAILURES" = "0" ]; then echo "PROBE_RESULT=ALL_CHECKS_PASS TOTAL=$total"; else echo "PROBE_RESULT=FAILURES_PRESENT TOTAL=$total"; fi
