#!/bin/bash
# enforcer.sh — N002 F3 disposable probe enforcer. NOT production code.
#
# Models the node-local enforcement daemon the N002 mechanism requires. It
# owns the per-job packet boundary on the worker:
#   install  — netns FIRST dark (no interfaces), then nft ruleset, then veth,
#              then ordered readiness verification -> binding ready
#              (N001 §5 enforcement-before-readiness; a namespace that has not
#              passed verification has no path out at all).
#   monitor  — poll the live nft byte counters at the packet boundary; on
#              threshold crossing apply the declared budget action EXACTLY
#              once per stable actionId (N001 §9 idempotency).
#   heartbeat— liveness for the watchdog; watchdog cuts the veth when stale
#              (fail-closed: no unrestricted interval, N001 §6.3).
#   admit    — fail-closed admission (mirror of @ecf/network evaluateAdmission):
#              REFUSED_UNSUPPORTED_HARD_COST / NO_BINDING / NOT_READY /
#              IDENTITY_MISMATCH / STALE — never a Runtime READY without an
#              installed, current, identity-matching binding.
#   teardown — destroy the namespace, mark the binding stale/finalized.
#
# All state lives in /run/ecf. Configs are read from /dist (compiled on the
# host by gen-configs.ts via the real @ecf/network modules).
set -uo pipefail
DIST=/dist
RUN=/run/ecf
HB=$RUN/heartbeat
mkdir -p "$RUN/bindings" "$RUN/actions" "$RUN/active" "$RUN/admissions" 2>/dev/null || true

log() { printf '%s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*" >> "$RUN/enforcer.log"; }
jqr() { jq -r "$1" "${2:-/dev/stdin}"; }

# ---------------------------------------------------------------- admission --
# Mirror of evaluateAdmission() ordering: cost-capability check FIRST (frozen
# successor rule), then binding existence/identity/status. The host driver
# re-checks every decision through the TS evaluateAdmission for the evidence
# record; the two must agree.
cmd_admit() { # $1=job
  local job=$1
  local g=$DIST/$job/gate.json
  local cost maxb class epoch lease idt
  cost=$(jqr '.spec.max_external_cost // empty' "$g"); maxb=$(jqr '.spec.max_external_bytes // empty' "$g")
  class=$(jqr '.scenario.egressClass' "$g"); epoch=$(jqr '.binding.epoch' "$g"); lease=$(jqr '.binding.leaseId' "$g")
  idt=$(jqr '.binding.jobId' "$g")
  local bf=$RUN/bindings/$job.json reason=ADMIT detail="binding ready; enforcement installed and verified"
  if [ -n "$cost" ] && [ "$cost" != "null" ] && [ ! -f "$RUN/hard-cost-capability" ]; then
    reason=REFUSED_UNSUPPORTED_HARD_COST
    detail="max_external_cost=$cost requested but no current hard-cost enforcement capability is registered; admission fails closed before Runtime READY"
  elif [ ! -f "$bf" ]; then
    reason=REFUSED_NO_BINDING; detail="no NetworkEnforcementBinding exists for this execution identity"
  else
    local bst bjob bleed bep
    bst=$(jqr '.status' "$bf"); bjob=$(jqr '.jobId' "$bf"); bleed=$(jqr '.leaseId' "$bf"); bep=$(jqr '.epoch' "$bf")
    if [ "$bjob" != "$idt" ] || [ "$bleed" != "$lease" ] || [ "$bep" != "$epoch" ]; then
      reason=REFUSED_IDENTITY_MISMATCH; detail="binding identity $bjob/$bleed/$bep does not match execution identity $idt/$lease/$epoch"
    elif [ "$bst" = "stale" ]; then
      reason=REFUSED_STALE_BINDING; detail="binding is stale after job/lease/epoch turnover"
    elif [ "$bst" != "ready" ]; then
      reason=REFUSED_BINDING_NOT_READY; detail="binding status is \"$bst\", not \"ready\" (enforcement-before-readiness, N001 §5)"
    fi
  fi
  local rec
  rec=$(jq -cn --arg t "$(date -u +%Y-%m-%dT%H:%M:%SZ)" --arg j "$job" --arg r "$reason" --arg d "$detail" \
    '{at:$t, job:$j, reason:$r, detail:$d}')
  echo "$rec" >> "$RUN/admissions/admissions.jsonl"
  [ "$reason" = "ADMIT" ] && echo ADMIT || echo "REFUSED:$reason"
  return 0
}

# ------------------------------------------------------------------ install --
cmd_install() { # $1=job
  local job=$1
  local g=$DIST/$job/gate.json
  local ns vh vj cidr gw resolver mode
  ns=$(jqr '.addr.netns' "$g"); vh=$(jqr '.addr.vethHost' "$g"); vj=$(jqr '.addr.vethJob' "$g")
  cidr=$(jqr '.addr.jobCidr' "$g"); gw=$(jqr '.addr.jobGateway' "$g"); resolver=$(jqr '.addr.resolver' "$g")
  mode=$(jqr '.scenario.gateMode' "$g")
  local checks="[]"
  addcheck() { checks=$(echo "$checks" | jq --arg id "$1" --arg r "$2" --arg d "${3:-}" '. + [{id:$id,result:$r,detail:$d}]'); }

  # A binding must not pre-exist (install is per identity/epoch).
  if [ -f "$RUN/bindings/$job.json" ] && [ "$(jqr '.status' "$RUN/bindings/$job.json")" != "failed" ]; then
    log "install $job: refusing over existing binding"; return 1
  fi
  cp "$g" "$RUN/bindings/$job.gate.json"

  # 1) namespace created DARK: only a down loopback, no addresses, no routes.
  ip netns del "$ns" 2>/dev/null || true
  ip link del "$vh" 2>/dev/null || true
  ip netns add "$ns" || { log "install $job: netns add failed"; return 1; }

  if [ "$mode" = "gate" ] || [ "$mode" = "naive" ]; then
    # 2) install the nft ruleset BEFORE any interface exists in the namespace:
    #    a namespace that has not been verified has no path out at all.
    if ! ip netns exec "$ns" nft -f "$DIST/$job/gate.nft" 2>>"$RUN/enforcer.log"; then
      addcheck ruleset-installed FAIL "nft -f rejected the compiled gate"
      __finish_install "$job" "$ns" "$vh" unavailable "$checks"; return 1
    fi
  fi
  # mode "none" (BASELINE-R001-REPRO): deliberately NO ruleset — open path.

  # 3) materialize connectivity: veth + addresses + default route + resolver.
  ip link add "$vh" type veth peer name "$vj"
  ip link set "$vj" netns "$ns"
  ip addr add "$gw/30" dev "$vh"; ip link set "$vh" up
  ip -n "$ns" addr add "$cidr" dev "$vj"
  ip -n "$ns" link set lo up; ip -n "$ns" link set "$vj" up
  ip -n "$ns" route add default via "$gw"
  mkdir -p "/etc/netns/$ns"; printf 'nameserver %s\n' "$resolver" > "/etc/netns/$ns/resolv.conf"
  addcheck netns-exists PASS; addcheck veth-materialized PASS

  # 4) ordered readiness verification (N001 §5) — only then READY.
  if [ "$mode" = "gate" ]; then
    local rev16 live=/run/ecf/live-$job.json
    rev16=$(jqr '.policyRevision' "$g" | cut -c1-16)
    ip netns exec "$ns" nft -j list ruleset > "$live"
    local ok=1
    # output policy drop
    [ "$(jq -r '[.nftables[]? | select(.chain? and .chain.table=="ecf_job" and .chain.name=="output") | .chain.policy] | join(",")' "$live")" = "drop" ] || { ok=0; addcheck ruleset-installed FAIL "output policy not drop"; }
    # revision tag current
    jq -e --arg rev "ecf:policy-rev=$rev16" '[.nftables[]? | select(.rule?) | .rule.comment // empty | select(. == $rev)] | length == 1' "$live" >/dev/null || { ok=0; addcheck revision-current FAIL "live revision tag != $rev16"; }
    if [ "$ok" = 1 ]; then addcheck ruleset-installed PASS; addcheck revision-current PASS; fi
    # exact metadata deny count (5 frozen endpoints)
    # metadata deny must exist in BOTH directions (output daddr + input saddr)
    local wantmeta; wantmeta=$(( $(jqr '.compiledPolicy.blocked_endpoints | length' "$g") * 2 ))
    local gotmeta; gotmeta=$(jq '[.nftables[]? | select(.rule?) | .rule.comment // empty | select(. == "ecf:deny:metadata")] | length' "$live")
    [ "$gotmeta" = "$wantmeta" ] || { ok=0; addcheck ruleset-installed FAIL "metadata deny count $gotmeta != $wantmeta"; }
    # no foreign accepts beyond the expected label set
    local labels; labels=$(jqr '.scenario.allowLabels | join(",")' "$g")
    local foreign; foreign=$(jq -r --arg l "$labels" '[.nftables[]? | select(.rule?) | .rule | select([.expr[]? | has("accept")] | any) | (.comment // "") | split("=")[0] | select(($l | split(",")) | index(.) | not)] | length' "$live")
    [ "$foreign" = "0" ] || { ok=0; addcheck ruleset-installed FAIL "$foreign unexpected accept rule(s)"; }
    # enforcer heartbeat current
    local -i age; age=$(( $(date +%s) - $(stat -c %Y "$HB" 2>/dev/null || echo 0) ))
    [ "$age" -le 3 ] && addcheck enforcer-current PASS || addcheck enforcer-current FAIL "heartbeat age ${age}s"
    # scoped proxy reachable from inside the namespace
    local useproxy pip pport
    useproxy=$(jqr '.addr.useSquid' "$g"); pip=$(jqr '.addr.proxyIp' "$g"); pport=$(jqr '.addr.proxyPort' "$g")
    if [ "$useproxy" = "true" ]; then
      if ip netns exec "$ns" timeout 3 bash -c "exec 3<>/dev/tcp/$pip/$pport" 2>/dev/null; then
        addcheck proxy-reachable PASS
      else addcheck proxy-reachable FAIL "tcp $pip:$pport unreachable from netns"; ok=0; fi
    fi
    # approved resolver answers from inside the namespace
    if [ "$(ip netns exec "$ns" dig +short +time=2 +tries=1 "@$resolver" registry.example-test 2>/dev/null | head -1)" = "198.51.100.10" ]; then
      addcheck resolver-reachable PASS
    else addcheck resolver-reachable FAIL "dig via $resolver failed"; ok=0; fi
    [ "$ok" = 1 ] || { __finish_install "$job" "$ns" "$vh" unavailable "$checks"; return 1; }
  else
    addcheck ruleset-installed SKIPPED "mode=$mode (baseline/antipattern: no verification)"
  fi

  __finish_install "$job" "$ns" "$vh" ready "$checks"
  printf '%s %s %s\n' "$ns" "$vh" "$job" > "$RUN/active/$job.meta"
  return 0
}

__finish_install() { # job ns veth status checks
  local job=$1 ns=$2 vh=$3 status=$4 checks=$5
  jq --arg s "$status" --argjson c "$checks" --arg t "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
    '.binding | .status=$s | .checks=$c | .checkedAt=$t' "$RUN/bindings/$job.gate.json" > "$RUN/bindings/$job.json"
  if [ "$status" != "ready" ]; then
    ip netns del "$ns" 2>/dev/null || true; ip link del "$vh" 2>/dev/null || true
    rm -f "$RUN/bindings/$job.gate.json"
  fi
  log "install $job -> $status"
}

# ------------------------------------------------------------------ monitor --
__external_bytes() { # ns -> bytes on egress-proxy allow counters
  ip netns exec "$1" nft -j list ruleset 2>/dev/null \
    | jq '[.nftables[]? | select(.rule?) | .rule | select((.comment // "") | startswith("ecf:allow:egress-proxy")) | .expr[]? | .counter.bytes // 0] | add // 0'
}

__apply_action() { # job ns bytes threshold action actionId
  local job=$1 ns=$2 bytes=$3 thr=$4 action=$5 aid=$6
  local dir=$RUN/actions/$aid
  if mkdir "$dir" 2>/dev/null; then
    local deny
    deny=$(jqr '.budget.denyRuleArgs | join(" ")' "$RUN/bindings/$job.gate.json" 2>/dev/null)
    if [ -n "$deny" ] && [ "$deny" != "null" ]; then
      # unquoted expansion on purpose: the compiled text carries its own
      # quoting (comment "...") which nft parses after joining argv
      # shellcheck disable=SC2086
      ip netns exec "$ns" nft $deny 2>>"$RUN/enforcer.log" || log "action $aid: deny rule apply failed"
    fi
    if [ "$action" = "terminate" ] && [ -f "$RUN/active/$job.pgid" ]; then
      local pgid; pgid=$(cat "$RUN/active/$job.pgid")
      kill -TERM -- "-$pgid" 2>>"$RUN/enforcer.log" || log "action $aid: terminate signal failed (process already gone?)"
    fi
    jq -cn --arg t "$(date -u +%Y-%m-%dT%H:%M:%SZ)" --arg j "$job" --arg a "$action" --arg id "$aid" \
       --argjson b "$bytes" --argjson thr "$thr" \
      '{at:$t, job:$j, action:$a, actionId:$id, externalBytes:$b, threshold:$thr}' > "$dir/record.json"
    log "action $aid applied: $action at $bytes >= $thr ($job)"
  fi
  # mkdir failure = action already applied: idempotent no-op (N001 §9)
}

cmd_monitor() {
  local poll_ms=200
  while true; do
    mkdir -p "$RUN"; touch "$HB"
    local f
    for f in "$RUN"/active/*.meta; do
      [ -e "$f" ] || continue
      local ns job; read -r ns _vh job <<< "$(cat "$f")"
      local g=$RUN/bindings/$job.gate.json
      [ -f "$g" ] || continue
      local maxb action aid
      maxb=$(jqr '.budget.maxExternalBytes // empty' "$g"); action=$(jqr '.budget.action' "$g"); aid=$(jqr '.budget.actionId' "$g")
      [ -n "$maxb" ] && [ "$maxb" != "null" ] || continue
      local bytes; bytes=$(__external_bytes "$ns")
      if [ -n "$bytes" ] && [ "$bytes" -ge "$maxb" ] 2>/dev/null; then
        __apply_action "$job" "$ns" "$bytes" "$maxb" "$action" "$aid"
      fi
    done
    sleep 0.2
  done
}

# ----------------------------------------------------------------- teardown --
cmd_teardown() { # $1=job
  local job=$1
  local f=$RUN/active/$job.meta
  if [ -f "$f" ]; then
    local ns vh; read -r ns vh _ <<< "$(cat "$f")"
    ip netns del "$ns" 2>/dev/null || true
    ip link del "$vh" 2>/dev/null || true
    rm -f "$f" "$RUN/active/$job.pgid"
  fi
  if [ -f "$RUN/bindings/$job.json" ]; then
    jq --arg t "$(date -u +%Y-%m-%dT%H:%M:%SZ)" '.status="stale" | .staleAt=$t' "$RUN/bindings/$job.json" > "$RUN/bindings/$job.json.tmp"
    mv "$RUN/bindings/$job.json.tmp" "$RUN/bindings/$job.json"
    echo "$job finalized $(date -u +%Y-%m-%dT%H:%M:%SZ)" >> "$RUN/registry.jsonl"
  fi
  rm -f "$RUN/bindings/$job.gate.json"
  log "teardown $job -> stale"
}

cmd_mark_failed() { # $1=job (bindings whose enforcement is no longer trustworthy)
  local job=$1
  [ -f "$RUN/bindings/$job.json" ] && jq '.status="unavailable"' "$RUN/bindings/$job.json" > "$RUN/bindings/$job.json.tmp" && mv "$RUN/bindings/$job.json.tmp" "$RUN/bindings/$job.json"
}

case "${1:-}" in
  install)  cmd_install "$2" ;;
  admit)    cmd_admit "$2" ;;
  teardown) cmd_teardown "$2" ;;
  fail)     cmd_mark_failed "$2" ;;
  monitor)  cmd_monitor ;;
  *) echo "usage: enforcer.sh {install|admit|teardown|fail|monitor} <job>" >&2; exit 2 ;;
esac
