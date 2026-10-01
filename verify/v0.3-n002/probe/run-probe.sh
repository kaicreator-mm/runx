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

start_squid() { # job — one scoped squid per proxy ENDPOINT on the egress host
  e "n=\$(jq -r '.addr.proxyEndpoints | length' /dist/$1/gate.json 2>/dev/null || echo 0)
     [ \"\$n\" -ge 1 ] || n=1
     for i in \$(seq 0 \$((n-1))); do
       conf=\$([ \$i -eq 0 ] && echo squid.conf || echo squid-ep\$i.conf)
       pip=\$(jq -r .addr.proxyEndpoints[\$i].ip /dist/$1/gate.json)
       pport=\$(jq -r .addr.proxyEndpoints[\$i].port /dist/$1/gate.json)
       ip addr add \"\$pip/32\" dev eth0 2>/dev/null || true
       # instance state dirs MUST match the generated conf's cache_dir paths
       # (mismatched swap dirs fail squid's startup verification) and live
       # under the squid-owned spool/log roots.
       mkdir -p /var/spool/squid-$1-\$i /var/log/squid
       chown -R squid:squid /var/spool/squid-$1-\$i /var/log/squid 2>/dev/null || chown -R nobody:nogroup /var/spool/squid-$1-\$i /var/log/squid
       # instance wrapper: the generated policy config stays deterministic/pure;
       # per-instance runtime state (pidfile/spool/log) is added at deploy time.
       printf 'include /dist/$1/%s\npid_filename /var/run/squid-$1-%s.pid\ncoredump_dir /var/spool/squid-$1-%s\ncache_log /var/log/squid/instance-$1-%s-cache.log\n' \"\$conf\" \$i \$i \$i > /dist/$1/squid-instance-\$i.conf
       squid -N -f /dist/$1/squid-instance-\$i.conf -z >/dev/null 2>&1 || true
       nohup squid -N -f /dist/$1/squid-instance-\$i.conf >>/var/log/squid-$1-\$i.out 2>&1 &
     done
     for i in \$(seq 1 60); do
       up=0
       for p in \$(jq -r '.addr.proxyEndpoints[]?.port // empty' /dist/$1/gate.json); do
         netstat -tln 2>/dev/null | grep -q \":\$p \" && up=\$((up+1))
       done
       [ \"\$up\" -eq \"\$n\" ] && break
       sleep 0.3
     done
     [ \"\$up\" -eq \"\$n\" ] && echo SQUID_UP || (echo SQUID_DOWN; ls /dist/$1; head -8 /var/log/squid-$1-*.out /var/log/squid-$1-*-cache.log 2>/dev/null)"
}
stop_squid() { e "for p in /var/run/squid-$1-*.pid; do [ -f \"\$p\" ] && kill \$(cat \"\$p\") 2>/dev/null; done; true"; }

dns_mode() { e "kill \$(cat /run/dnsmasq.pid) 2>/dev/null; sleep 0.3; dnsmasq --conf-file=/etc/dnsmasq-$1.conf --pid-file=/run/dnsmasq.pid; sleep 0.3; echo DNS_$1"; }
restart_squids() { # flush squid DNS caches after a resolver flip
  for job in "$@"; do
    # the running instance's cmdline contains its instance conf path
    # kill by pidfile (pkill -f would match this very shell's cmdline)
    e "n=\$(jq -r '.addr.proxyEndpoints | length' /dist/$job/gate.json 2>/dev/null || echo 0); [ \"\$n\" -ge 1 ] || n=1
       for i in \$(seq 0 \$((n-1))); do
         p=\$(cat /var/run/squid-$job-\$i.pid 2>/dev/null); [ -n \"\$p\" ] && kill \$p 2>/dev/null
         rm -f /var/run/squid-$job-\$i.pid
         nohup squid -N -f /dist/$job/squid-instance-\$i.conf >>/var/log/squid-$job-\$i.out 2>&1 &
       done"
    for i in 1 2 3 4 5 6 7 8 9 10; do
      e "n=\$(jq -r '.addr.proxyEndpoints | length' /dist/$job/gate.json 2>/dev/null || echo 0); up=0; [ \"\$n\" -ge 1 ] || n=1
         for p in \$(jq -r '.addr.proxyEndpoints[]?.port // empty' /dist/$job/gate.json); do netstat -tln 2>/dev/null | grep -q \":\$p \" && up=\$((up+1)); done
         [ \"\$up\" -eq \"\$n\" ]" && break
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
# watchdog control: same PATH discipline, so the P1-R2-4 negatives can inject
# a failing `ip link del` for chosen veths without touching the real binary.
wd_start() { # [shimdir]
  w "PATH=\"${1:+$1:}/usr/sbin:/usr/bin:/sbin:/bin\" nohup bash /probe/watchdog.sh >> /run/ecf/watchdog.out 2>&1 & echo \$! > /run/ecf/watchdog.pid"
}
wd_stop() { w "kill \$(cat /run/ecf/watchdog.pid) 2>/dev/null" >/dev/null 2>&1 || true; }

# host-side extraction from the compact counters json (no jq on the host)
ext_of() { printf '%s' "$1" | sed -n 's/.*"externalBytes":\([0-9]*\).*/\1/p'; }
# budget.actionId from the compiled gate config (host side, no jq needed)
gate_action_id() { sed -n 's/.*"actionId": *"\([^"]*\)".*/\1/p' "$DIST/$1/gate.json" | head -1; }
# live per-(endpoint,direction) budget-rule cardinality as "outA,inA,outB,inB".
# The jq PROGRAM lives in a file (written once below) so no shell quoting can
# mangle its jq variables; the endpoint ips pass as jq --arg values.
mp_rule_matrix() { # job ipA ipB
  w "ip netns exec \$(jq -r '.addr.netns' /dist/$1/gate.json) nft -j list ruleset | jq -r -f /dist/mp-matrix.jq --arg a '$2' --arg b '$3'"
}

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
# P1-4 failure-injection shims (disposable): a nft that always fails, a nft
# that only fails rule INSTALL (reads pass through), and a nft that only
# fails installs for the SECOND multiproxy endpoint (partial-failure proof).
# P1-R2-4 shims: an `ip` whose `link del` fails ONCE for ecfvm (retry proof)
# and ALWAYS for ecfvn (kill-switch fallback proof); every other call passes
# through to the real binary. /run/ecf MUST exist before the one-shot flag is
# created (it is consumed by the first intercepted deletion).
w "mkdir -p /run/ecf /opt/failread /opt/failinsert /opt/failpart /opt/faildel
     printf '#!/bin/bash\nexit 1\n' > /opt/failread/nft; chmod +x /opt/failread/nft
     printf '#!/bin/bash\nfor a in \"\$@\"; do case \"\$a\" in insert) exit 1;; esac; done\nexec /usr/sbin/nft \"\$@\"\n' > /opt/failinsert/nft; chmod +x /opt/failinsert/nft
     printf '#!/bin/bash\ncase \" \$* \" in *\" dport 2322 \"*|*\" sport 2322 \"*) exit 1;; esac\nexec /usr/sbin/nft \"\$@\"\n' > /opt/failpart/nft; chmod +x /opt/failpart/nft
     printf '#!/bin/bash\nif [ \"\$1\" = link ] && [ \"\$2\" = del ]; then case \"\$3\" in ecfvm) if [ -f /run/ecf/faildel-once ]; then rm -f /run/ecf/faildel-once; exit 1; fi;; ecfvn) exit 1;; esac; fi\nexec /sbin/ip \"\$@\"\n' > /opt/faildel/ip; chmod +x /opt/faildel/ip
     : > /run/ecf/faildel-once"
# cardinality matrix jq program (shared into the worker via the dist volume)
cat > "$DIST/mp-matrix.jq" <<'JQEOF'
def cnt($ch; $fld; $ip): [.nftables[]? | select(.rule?) | .rule | select((.comment // "") | startswith("ecf:deny:budget")) | select(.chain==$ch) | select(any(.expr[]?.match?; .left.payload.field==$fld and .right==$ip))] | length;
(cnt("output"; "daddr"; $a)|tostring)+","+(cnt("input"; "saddr"; $a)|tostring)+","+(cnt("output"; "daddr"; $b)|tostring)+","+(cnt("input"; "saddr"; $b)|tostring)
JQEOF
mon_start
wd_start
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
for job in p-allow p-none p-term p-fc p-stale p-reg p-naive p-internal p-internet p-throttle p-hostile p-tamper p-hook p-burst p-multiproxy p-multiproxy2 p-wdretry p-wdblock; do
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

# P10/P1-R2-3 — declared max_mbps holds on an ESTABLISHED flow (no fallthrough)
# ------------------------------------------------------------------------------
# The 32 MiB download runs on ONE established connection. The declared cap
# (16 mbps = 2 MiB/s) sits far BELOW this topology's natural proxy throughput
# (~7 MiB/s), so the flow necessarily exceeds rate+burst: without the rate-cap
# drop ahead of the established accept, every over-rate packet would fall
# through the removed rate-limited allow into the later ct-established accept
# and finish at natural speed. With the fix, the kernel drops over-rate
# packets mid-flow (drop counter > 0) and the transfer is pinned at the cap.
ratecap_drops() { # job -> packets dropped by the rate-cap rules (both dirs)
  w "ip netns exec \$(jq -r '.addr.netns' /dist/$1/gate.json) nft -j list ruleset | \
     jq -c '{packets: ([.nftables[]? | select(.rule?) | .rule | select(.comment==\"ecf:deny:rate-cap\") | .expr[]? | .counter.packets // 0] | add // 0), bytes: ([.nftables[]? | select(.rule?) | .rule | select(.comment==\"ecf:deny:rate-cap\") | .expr[]? | .counter.bytes // 0] | add // 0)}'"
}
sat0=$(ratecap_drops p-burst); t0=$(date +%s%3N)
sat_http=$(docker exec "$WORKER" bash -c "
    ns=\$(jq -r '.addr.netns' /dist/p-burst/gate.json)
    px=\$(jq -r '.addr.proxyEnv // empty' /dist/p-burst/gate.json)
    if [ -n \"\$px\" ]; then export http_proxy=\"\$px\" https_proxy=\"\$px\"; fi
    ip netns exec \"\$ns\" curl -sS -o /dev/null -w '%{http_code}|%{errormsg}' --max-time 60 'http://registry.example-test/blob32m.bin' 2>/dev/null" || true)
t1=$(date +%s%3N); sat1=$(ratecap_drops p-burst)
sat_ms=$(( t1 - t0 ))
# 32 MiB at the 2 MiB/s cap (+512 KiB burst) needs ~16s; natural speed would
# finish in ~4.5s. Dropped over-rate packets on the established flow are the
# direct fallthrough negative.
if [ "$sat_ms" -ge 12000 ] && [ "$sat_ms" -le 40000 ]; then sat_bound=OK; else sat_bound=VIOLATION; fi
check N2-P10 "max_mbps_established_flow_kernel_capped" "OK" "$sat_bound"
sat_drops=$(( $(printf '%s' "$sat1" | sed -n 's/.*"packets":\([0-9]*\).*/\1/p') - $(printf '%s' "$sat0" | sed -n 's/.*"packets":\([0-9]*\).*/\1/p') ))
check N2-P10 "max_mbps_overrate_packets_dropped_midflow" "1" "$([ "$sat_drops" -ge 1 ] 2>/dev/null && echo 1 || echo 0)"
ev N2-P10 established-saturation "{\"elapsedMs\":$sat_ms,\"blobBytes\":33554432,\"declaredMaxMbps\":16,\"capBytesPerSec\":2097152,\"http\":\"$(code_of "$sat_http")\",\"dropsBefore\":$sat0,\"dropsAfter\":$sat1,\"bound\":\"elapsed >= 12000ms (cap arithmetic; natural proxy speed ~4.5s) and rate-cap drop counter increments\"}"
w "ip netns exec \$(jq -r '.addr.netns' /dist/p-burst/gate.json) nft -j list ruleset" > "$RAW/live-p-burst-after-saturation.json"

# P2d2/P1-R2-1a — live RE-HOOKED chain detected (same rules, wrong hook) ------
vhook0=$(w "bash /probe/enforcer.sh verify p-hook" >/dev/null 2>&1; echo $?)
check N2-P02 "hookjob_untouched_gate_verifies" "0" "$vhook0"
w "ns=\$(jq -r '.addr.netns' /dist/p-hook/gate.json)
     sed 's/type filter hook output priority filter/type filter hook forward priority filter/' /dist/p-hook/gate.nft > /tmp/hook-mutated.nft
     ip netns exec \$ns nft delete table inet ecf_job
     ip netns exec \$ns nft -f /tmp/hook-mutated.nft" >/dev/null 2>&1
w "ip netns exec \$(jq -r '.addr.netns' /dist/p-hook/gate.json) nft -j list ruleset" > "$RAW/live-p-hook-rehooked.json"
vhook1=$(w "bash /probe/enforcer.sh verify p-hook" >/dev/null 2>&1; echo $?)
check N2-P02 "rehooked_output_chain_detected" "1" "$vhook1"
check N2-P02 "rehooked_gate_fails_closed" "failed" "$(w "jq -r .status /run/ecf/bindings/p-hook.json")"
check N2-P02 "rehooked_admission_refused" "REFUSED:REFUSED_BINDING_NOT_READY" "$(w "bash /probe/enforcer.sh admit p-hook" 2>&1)"
w "cat /run/ecf/verify-p-hook.diff" > "$RAW/verify-p-hook.diff" 2>/dev/null

# P2d2/P1-R2-1c — ADMISSION-time compulsory readback (no prior verify call) ---
w "bash /probe/enforcer.sh install p-hook" >/dev/null 2>&1
check N2-P02 "hookjob_reinstall_ready" "ready" "$(w "jq -r .status /run/ecf/bindings/p-hook.json")"
w "ns=\$(jq -r '.addr.netns' /dist/p-hook/gate.json)
     ip netns exec \$ns nft delete table inet ecf_job
     ip netns exec \$ns nft -f /tmp/hook-mutated.nft" >/dev/null 2>&1
adm_live=$(w "bash /probe/enforcer.sh admit p-hook" 2>&1)
check N2-P02 "admission_time_compulsory_readback_refused" "REFUSED:REFUSED_LIVE_RULESET_MISMATCH" "$adm_live"
check N2-P02 "admission_time_mutation_fails_closed" "failed" "$(w "jq -r .status /run/ecf/bindings/p-hook.json")"
w "cat /run/ecf/admissions/admissions.jsonl | tail -3" > "$RAW/admissions-tail-p-hook.jsonl" 2>/dev/null

# P2d3/P1-R2-1b — live WIDENED rate-cap burst detected --------------------------
# 16 mbps => rate 2000000 bytes/s, small fixed burst 512 kbytes: widen it.
w "ns=\$(jq -r '.addr.netns' /dist/p-burst/gate.json)
     sed 's/burst 512 kbytes/burst 1024 kbytes/' /dist/p-burst/gate.nft > /tmp/burst-mutated.nft
     ip netns exec \$ns nft delete table inet ecf_job
     ip netns exec \$ns nft -f /tmp/burst-mutated.nft" >/dev/null 2>&1
w "ip netns exec \$(jq -r '.addr.netns' /dist/p-burst/gate.json) nft -j list ruleset" > "$RAW/live-p-burst-widened.json"
vburst=$(w "bash /probe/enforcer.sh verify p-burst" >/dev/null 2>&1; echo $?)
check N2-P02 "widened_limit_burst_detected" "1" "$vburst"
check N2-P02 "widened_burst_gate_fails_closed" "failed" "$(w "jq -r .status /run/ecf/bindings/p-burst.json")"
w "cat /run/ecf/verify-p-burst.diff" > "$RAW/verify-p-burst.diff" 2>/dev/null

# P07d/P1-R2-2 — multi-proxy budget action: EVERY endpoint gated ----------------
wprobe_ep() { # job endpointIndex url -> "HTTP_CODE|ERRMSG" through that endpoint
  docker exec "$WORKER" bash -c "
    ns=\$(jq -r '.addr.netns' /dist/$1/gate.json)
    px=\$(jq -r .addr.proxyEndpoints[$2].ip /dist/$1/gate.json):\$(jq -r .addr.proxyEndpoints[$2].port /dist/$1/gate.json)
    export http_proxy=http://\$px https_proxy=http://\$px
    ip netns exec \"\$ns\" curl -sS -o /dev/null -w '%{http_code}|%{errormsg}' --max-time 8 '$3' 2>/dev/null" || true
}
wprobe_ep p-multiproxy 0 "http://registry.example-test/blob2m.bin" >/dev/null 2>&1
sleep 2
w "ip netns exec \$(jq -r '.addr.netns' /dist/p-multiproxy/gate.json) nft -j list ruleset" > "$RAW/live-p-multiproxy-after-budget.json"
check N2-P07 "multiproxy_budget_rules_every_endpoint_both_directions" "1,1,1,1" "$(mp_rule_matrix p-multiproxy 172.28.9.121 172.28.9.221)"
check N2-P07 "multiproxy_primary_endpoint_denied_after_action" "000" "$(code_of "$(wprobe_ep p-multiproxy 0 "http://registry.example-test/")")"
check N2-P07 "multiproxy_second_endpoint_denied_after_action" "000" "$(code_of "$(wprobe_ep p-multiproxy 1 "http://registry.example-test/")")"
mpaid=$(gate_action_id p-multiproxy)
check N2-P07 "multiproxy_action_applied_exactly_once" "deny" "$(w "cat /run/ecf/actions/$mpaid/record.json 2>/dev/null | jq -r .action")"
ev N2-P07 multiproxy-action "{\"actionId\":\"$mpaid\",\"ruleMatrix\":\"$(mp_rule_matrix p-multiproxy 172.28.9.121 172.28.9.221)\"}"

# P07e/P1-R2-2 — PARTIAL install failure: second endpoint's rule fails to install
mon_stop
mon_start /opt/failpart     # reads OK; installs for port 2322 (endpoint B) FAIL
# anti-false-negative guard: the partial-failure negative is only proven when
# the shim is REALLY in the enforcer's PATH (otherwise the action just applies
# cleanly and the negative silently degenerates into the clean case)
mpshim=$(w "tr '\\0' '\\n' < /proc/\$(cat /run/ecf/enforcer.pid)/environ | grep -c /opt/failpart" | tr -d '[:space:]')
check N2-P07 "multiproxy_partial_shim_active_in_enforcer_path" "1" "$mpshim"
wprobe_ep p-multiproxy2 0 "http://registry.example-test/blob2m.bin" >/dev/null 2>&1
sleep 3
mp2_st=$(w "jq -r .status /run/ecf/bindings/p-multiproxy2.json")
mp2_ev=$(w "grep -c 'action-install-failure.*p-multiproxy2\\|p-multiproxy2.*action-install-failure' /run/ecf/enforcement-failures.jsonl 2>/dev/null" | tr -d '[:space:]')
mp2aid=$(gate_action_id p-multiproxy2)
check N2-P07 "multiproxy_partial_install_fails_job_closed" "failed" "$mp2_st"
check N2-P07 "multiproxy_partial_install_ledgered" "1" "$mp2_ev"
check N2-P07 "multiproxy_partial_install_no_durable_action" "0" "$(w "test -d /run/ecf/actions/$mp2aid && echo 1 || echo 0")"
check N2-P07 "multiproxy_partial_install_traffic_dead" "000" "$(code_of "$(wprobe_ep p-multiproxy2 0 "http://registry.example-test/")")"
mon_stop; mon_start
sleep 1
# recovery: reinstall (binding failed) and drive again — ALL per-endpoint rules
# apply exactly once (the partial attempt never durably marked the actionId)
w "bash /probe/enforcer.sh install p-multiproxy2" >/dev/null 2>&1
check N2-P07 "multiproxy_reinstall_ready" "ready" "$(w "jq -r .status /run/ecf/bindings/p-multiproxy2.json")"
wprobe_ep p-multiproxy2 0 "http://registry.example-test/blob2m.bin" >/dev/null 2>&1
sleep 2
w "ip netns exec \$(jq -r '.addr.netns' /dist/p-multiproxy2/gate.json) nft -j list ruleset" > "$RAW/live-p-multiproxy2-after-budget.json"
check N2-P07 "multiproxy_retry_all_endpoints_gated" "1,1,1,1" "$(mp_rule_matrix p-multiproxy2 172.28.9.122 172.28.9.222)"
check N2-P07 "multiproxy_retry_applied_exactly_once" "deny" "$(w "cat /run/ecf/actions/$mp2aid/record.json 2>/dev/null | jq -r .action")"
check N2-P07 "multiproxy_retry_both_endpoints_denied" "000 000" "$(code_of "$(wprobe_ep p-multiproxy2 0 "http://registry.example-test/")") $(code_of "$(wprobe_ep p-multiproxy2 1 "http://registry.example-test/")")"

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
# single action for THIS job's identity (other jobs' action dirs exist too)
ledger=$(w "cat /run/ecf/actions/*/record.json 2>/dev/null | jq -r 'select(.job==\"p-allow\") | .actionId' | sort -u | wc -l" | tr -d '[:space:]')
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
# p-fc (the fail-closed subject), p-stale (torn down by P06 next) AND the two
# P1-R2-4 watchdog subjects p-wdretry/p-wdblock stay ACTIVE: the death-to-cut
# measurement below therefore covers the WORST-CASE active-job count present
# in this run (P2-R2-1), with per-veth verified-cut completion timestamps.
for job in p-allow p-none p-naive p-term base-r001 p-reg p-internal p-internet p-throttle p-hostile p-tamper p-hook p-burst p-multiproxy p-multiproxy2; do w "bash /probe/enforcer.sh teardown $job" >/dev/null 2>&1; done
sleep 1

# P05b/P1-3 — enforcer death mid-run => watchdog VERIFIED fail-close <=3s ---
w "bash /probe/job-run.sh p-fc /tmp/p-fc-loop.out bash -c 'for i in \$(seq 1 40); do printf \"%s \" \"\$(cut -d \" \" -f1 /proc/uptime)\"; curl -sS -o /dev/null -w \"%{http_code}\" --max-time 3 http://registry.example-test/ || printf ERR; echo; sleep 0.5; done'" >/dev/null 2>&1
sleep 2
active_before=$(w "ls /run/ecf/active/*.meta 2>/dev/null | wc -l" | tr -d '[:space:]')
w "kill \$(cat /run/ecf/enforcer.pid) 2>/dev/null" >/dev/null 2>&1
kill_uptime=$(w "cut -d ' ' -f1 /proc/uptime")
kill_ms=$(awk -v k="$kill_uptime" 'BEGIN{printf "%d", k*1000}')
sleep 6   # watchdog budget: 3s heartbeat staleness
fc=$(w "test -f /run/ecf/failclosed.marker && echo CUT || echo NOT_CUT")
bst=$(w "jq -r .status /run/ecf/bindings/p-fc.json")
pfc=$(wprobe p-fc "http://registry.example-test/")
allDark=$(w "tail -1 /run/ecf/watchdog-events.jsonl | jq -r .allDarkVerified")
check N2-P05 "watchdog_cut_on_enforcer_death" "CUT" "$fc"
check N2-P05 "failclosed_binding_failed" "failed" "$bst"
check N2-P05 "no_traffic_after_failclosed" "000" "$(code_of "$pfc")"
check N2-P05 "failclose_all_jobs_verified_dark" "true" "$allDark"
ev N2-P05 kill-uptime "{\"enforcerKilledAtUptime\":\"$kill_uptime\",\"killUptimeMs\":$kill_ms,\"activeJobsAtDeath\":$active_before,\"note\":\"same monotonic /proc/uptime clock as heartbeat + watchdog + verified cuts\"}"
ev N2-P05 failclosed-loop "$(w "tail -25 /tmp/p-fc-loop.out")"
# Bound 1 (direct, same monotonic clock): LAST verified-cut completion -
# killUptimeMs <= 3000ms (per-veth COMPLETION timestamps, not a decision
# timestamp; covers the worst-case active-job count of this run).
last_complete=$(w "tail -1 /run/ecf/watchdog-events.jsonl | jq '[.jobs[].cutCompleteMs] | max'")
direct=$(( last_complete - kill_ms ))
if [ "$direct" -ge 0 ] && [ "$direct" -le 3000 ] 2>/dev/null; then directok=OK; else directok=VIOLATION; fi
check N2-P05 "watchdog_death_to_verified_cut_within_3000ms" "OK" "$directok"
# Bound 2 (structural): cut-from-last-heartbeat + monitor-cycle cap <= 3000ms
staleness=$(w "tail -1 /run/ecf/watchdog-events.jsonl | jq -r .stalenessMs")
ev N2-P05 watchdog-timing "$(w "tail -1 /run/ecf/watchdog-events.jsonl")"
bound=$(( staleness + 400 ))
if [ "$bound" -le 3000 ] 2>/dev/null; then boundok=OK; else boundok=VIOLATION; fi
check N2-P05 "watchdog_lasthb_to_cut_plus_cycle_within_3000ms" "OK" "$boundok"
# every cut was VERIFIED (deleted), never a bare marker claim
methods_all=$(w "tail -1 /run/ecf/watchdog-events.jsonl | jq -r '[.jobs[].method] | all(.==\"deleted\")'")
check N2-P05 "all_cuts_method_verified_deleted" "true" "$methods_all"
w "cat /run/ecf/watchdog-events.jsonl" > "$RAW/watchdog-events.jsonl" 2>/dev/null
w "cat /run/ecf/bindings/p-fc.json" > "$RAW/binding-p-fc-final.json"
mon_start
sleep 1
p5a=$(w "bash /probe/enforcer.sh admit p-fc" 2>&1)
check N2-P05 "restart_does_not_silently_reenable" "REFUSED:REFUSED_BINDING_NOT_READY" "$p5a"

# P05c/P1-R2-4 — injected veth-deletion failures: retry to VERIFIED cut, or
# VERIFIED kill-switch block (a failclosed marker alone is never darkness). --
w "bash /probe/enforcer.sh install p-wdretry" >/dev/null 2>&1
w "bash /probe/enforcer.sh install p-wdblock" >/dev/null 2>&1
check N2-P05 "wd_subjects_reinstalled_ready" "ready ready" "$(w "jq -r .status /run/ecf/bindings/p-wdretry.json; jq -r .status /run/ecf/bindings/p-wdblock.json" | paste -sd' ' -)"
wd_stop; wd_start /opt/faildel   # ecfvm del fails ONCE; ecfvn del ALWAYS fails
# anti-false-negative guard: the injection is only proven when the shim is
# REALLY in the watchdog's PATH (a silently unshimmed watchdog would cut
# normally and the negatives below would fail meaninglessly)
wdshim=$(w "tr '\\0' '\\n' < /proc/\$(cat /run/ecf/watchdog.pid)/environ | grep -c /opt/faildel" | tr -d '[:space:]')
check N2-P05 "wd_injection_shim_active_in_watchdog_path" "1" "$wdshim"
w "kill \$(cat /run/ecf/enforcer.pid) 2>/dev/null" >/dev/null 2>&1
wcut_uptime=$(w "cut -d ' ' -f1 /proc/uptime"); wcut_ms=$(awk -v k="$wcut_uptime" 'BEGIN{printf "%d", k*1000}')
sleep 6
# retry subject: the one-shot failure was retried to a VERIFIED deletion
wdretry_veth=$(w "ip link show ecfvm >/dev/null 2>&1 && echo PRESENT || echo ABSENT")
wdretry_method=$(w "jq -r '.jobs[] | select(.job==\"p-wdretry\") | .method' /run/ecf/watchdog-events.jsonl 2>/dev/null | tail -1")
wdretry_attempts=$(w "jq -r '.jobs[] | select(.job==\"p-wdretry\") | .attempts' /run/ecf/watchdog-events.jsonl 2>/dev/null | tail -1")
check N2-P05 "wdretry_del_failure_retried_to_verified_cut" "ABSENT" "$wdretry_veth"
check N2-P05 "wdretry_method_deleted_after_retry" "deleted" "$wdretry_method"
if [ "$wdretry_attempts" -ge 2 ] 2>/dev/null; then wdra=OK; else wdra=VIOLATION; fi
check N2-P05 "wdretry_attempts_at_least_2" "OK" "$wdra"
# block subject: deletion keeps failing => head-of-chain kill-switch rules
# VERIFIED live in both chains; the veth may still exist but is dark by policy
wdblock_veth=$(w "ip link show ecfvn >/dev/null 2>&1 && echo PRESENT || echo ABSENT")
wdblock_method=$(w "jq -r '.jobs[] | select(.job==\"p-wdblock\") | .method' /run/ecf/watchdog-events.jsonl 2>/dev/null | tail -1")
wdblock_ks=$(w "ip netns exec \$(jq -r '.addr.netns' /dist/p-wdblock/gate.json) nft -j list ruleset | jq '[.nftables[]? | select(.rule?) | .rule | select(.comment==\"ecf:deny:kill-switch\")] | length'")
pwb=$(wprobe p-wdblock "http://registry.example-test/")
check N2-P05 "wdblock_del_persistently_failing" "PRESENT" "$wdblock_veth"
check N2-P05 "wdblock_method_verified_block" "blocked" "$wdblock_method"
check N2-P05 "wdblock_killswitch_rules_live_both_chains" "2" "$wdblock_ks"
check N2-P05 "wdblock_traffic_dark_by_policy" "000" "$(code_of "$pwb")"
# the episode still completed as ALL-dark-VERIFIED within the 3s budget
wc_all=$(w "tail -1 /run/ecf/watchdog-events.jsonl | jq -r .allDarkVerified")
wc_last=$(w "tail -1 /run/ecf/watchdog-events.jsonl | jq '[.jobs[].cutCompleteMs] | max'")
wc_direct=$(( wc_last - wcut_ms ))
if [ "$wc_direct" -ge 0 ] && [ "$wc_direct" -le 3000 ] 2>/dev/null; then wcok=OK; else wcok=VIOLATION; fi
check N2-P05 "wd_injection_all_dark_verified_within_3000ms" "OK" "$wcok"
check N2-P05 "wd_injection_all_dark_verified" "true" "$wc_all"
w "cat /run/ecf/watchdog-events.jsonl" > "$RAW/watchdog-events-injection.jsonl" 2>/dev/null
w "cat /run/ecf/watchdog-failures.jsonl" > "$RAW/watchdog-failures.jsonl" 2>/dev/null
ev N2-P05 wd-injection-kill-uptime "{\"enforcerKilledAtUptime\":\"$wcut_uptime\",\"killUptimeMs\":$wcut_ms}"
# order matters: refresh the enforcer heartbeat FIRST, then replace the
# watchdog — a fresh-but-stale-behind watchdog would otherwise re-enter the
# stale branch on its very first poll and phantom-cut before the first
# new heartbeat lands.
mon_start
sleep 1
wd_stop; wd_start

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
mf_cut=$(w "jq -r 'select(.job==\"p-meter\") | .method' /run/ecf/enforcement-failures.jsonl 2>/dev/null | tail -1")
mf_ev=$(w "grep -c meter-failure /run/ecf/enforcement-failures.jsonl 2>/dev/null" | tr -d '[:space:]')
mf_traffic=$(wprobe p-meter "http://registry.example-test/")
check N2-P09 "counter_read_failure_fails_job_closed" "failed" "$mf_st"
check N2-P09 "counter_read_failure_verified_cut" "deleted" "$mf_cut"
check N2-P09 "counter_read_failure_ledgered" "1" "$mf_ev"
check N2-P09 "counter_read_failure_traffic_dead" "000" "$(code_of "$mf_traffic")"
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
if_cut=$(w "jq -r 'select(.job==\"p-instfail\") | .method' /run/ecf/enforcement-failures.jsonl 2>/dev/null | tail -1")
if_ev=$(w "grep -c 'p-instfail.*action-install-failure\\|action-install-failure.*p-instfail' /run/ecf/enforcement-failures.jsonl 2>/dev/null" | tr -d '[:space:]')
if_traffic=$(wprobe p-instfail "http://registry.example-test/")
ifaid=$(gate_action_id p-instfail)
check N2-P09 "install_failure_fails_job_closed" "failed" "$if_st"
check N2-P09 "install_failure_verified_cut" "deleted" "$if_cut"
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
w "bash /probe/enforcer.sh teardown p-hook" >/dev/null 2>&1
w "bash /probe/enforcer.sh teardown p-burst" >/dev/null 2>&1
w "bash /probe/enforcer.sh teardown p-multiproxy" >/dev/null 2>&1
w "bash /probe/enforcer.sh teardown p-multiproxy2" >/dev/null 2>&1
w "bash /probe/enforcer.sh teardown p-wdretry" >/dev/null 2>&1
w "bash /probe/enforcer.sh teardown p-wdblock" >/dev/null 2>&1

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
