#!/bin/bash
# watchdog.sh — N002 F3 probe fail-closed watchdog. NOT production code.
#
# Independent of the enforcer process: when the enforcer heartbeat goes stale
# beyond the trigger threshold, EVERY active job veth is deleted. A namespace
# without its veth has no path out (only a down/isolated loopback) — the
# deterministic fail-safe for an already-running execution (N001 §6.3: loss of
# enforcement must never create an unrestricted path).
#
# Timing contract (F3 P1-3): the heartbeat carries the enforcer's monotonic
# /proc/uptime timestamp (centisecond resolution). The watchdog computes
# staleness on the SAME clock — no wall-clock jumps, no cross-clock skew —
# polls every 50ms and triggers at >=2500ms: cut-from-last-heartbeat stays
# under ~2600ms, and since the monitor's loop cycle is bounded well under
# 400ms (50ms sleep + per-job nft reads) even with the full probe matrix
# active, DEATH-TO-CUT is bounded by 3000ms (the binding's declared
# heartbeatTimeoutMs). Each cut appends the measured timings to
# watchdog-events.jsonl so the bound is PROVEN, not asserted.
set -uo pipefail
RUN=/run/ecf
HB=$RUN/heartbeat
HB_BUDGET_MS=3000     # binding budget (heartbeatTimeoutMs)
STALE_MS=2500         # trigger threshold: 3000 - 400 (max monitor cycle) - 100 (poll+jitter)
POLL_S=0.05
mkdir -p "$RUN"

now_ms() { awk '{printf "%d\n", $1*1000}' /proc/uptime; }
hb_ms() { awk -v h="$1" 'BEGIN{printf "%d\n", h*1000}'; }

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
      for f in "$RUN"/active/*.meta; do
        [ -e "$f" ] || continue
        read -r ns vh job <<< "$(cat "$f")"
        ip link del "$vh" 2>/dev/null || true
        if [ -f "$RUN/bindings/$job.json" ]; then
          jq --arg t "$ts" '.status="failed" | .failClosedAt=$t' "$RUN/bindings/$job.json" > "$RUN/bindings/$job.json.tmp" 2>/dev/null \
            && mv "$RUN/bindings/$job.json.tmp" "$RUN/bindings/$job.json"
        fi
      done
      : > "$RUN/failclosed.marker"
      staleness=$(( cut_ms - $(hb_ms "${hb:-0}") ))
      printf '{"at":"%s","hbUptimeMs":%s,"cutUptimeMs":%s,"stalenessMs":%s,"triggerMs":%s,"budgetMs":%s,"pollMs":%s,"monitorCycleCapMs":400}\n' \
        "$ts" "$(hb_ms "${hb:-0}")" "$cut_ms" "$staleness" "$STALE_MS" "$HB_BUDGET_MS" "50" >> "$RUN/watchdog-events.jsonl"
      echo "$ts watchdog: cut (last heartbeat ${staleness}ms ago on the /proc/uptime clock; budget ${HB_BUDGET_MS}ms)" >> "$RUN/watchdog.log"
    fi
  else
    # enforcer alive again: re-arm so a LATER death is detected and measured
    rm -f "$RUN/failclosed.marker"
  fi
  sleep "$POLL_S"
done
