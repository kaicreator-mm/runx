#!/bin/bash
# enforcer.sh — N002 F3 disposable probe enforcer. NOT production code.
#
# Models the node-local enforcement daemon the N002 mechanism requires. It
# owns the per-job packet boundary on the worker:
#   install  — cost precondition FIRST (P1-5: unsupported max_external_cost is
#              refused before ANY namespace/veth/process exists), then netns
#              FIRST dark (no interfaces), nft ruleset, veth, EXACT ordered
#              readback diff against the compiled readback.json (P1-2),
#              current enforcer heartbeat (P1-3: stale/missing heartbeat
#              makes the install NOT ready) -> binding ready
#              (N001 §5 enforcement-before-readiness; a namespace that has
#              not passed verification has no path out at all).
#   monitor  — poll the live nft byte counters at the packet boundary; a
#              counter-read FAILURE fails the job closed (cut + failed, P1-4),
#              never a healthy skip; on threshold crossing apply the declared
#              budget action EXACTLY once per stable actionId with verify-
#              then-mark ordering (a rule-install failure never marks the
#              actionId durably applied and fails the job closed; safe retry
#              detects an already-installed rule and finalizes idempotently).
#   heartbeat— liveness for the watchdog, written on the monotonic
#              /proc/uptime clock; watchdog cuts the veth within the 3s
#              budget when stale (fail-closed, N001 §6.3).
#   admit    — fail-closed admission (mirror of @ecf/network evaluateAdmission):
#              REFUSED_UNSUPPORTED_HARD_COST / NO_BINDING / NOT_READY /
#              IDENTITY_MISMATCH / POLICY_REVISION_MISMATCH /
#              ENFORCER_IDENTITY_MISMATCH / STALE — never a Runtime READY
#              without an installed, current, identity-matching, revision-
#              matching binding.
#   teardown — destroy the namespace, mark the binding stale/finalized.
#
# All state lives in /run/ecf. Configs are read from /dist (compiled on the
# host by gen-configs.ts via the real @ecf/network modules).
set -uo pipefail
DIST=/dist
RUN=/run/ecf
HB=$RUN/heartbeat
HB_BUDGET_MS=3000
mkdir -p "$RUN/bindings" "$RUN/actions" "$RUN/active" "$RUN/admissions" 2>/dev/null || true

log() { printf '%s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*" >> "$RUN/enforcer.log"; }
jqr() { jq -r "$1" "${2:-/dev/stdin}"; }
now_uptime() { cut -d' ' -f1 /proc/uptime; }

# Heartbeat freshness on the SAME monotonic clock the watchdog reads.
# Echoes "STALE" for a missing/garbage heartbeat (fail-closed direction).
hb_age_ms() {
  local hb; hb=$(cat "$HB" 2>/dev/null || true)
  case "$hb" in ''|*[!0-9.]*) echo STALE; return ;; esac
  awk -v n="$(now_uptime)" -v h="$hb" 'BEGIN{printf "%d\n", (n-h)*1000}'
}

# Canonical live-rule lines "chain\tcomment\tverdict\ttoken,token,..." — the
# bash mirror of the TS normalizeRule() token model, diffed against the
# compiled /dist/<job>/readback.json spec for EXACT ordered readback (P1-2).
norm_rules() { # $1 = live nft -j json file
  jq -r '
    def lft($l): if $l.payload then ($l.payload.protocol+"."+$l.payload.field)
                 elif $l.meta then ("meta."+$l.meta.key)
                 elif $l.ct then ("ct."+$l.ct.key)
                 else "match.unknown" end;
    def rgt($r): if ($r|type)=="string" then $r
                 elif ($r|type)=="number" then ($r|tostring)
                 elif ($r|type)=="array" then ($r|join(","))
                 elif ($r|type)=="object" and $r.prefix then ($r.prefix.addr+"/"+($r.prefix.len|tostring))
                 else ($r|tostring) end;
    [.nftables[]? | select(.rule?) | .rule | select(.family=="inet" and .table=="ecf_job")] as $rs
    | ($rs[] | [.chain // "?",
                .comment // "",
                ([.expr[]? | keys[] | select(.=="accept" or .=="drop")] | join(",")),
                ([.expr[]? | to_entries[]
                   | if .key=="match" then (lft(.value.left) + (if .value.op=="in" then " in " else "==" end) + rgt(.value.right))
                     elif .key=="counter" then "counter"
                     elif .key=="limit" then ("limit(rate="+(.value.rate|tostring)+" "+((.value.rate_unit // "?")|tostring)+"/"+((.value.per // "?")|tostring)+(if .value.inv then ",inv" else "" end)+")")
                     elif .key=="accept" or .key=="drop" then empty
                     else ("unknown:"+.key) end] | join(","))]
      | @tsv)
  ' "$1"
}

# ---------------------------------------------------------------- admission --
# Mirror of evaluateAdmission() ordering: cost-capability check FIRST (frozen
# successor rule), then binding existence/identity/policy+enforcer
# currentness/status. The host driver re-checks every decision through the TS
# evaluateAdmission for the evidence record; the two must agree.
cmd_admit() { # $1=job
  local job=$1
  local g=$DIST/$job/gate.json
  local cost maxb class epoch lease idt grev genf genv
  cost=$(jqr '.spec.max_external_cost // empty' "$g"); maxb=$(jqr '.spec.max_external_bytes // empty' "$g")
  class=$(jqr '.scenario.egressClass' "$g"); epoch=$(jqr '.binding.epoch' "$g"); lease=$(jqr '.binding.leaseId' "$g")
  idt=$(jqr '.binding.jobId' "$g"); grev=$(jqr '.policyRevision' "$g")
  genf=$(jqr '.binding.enforcerId' "$g"); genv=$(jqr '.binding.enforcerRevision' "$g")
  local bf=$RUN/bindings/$job.json reason=ADMIT detail="binding ready; enforcement installed and verified"
  if [ -n "$cost" ] && [ "$cost" != "null" ] && [ ! -f "$RUN/hard-cost-capability" ]; then
    reason=REFUSED_UNSUPPORTED_HARD_COST
    detail="max_external_cost=$cost requested but no current hard-cost enforcement capability is registered; admission fails closed before Runtime READY"
  elif [ ! -f "$bf" ]; then
    reason=REFUSED_NO_BINDING; detail="no NetworkEnforcementBinding exists for this execution identity"
  else
    local bst bjob bleed bep brev benf benv
    bst=$(jqr '.status' "$bf"); bjob=$(jqr '.jobId' "$bf"); bleed=$(jqr '.leaseId' "$bf"); bep=$(jqr '.epoch' "$bf")
    brev=$(jqr '.policyRevision' "$bf"); benf=$(jqr '.enforcerId' "$bf"); benv=$(jqr '.enforcerRevision' "$bf")
    if [ "$bjob" != "$idt" ] || [ "$bleed" != "$lease" ] || [ "$bep" != "$epoch" ]; then
      reason=REFUSED_IDENTITY_MISMATCH; detail="binding identity $bjob/$bleed/$bep does not match execution identity $idt/$lease/$epoch"
    elif [ "$brev" != "$grev" ]; then
      reason=REFUSED_POLICY_REVISION_MISMATCH; detail="binding policyRevision ${brev:0:16}… does not match the current intended revision ${grev:0:16}… — a ready binding compiled for another policy is refused before Runtime READY"
    elif [ "$benf" != "$genf" ] || [ "$benv" != "$genv" ]; then
      reason=REFUSED_ENFORCER_IDENTITY_MISMATCH; detail="binding enforcer $benf@$benv does not match the current enforcer $genf@$genv"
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

  # P1-5 installer precondition — BEFORE any resource (netns/veth/process)
  # exists and before any state is written: a max_external_cost policy with no
  # registered hard-cost capability is unconditionally refused. This is not a
  # caller-convention: invoking install directly on such a policy creates
  # ZERO namespaces, ZERO veths and ZERO processes.
  local cost; cost=$(jqr '.spec.max_external_cost // empty' "$g")
  if [ -n "$cost" ] && [ "$cost" != "null" ] && [ ! -f "$RUN/hard-cost-capability" ]; then
    log "install $job: REFUSED_UNSUPPORTED_HARD_COST — installer precondition failed; no namespace/veth/process created"
    addcheck cost-precondition FAIL "max_external_cost=$cost with no registered hard-cost capability"
    jq -cn --arg t "$(date -u +%Y-%m-%dT%H:%M:%SZ)" --arg j "$job" \
      '{at:$t, job:$j, reason:"REFUSED_UNSUPPORTED_HARD_COST", phase:"install-precondition", resourcesCreated:0}' \
      >> "$RUN/admissions/install-refusals.jsonl"
    return 1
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
    # chain policies must be drop in BOTH directions
    [ "$(jq -r '[.nftables[]? | select(.chain? and .chain.table=="ecf_job" and .chain.name=="output") | .chain.policy] | join(",")' "$live")" = "drop" ] \
      || { ok=0; addcheck ruleset-installed FAIL "output policy not drop"; }
    [ "$(jq -r '[.nftables[]? | select(.chain? and .chain.table=="ecf_job" and .chain.name=="input") | .chain.policy] | join(",")' "$live")" = "drop" ] \
      || { ok=0; addcheck ruleset-installed FAIL "input policy not drop"; }
    # P1-2 EXACT ordered readback: normalize the live ruleset into the same
    # canonical token model as the compiled spec and diff — a same-comment
    # altered address, a foreign/injected/removed/reordered rule all FAIL.
    norm_rules "$live" > "$RUN/live-$job.norm"
    jq -r '.[] | [.chain, .comment, .verdict, (.tokens | join(","))] | @tsv' "$DIST/$job/readback.json" > "$RUN/exp-$job.norm"
    if diff -u "$RUN/exp-$job.norm" "$RUN/live-$job.norm" > "$RUN/readback-$job.diff" 2>&1; then
      addcheck ruleset-installed PASS "exact ordered readback equals the compiled spec"
    else
      ok=0; addcheck ruleset-installed FAIL "live ruleset differs from the compiled exact readback (see readback-$job.diff)"
    fi
    # revision tag current (subsumed by the exact diff; kept as a distinct check id)
    jq -e --arg rev "ecf:policy-rev=$rev16" '[.nftables[]? | select(.rule?) | .rule.comment // empty | select(. == $rev)] | length == 1' "$live" >/dev/null \
      && addcheck revision-current PASS || { ok=0; addcheck revision-current FAIL "live revision tag != $rev16"; }
    # P1-3: a stale/missing enforcer heartbeat makes the install NOT ready.
    local hbage; hbage=$(hb_age_ms)
    if [ "$hbage" != "STALE" ] && [ "$hbage" -le "$HB_BUDGET_MS" ] 2>/dev/null; then
      addcheck enforcer-current PASS "heartbeat age ${hbage}ms <= ${HB_BUDGET_MS}ms (/proc/uptime clock)"
    else
      ok=0; addcheck enforcer-current FAIL "heartbeat age ${hbage}ms (stale/missing enforcer) — install cannot be ready"
    fi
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

# ---------------------------------------------------------------- fail-close --
# P1-4 fail-close primitive: enforcement for a job is no longer trustworthy
# (meter unreadable / action rule unverifiable) => its veth is deleted NOW
# (the namespace goes dark — strictly stronger than starving the heartbeat for
# that job), the binding is marked failed and the job leaves the active set.
# If even the veth cut fails, the global heartbeat is removed so the watchdog
# cuts EVERYTHING (last-resort fail-closed). The event ledger records why.
__fail_close() { # job ns veth reason detail
  local job=$1 ns=$2 vh=$3 reason=$4 detail="${5:-}"
  local ts cut=0
  ts=$(date -u +%Y-%m-%dT%H:%M:%SZ)
  ip link del "$vh" 2>>"$RUN/enforcer.log" && cut=1
  if [ -f "$RUN/bindings/$job.json" ]; then
    jq --arg t "$ts" '.status="failed" | .failClosedAt=$t' "$RUN/bindings/$job.json" > "$RUN/bindings/$job.json.tmp" \
      && mv "$RUN/bindings/$job.json.tmp" "$RUN/bindings/$job.json"
  fi
  rm -f "$RUN/active/$job.meta"
  jq -cn --arg t "$ts" --arg j "$job" --arg r "$reason" --arg d "$detail" --argjson cut "$cut" \
    '{at:$t, job:$j, reason:$r, detail:$d, vethCut:$cut}' >> "$RUN/enforcement-failures.jsonl"
  log "fail-close $job: $reason ($detail) vethCut=$cut"
  [ "$cut" = "1" ] || rm -f "$HB"
}

# ------------------------------------------------------------------ monitor --
__external_bytes() { # ns -> bytes on egress-proxy allow counters, or "ERR"
  local out v
  if ! out=$(ip netns exec "$1" nft -j list ruleset 2>/dev/null); then echo ERR; return; fi
  v=$(printf '%s' "$out" | jq '
    if ([.nftables[]? | select(.table? and .table.name=="ecf_job")] | length) == 0 then null
    else [.nftables[]? | select(.rule?) | .rule
         | select((.comment // "") | startswith("ecf:allow:egress-proxy"))
         | .expr[]? | .counter.bytes // 0] | add // 0
    end' 2>/dev/null)
  case "$v" in ''|null|*[!0-9]*) echo ERR ;; *) echo "$v" ;; esac
}

# live count of rules carrying a comment prefix, optionally per chain
__rule_count() { # ns commentPrefix [chain] -> count (0 on unreadable)
  ip netns exec "$1" nft -j list ruleset 2>/dev/null \
    | jq --arg c "$2" --arg chain "${3:-}" \
      '[.nftables[]? | select(.rule?) | .rule | select((.comment // "") | startswith($c)) | select(if $chain == "" then true else .chain == $chain end)] | length' 2>/dev/null \
    || echo 0
}

__apply_action() { # job ns veth bytes threshold action actionId
  local job=$1 ns=$2 vh=$3 bytes=$4 thr=$5 action=$6 aid=$7
  local dir=$RUN/actions/$aid
  [ -d "$dir" ] && return 0  # already finalized: idempotent no-op (N001 §9)

  local label rules
  case "$action" in
    deny)     label="ecf:deny:budget:$aid";     rules=$(jqr '.budget.denyRulesText // empty' "$RUN/bindings/$job.gate.json" 2>/dev/null) ;;
    throttle) label="ecf:throttle:budget:$aid"; rules=$(jqr '.budget.throttleRulesText // empty' "$RUN/bindings/$job.gate.json" 2>/dev/null) ;;
    *)        label="" ;;                        # terminate: no rule to install
  esac

  if [ -n "$label" ]; then
    # P1-4 ordering: INSTALL each missing direction FIRST (output, then the
    # input mirror — the byte meter is bidirectional, so the action must gate
    # both), VERIFY both are live, and only then create the durable actionId
    # marker. An install failure fails the job closed and leaves the actionId
    # retryable — never "applied". An already-present direction from a
    # crashed earlier attempt is NOT re-inserted (safe exactly-once retry).
    local lineno=0 chain have
    while IFS= read -r line; do
      [ -n "$line" ] || continue
      lineno=$((lineno + 1))
      case $((lineno % 2)) in
        1) chain=output ;;
        *) chain=input ;;
      esac
      have=$(__rule_count "$ns" "$label" "$chain")
      [ "$have" -ge 1 ] && continue
      # shellcheck disable=SC2086
      if ! ip netns exec "$ns" nft $line 2>>"$RUN/enforcer.log"; then
        __fail_close "$job" "$ns" "$vh" action-install-failure "budget rule install failed for actionId $aid ($chain)"
        return 1
      fi
    done <<< "$rules"
    local vout vin
    vout=$(__rule_count "$ns" "$label" output); vin=$(__rule_count "$ns" "$label" input)
    if [ "$vout" -lt 1 ] || [ "$vin" -lt 1 ]; then
      __fail_close "$job" "$ns" "$vh" action-install-failure "budget rule not observable in both directions for actionId $aid"
      return 1
    fi
  fi

  mkdir "$dir" 2>/dev/null || return 0  # concurrent finalization race: no-op
  if [ "$action" = "terminate" ] && [ -f "$RUN/active/$job.pgid" ]; then
    local pgid; pgid=$(cat "$RUN/active/$job.pgid")
    kill -TERM -- "-$pgid" 2>>"$RUN/enforcer.log" || log "action $aid: terminate signal failed (process already gone?)"
  fi
  jq -cn --arg t "$(date -u +%Y-%m-%dT%H:%M:%SZ)" --arg j "$job" --arg a "$action" --arg id "$aid" \
     --argjson b "$bytes" --argjson thr "$thr" \
    '{at:$t, job:$j, action:$a, actionId:$id, externalBytes:$b, threshold:$thr}' > "$dir/record.json"
  log "action $aid applied: $action at $bytes >= $thr ($job)"
}

cmd_monitor() {
  local poll_s=0.05
  while true; do
    mkdir -p "$RUN"
    # heartbeat on the MONOTONIC /proc/uptime clock (same clock as watchdog +
    # evidence): wall-clock jumps cannot fake freshness or staleness. Written
    # ATOMICALLY (tmp + rename) so a concurrent reader can never observe a
    # torn value — a garbage read is fail-closed by the watchdog.
    printf '%s\n' "$(now_uptime)" > "$HB.tmp" && mv -f "$HB.tmp" "$HB"
    local f
    for f in "$RUN"/active/*.meta; do
      [ -e "$f" ] || continue
      local ns vh job; read -r ns vh job <<< "$(cat "$f")"
      local g=$RUN/bindings/$job.gate.json
      [ -f "$g" ] || continue
      local maxb action aid
      maxb=$(jqr '.budget.maxExternalBytes // empty' "$g"); action=$(jqr '.budget.action' "$g"); aid=$(jqr '.budget.actionId' "$g")
      [ -n "$maxb" ] && [ "$maxb" != "null" ] || continue
      local bytes; bytes=$(__external_bytes "$ns")
      if [ "$bytes" = "ERR" ]; then
        # P1-4: an unreadable/unparseable meter is NEVER "zero traffic" —
        # the job fails closed immediately (cut + failed + de-activated).
        # Exception: a namespace that no longer exists is a teardown race
        # (the path is already gone by definition) — deactivate silently.
        if ip netns list 2>/dev/null | grep -q "^$ns "; then
          __fail_close "$job" "$ns" "$vh" meter-failure "nft counter read failed or unparseable"
        else
          rm -f "$RUN/active/$job.meta"
          log "monitor $job: namespace gone (teardown race) — deactivated without fail-close"
        fi
        continue
      fi
      if [ "$bytes" -ge "$maxb" ] 2>/dev/null; then
        __apply_action "$job" "$ns" "$vh" "$bytes" "$maxb" "$action" "$aid"
      fi
    done
    sleep "$poll_s"
  done
}

# ------------------------------------------------------------------ verify --
# On-demand re-verification of an ACTIVE job: the live ruleset must STILL
# equal the compiled exact ordered readback and the enforcer heartbeat must
# still be current. Any mismatch (e.g. a malicious same-comment altered,
# injected or removed rule) fails the job closed — binding failed + veth cut —
# so subsequent admission is refused BEFORE Runtime READY (F3 P1-2).
cmd_verify() { # $1=job
  local job=$1
  local g=$DIST/$job/gate.json
  local ns vh
  ns=$(jqr '.addr.netns' "$g"); vh=$(jqr '.addr.vethHost' "$g")
  local live=/run/ecf/verify-$job.json
  if ! ip netns exec "$ns" nft -j list ruleset > "$live" 2>/dev/null; then
    __fail_close "$job" "$ns" "$vh" verify-failure "live ruleset unreadable during re-verification"
    return 1
  fi
  norm_rules "$live" > "$RUN/verify-$job.norm"
  jq -r '.[] | [.chain, .comment, .verdict, (.tokens | join(","))] | @tsv' "$DIST/$job/readback.json" > "$RUN/vexp-$job.norm"
  local hbage; hbage=$(hb_age_ms)
  if diff -u "$RUN/vexp-$job.norm" "$RUN/verify-$job.norm" > "$RUN/verify-$job.diff" 2>&1 \
     && [ "$hbage" != "STALE" ] && [ "$hbage" -le "$HB_BUDGET_MS" ] 2>/dev/null; then
    log "verify $job: PASS (exact ordered readback + current heartbeat)"
    rm -f "$RUN/verify-$job.diff"
    return 0
  fi
  __fail_close "$job" "$ns" "$vh" verify-failure "live ruleset != exact compiled readback (or stale heartbeat); see verify-$job.diff"
  return 1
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
  verify)   cmd_verify "$2" ;;
  teardown) cmd_teardown "$2" ;;
  fail)     cmd_mark_failed "$2" ;;
  monitor)  cmd_monitor ;;
  *) echo "usage: enforcer.sh {install|admit|verify|teardown|fail|monitor} <job>" >&2; exit 2 ;;
esac
