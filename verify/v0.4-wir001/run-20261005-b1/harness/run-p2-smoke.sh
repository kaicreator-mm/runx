#!/usr/bin/env bash
# WIR001-P2 assembled multi-process smoke launcher (Windows Git Bash host).
# Starts CP + legacy agent + admin as REAL processes, runs the driver,
# records topology (pids/ports) and tears everything down.
set -u
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../../.." && pwd)"
OUT="$1"
SECRET="wir001-p2-shared-assertion-secret"
AGENT_SECRET="wir001-p2-agent-secret"
ADMIN_TOKEN="wir001-p2-admin-token"
BOOTSTRAP="wir001-p2-bootstrap-password"
ADMIN_PORT="${WIR001_ADMIN_PORT:-$((20000 + RANDOM % 20000))}"
# preflight: refuse to start on an occupied port (a stale process would poison the smoke)
if netstat -ano | grep -q ":$ADMIN_PORT .*LISTENING"; then echo "FATAL: port $ADMIN_PORT already listening (stale process?)"; exit 3; fi
TMPROOT="$(mktemp -d)"

cleanup() {
  for pid in "${CP_PID:-}" "${AGENT_PID:-}" "${ADMIN_PID:-}"; do
    [ -n "$pid" ] && taskkill //F //PID "$pid" >/dev/null 2>&1
  done
  sleep 1
}
trap cleanup EXIT

{
  echo "== WIR001-P2 assembled multi-process smoke =="
  echo "date: $(date -u +%Y-%m-%dT%H:%M:%SZ)"
  echo "root: $ROOT"
  echo "node: $(node --version)"
  echo

  echo "== starting control plane (S5 buildSystem path) =="
  WIR001_ROOT="$ROOT" WIR001_CP_PORT=0 WIR001_ASSERTION_SECRET="$SECRET" WIR001_AGENT_SECRET="$AGENT_SECRET" \
    node --experimental-strip-types "$ROOT/verify/v0.4-wir001/run-20261005-b1/harness/p2-cp-entry.mts" > "$TMPROOT/cp.json" 2> "$TMPROOT/cp.err" &
  CP_PID=$!
  for i in $(seq 1 60); do [ -s "$TMPROOT/cp.json" ] && break; sleep 0.5; done
  cat "$TMPROOT/cp.err" >&2; tail -n +2 "$TMPROOT/cp.json" >&2 2>/dev/null | true
  CP_JSON="$(cat "$TMPROOT/cp.json" | tail -1)"
  echo "cp: $CP_JSON"
  CP_URL="$(echo "$CP_JSON" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).url))')"
  echo "cp url: $CP_URL"

  echo "== starting legacy fixed-pool agent (revisionLane wired, no environment runner) =="
  WIR001_ROOT="$ROOT" WIR001_CP_URL="$CP_URL" WIR001_AGENT_SECRET="$AGENT_SECRET" WIR001_ADMIN_TOKEN="$ADMIN_TOKEN" WIR001_NODE_ID="wir001-p2-node" \
    node --experimental-strip-types "$ROOT/verify/v0.4-wir001/run-20261005-b1/harness/p2-agent-entry.mts" > "$TMPROOT/agent.json" 2> "$TMPROOT/agent.err" &
  AGENT_PID=$!
  for i in $(seq 1 40); do [ -s "$TMPROOT/agent.json" ] && break; sleep 0.5; done
  cat "$TMPROOT/agent.err" >&2
  echo "agent: $(tail -1 "$TMPROOT/agent.json")"

  echo "== starting admin (API002 S4 routes + assertion channel) =="
  ECF_ADMIN_HOST=127.0.0.1 ECF_ADMIN_PORT=$ADMIN_PORT ECF_ADMIN_DB="$TMPROOT/admin.sqlite" \
    ECF_CP_URL="$CP_URL" ECF_ADMIN_TOKEN="$ADMIN_TOKEN" ECF_ADMIN_BOOTSTRAP_PASSWORD="$BOOTSTRAP" \
    ECF_APPLICATION_ASSERTION_SECRET="$SECRET" \
    node "$ROOT/packages/admin/src/main.ts" > "$TMPROOT/admin.log" 2>&1 &
  ADMIN_PID=$!
  for i in $(seq 1 60); do curl -s -o /dev/null "http://127.0.0.1:$ADMIN_PORT/login" && break; sleep 0.5; done
  echo "admin: pid=$ADMIN_PID url=http://127.0.0.1:$ADMIN_PORT"

  echo
  echo "== driver =="
  WIR001_CP_URL="$CP_URL" WIR001_ADMIN_URL="http://127.0.0.1:$ADMIN_PORT" WIR001_ASSERTION_SECRET="$SECRET" \
    WIR001_ADMIN_TOKEN="$ADMIN_TOKEN" WIR001_ADMIN_BOOTSTRAP="$BOOTSTRAP" WIR001_ROOT="$ROOT" \
    WIR001_REVISION_ID="runtime-wir001-p2" WIR001_NODE_ID="wir001-p2-node" \
    node "$ROOT/verify/v0.4-wir001/run-20261005-b1/harness/p2-drive.mjs" 2>&1
  DRIVE_EXIT=$?
  echo "driver exit: $DRIVE_EXIT"
  echo "== cp stderr (full) =="
  cat "$TMPROOT/cp.err" >&2
  echo "== agent stderr (full) =="
  cat "$TMPROOT/agent.err" >&2
} | tee "$OUT"
exit "${PIPESTATUS[0]}"
