#!/usr/bin/env bash
# INT001 harness — Windows-side browser-leg orchestrator for the CJ journey.
# Waits for the WSL journey's stack-ready.json marker, copies the run's creds
# to the workspace _tmp (never committed), runs ui/cj.spec.mjs against the
# WSL admin via DIRECT mirrored-loopback forwarding (proven working on this
# host; the relay stays as fallback machinery), then writes ui-done.marker so
# the WSL journey proceeds to postmortem+teardown. Usage:
#   run-cj-browser.sh <worktreeRoot> <evidenceRunDir> [adminPort]
set -u
ROOT="$(cd "$1" && pwd)"
EV="$2"
PORT="${3:-48080}"
CREDS=/c/xDev/kAiCreator/runx/_tmp/int001-cj-creds
rm -f "$EV/ui-done.marker" "$EV/ui-failed.marker"
for i in $(seq 1 45); do
  [ -f "$EV/stack-ready.json" ] && break
  sleep 4
done
[ -f "$EV/stack-ready.json" ] || { echo "stack-ready.json never appeared"; exit 1; }
# R3: wait for the API drivers to finish first (serialized journeys — see the
# api-drivers-done.marker note in run-wsl.sh; the runner-wide busy collision
# of routed defect #5 otherwise refuses the negatives' captures).
# R4: the wait is env-parameterized (INT001_API_WAIT_ITER, default 240 = 20
# min) — at the #231 head every lifecycle op completes for real, so the API
# drivers legitimately run longer than the old stranded-in-120s shape.
API_WAIT="${INT001_API_WAIT_ITER:-240}"
for i in $(seq 1 "$API_WAIT"); do
  [ -f "$EV/api-drivers-done.marker" ] && break
  sleep 5
done
[ -f "$EV/api-drivers-done.marker" ] || { echo "api-drivers-done.marker never appeared"; exit 1; }
sleep 3
wsl -u root -- bash -c 'rm -rf /mnt/c/xDev/kAiCreator/runx/_tmp/int001-cj-creds; cp -r /root/int001-run/cj/creds /mnt/c/xDev/kAiCreator/runx/_tmp/int001-cj-creds && chmod -R 755 /mnt/c/xDev/kAiCreator/runx/_tmp/int001-cj-creds' || { echo "creds copy failed"; exit 1; }
for i in $(seq 1 20); do
  curl -s -m 4 "http://127.0.0.1:$PORT/login" | grep -q "ECF" && break
  sleep 3
done
BASEIMG=$(node -e "const fs=require('fs');console.log(JSON.parse(fs.readFileSync(process.argv[1],'utf8')).baseImage)" "$(cygpath -w "$EV/stack-ready.json")")
B64=$(node -e "const fs=require('fs');const p=process.argv[1];console.log(JSON.parse(fs.readFileSync(p,'utf8')).uiContextB64)" "$(cygpath -w "$EV/stack-ready.json")")
EVW="$(cygpath -w "$EV")"
ROOTW="$(cygpath -w "$ROOT")"
CREDSW="$(cygpath -w "$CREDS")"
INT001_ROOT="$ROOTW" INT001_BASE_URL="http://127.0.0.1:$PORT" INT001_CREDS="$CREDSW" INT001_RUN="$EVW" \
INT001_BASE_IMAGE="$BASEIMG" INT001_UI_CONTEXT_B64="$B64" \
  node "$ROOT/verify/v0.4-int001/harness/ui/cj.spec.mjs"
RC=$?
if [ "$RC" = 0 ]; then date -u +%Y-%m-%dT%H:%M:%SZ > "$EV/ui-done.marker"; else date -u +%Y-%m-%dT%H:%M:%SZ > "$EV/ui-failed.marker"; fi
exit $RC
