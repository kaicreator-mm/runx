#!/bin/bash
# watchdog.sh — N002 F3 probe fail-closed watchdog. NOT production code.
#
# Independent of the enforcer process: when the enforcer heartbeat goes stale
# beyond the binding's budget, EVERY active job veth is deleted. A namespace
# without its veth has no path out (only a down/isolated loopback) — the
# deterministic fail-safe for an already-running execution (N001 §6.3: loss of
# enforcement must never create an unrestricted path).
set -uo pipefail
RUN=/run/ecf
HB=$RUN/heartbeat
mkdir -p "$RUN"
while true; do
  if [ -f "$HB" ]; then
    age=$(( $(date +%s) - $(stat -c %Y "$HB") ))
    if [ "$age" -gt 3 ]; then
      ts=$(date -u +%Y-%m-%dT%H:%M:%SZ)
      for f in "$RUN"/active/*.meta; do
        [ -e "$f" ] || continue
        read -r ns vh job <<< "$(cat "$f")"
        ip link del "$vh" 2>/dev/null || true
        jq --arg t "$ts" '.status="failed" | .failClosedAt=$t' "$RUN/bindings/$job.json" > "$RUN/bindings/$job.json.tmp" 2>/dev/null \
          && mv "$RUN/bindings/$job.json.tmp" "$RUN/bindings/$job.json"
        echo "$ts watchdog: cut $vh ($ns, $job) — enforcer stale ${age}ms" >> "$RUN/watchdog.log"
      done
      : > "$RUN/failclosed.marker"
    fi
  fi
  sleep 1
done
