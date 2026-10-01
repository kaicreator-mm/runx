#!/bin/bash
# watchdog.sh — N002 F3 probe fail-closed watchdog. NOT production code.
#
# Independent of the enforcer process: when the enforcer heartbeat goes stale
# beyond the trigger threshold, EVERY active job goes DARK, VERIFIED (P1-R2-4):
#   - a veth delete is only trusted once the interface is VERIFIED ABSENT
#     (retried while the stale episode persists); a failclosed marker alone
#     is never accepted as packet darkness;
#   - when deletion keeps failing, a head-of-chain kill-switch drop rule pair
#     is installed in BOTH chains of the job namespace and VERIFIED live
#     (packet darkness by policy) — recorded as method="blocked";
#   - per-job completion is timestamped on the SAME monotonic /proc/uptime
#     clock (P2-R2-1): the measured bound is death→LAST-verified-dark cut,
#     not a decision timestamp.
# A namespace without its veth has no path out (only a down/isolated
# loopback); a kill-switch-blocked namespace drops everything. Either way
# loss of enforcement never creates an unrestricted path (N001 §6.3).
#
# Timing contract (F3 P1-3): the heartbeat carries the enforcer's monotonic
# /proc/uptime timestamp (centisecond resolution). The watchdog computes
# staleness on the SAME clock — no wall-clock jumps, no cross-clock skew —
# polls every 50ms and triggers at >=2500ms: cut-from-last-heartbeat stays
# under ~2600ms, and since the monitor's loop cycle is bounded well under
# 400ms (50ms sleep + per-job nft reads) even with the full probe matrix
# active, DEATH-TO-VERIFIED-CUT is bounded by 3000ms (the binding's declared
# heartbeatTimeoutMs) for the active-job count actually present in the run.
# Each cut appends the measured timings (incl. per-job verified-cut
# completions) to watchdog-events.jsonl so the bound is PROVEN, not asserted.
set -uo pipefail
RUN=/run/ecf
HB=$RUN/heartbeat
HB_BUDGET_MS=3000     # binding budget (heartbeatTimeoutMs)
STALE_MS=2500         # trigger threshold: 3000 - 400 (max monitor cycle) - 100 (poll+jitter)
POLL_S=0.05
DEL_ATTEMPTS=3
mkdir -p "$RUN"

now_ms() { awk '{printf "%d\n", $1*1000}' /proc/uptime; }
hb_ms() { awk -v h="$1" 'BEGIN{printf "%d\n", h*1000}'; }

# verified kill-switch fallback: head-of-chain drop in BOTH chains, VERIFIED
# live before claiming darkness (idempotent: present rules are not duplicated)
__kill_switch_verified() { # ns -> 0 iff verified block rules are live
  local ns=$1 live
  # nft's non-interactive parser needs the comment as a LITERALLY quoted
  # string token (the shell's own quote removal would strip it -> syntax
  # error), exactly like the enforcer's rule-text installs.
  ip netns exec "$ns" nft insert rule inet ecf_job output counter drop comment '"ecf:deny:kill-switch"' 2>/dev/null || true
  ip netns exec "$ns" nft insert rule inet ecf_job input counter drop comment '"ecf:deny:kill-switch"' 2>/dev/null || true
  live=$(ip netns exec "$ns" nft -j list ruleset 2>/dev/null)
  [ -n "$live" ] || return 1
  echo "$live" | jq -e --arg c "ecf:deny:kill-switch" '
    ([.nftables[]? | select(.rule?) | .rule | select(.comment==$c and .chain=="output")] | length >= 1)
    and ([.nftables[]? | select(.rule?) | .rule | select(.comment==$c and .chain=="input")] | length >= 1)' >/dev/null 2>&1
}

# cut ONE job dark, VERIFIED. Echoes the per-job record (json) with the
# method (deleted|blocked|failed), attempts and the completion uptime-ms.
__cut_job() { # ns vh job start_ms
  local ns=$1 vh=$2 job=$3 start_ms=$4
  local method=failed attempts=0 done_ms
  local a
  for a in $(seq 1 $DEL_ATTEMPTS); do
    attempts=$a
    ip link del "$vh" 2>/dev/null || true
    if ! ip link show "$vh" >/dev/null 2>&1; then method=deleted; break; fi
    sleep 0.05
  done
  if [ "$method" != "deleted" ]; then
    # verified block fallback: darkness by policy when the link refuses to die
    if __kill_switch_verified "$ns"; then method=blocked; fi
  fi
  done_ms=$(now_ms)
  if [ -f "$RUN/bindings/$job.json" ]; then
    jq --arg t "$(date -u +%Y-%m-%dT%H:%M:%SZ)" '.status="failed" | .failClosedAt=$t' \
      "$RUN/bindings/$job.json" > "$RUN/bindings/$job.json.tmp" 2>/dev/null \
      && mv "$RUN/bindings/$job.json.tmp" "$RUN/bindings/$job.json"
  fi
  # a VERIFIED cut leaves the active set (an unverified one stays listed so
  # the next poll retries it — stale metas must never masquerade as live jobs)
  [ "$method" = "failed" ] || rm -f "$RUN/active/$job.meta"
  jq -cn --arg j "$job" --arg v "$vh" --arg m "$method" \
      --argjson attempts "$attempts" --argjson done "$done_ms" --argjson dur $(( done_ms - start_ms )) \
    '{job:$j, veth:$v, method:$m, attempts:$attempts, cutCompleteMs:$done, cutDurationMs:$dur}'
  [ "$method" != "failed" ]
}

while true; do
  hb=$(cat "$HB" 2>/dev/null || true)
  stale=1
  case "$hb" in
    ''|*[!0-9.]*) stale=0 ;;   # missing/garbage heartbeat: FAIL CLOSED
    *)
      age=$(( $(now_ms) - $(hb_ms "$hb") ))
      [ "$age" -ge "$STALE_MS" ] && stale=0
      ;;
  esac
  if [ "$stale" = 0 ]; then
    if [ ! -f "$RUN/failclosed.marker" ]; then
      cut_ms=$(now_ms)
      ts=$(date -u +%Y-%m-%dT%H:%M:%SZ)
      all_dark=1
      records=""
      active_n=0
      for f in "$RUN"/active/*.meta; do
        [ -e "$f" ] || continue
        read -r ns vh job <<< "$(cat "$f")"
        active_n=$((active_n + 1))
        rec=$(__cut_job "$ns" "$vh" "$job" "$cut_ms") || all_dark=0
        records="${records:+$records,}$rec"
      done
      staleness=$(( cut_ms - $(hb_ms "${hb:-0}") ))
      if [ "$all_dark" = "1" ]; then
        : > "$RUN/failclosed.marker"
        printf '{"at":"%s","hbUptimeMs":%s,"cutUptimeMs":%s,"stalenessMs":%s,"triggerMs":%s,"budgetMs":%s,"pollMs":%s,"monitorCycleCapMs":400,"activeJobs":%d,"allDarkVerified":true,"jobs":[%s]}\n' \
          "$ts" "$(hb_ms "${hb:-0}")" "$cut_ms" "$staleness" "$STALE_MS" "$HB_BUDGET_MS" "50" "$active_n" "$records" >> "$RUN/watchdog-events.jsonl"
        echo "$ts watchdog: verified cut of $active_n job(s) (last heartbeat ${staleness}ms ago on the /proc/uptime clock; budget ${HB_BUDGET_MS}ms)" >> "$RUN/watchdog.log"
      else
        # NO marker while any job is unverified: the next poll retries the
        # remaining cuts (idempotent — already-dark jobs verify immediately),
        # and the failure is ledgered explicitly instead of being masked.
        printf '{"at":"%s","hbUptimeMs":%s,"stalenessMs":%s,"triggerMs":%s,"budgetMs":%s,"activeJobs":%d,"allDarkVerified":false,"jobs":[%s]}\n' \
          "$ts" "$(hb_ms "${hb:-0}")" "$staleness" "$STALE_MS" "$HB_BUDGET_MS" "$active_n" "$records" >> "$RUN/watchdog-failures.jsonl"
        echo "$ts watchdog: PARTIAL cut — some job(s) not verifiably dark; retrying next poll" >> "$RUN/watchdog.log"
      fi
    fi
  else
    # enforcer alive again: re-arm so a LATER death is detected and measured
    rm -f "$RUN/failclosed.marker"
  fi
  sleep "$POLL_S"
done
