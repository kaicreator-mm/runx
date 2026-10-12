#!/usr/bin/env bash
# Q04 Ubuntu/WSL source-package install + runtime smoke against exact candidate f37de9a1. (run 2)
# Runs OUTSIDE the product worktree (~/q04-v051, extracted git archive, no .git).
# node 24.21.0 via ~/.local/opt/node-24.21.0; pnpm 10.15.1 via ~/.local/opt/node/bin/pnpm (packageManager pin).
set -u
export PATH="$HOME/.local/opt/node-24.21.0/bin:$PATH"
PNPM="$HOME/.local/opt/node/bin/pnpm"
SRC=~/q04-v051
LOG=~/q04-wsl-run2.log
: > "$LOG"
log() { echo "[$(date -u +%FT%TZ)] $*" | tee -a "$LOG"; }

log "UNAME: $(uname -a)"
log "NODE: $(node -v)  PNPM: $("$PNPM" -v)"

cd "$SRC" || { log "FATAL no src"; exit 9; }

{ "$PNPM" install --frozen-lockfile; echo "EXIT_INSTALL=$?"; } >> "$LOG" 2>&1

{ node packages/cli/src/main.ts --help; echo "EXIT_HELP=$?"; } >> "$LOG" 2>&1

{ node packages/cli/src/main.ts e2e --json; echo "EXIT_E2E=$?"; } >> "$LOG" 2>&1

# real serve + key-path smoke on isolated ports
export ECF_AGENT_SECRET=q04-wsl-secret ECF_ADMIN_TOKEN=q04-wsl-admin
node packages/cli/src/main.ts serve --dev --port 18787 >> "$LOG" 2>&1 &
SERVE_PID=$!
ready=""
for i in $(seq 1 60); do
  if curl -sf http://127.0.0.1:18787/v1/health >/dev/null 2>&1; then ready=1; break; fi
  sleep 1
done
log "SERVE_READY=$ready"
if [ "$ready" = "1" ]; then
  { curl -s http://127.0.0.1:18787/v1/health; echo; echo "EXIT_HEALTH=$?"; } >> "$LOG" 2>&1
  { node packages/cli/src/main.ts pool register --node-id wsl-q04 --cpu 4 --mem 8 --cp http://127.0.0.1:18787; echo "EXIT_POOL=$?"; } >> "$LOG" 2>&1
  { node packages/cli/src/main.ts submit examples/job.json --cp http://127.0.0.1:18787; echo "EXIT_SUBMIT1=$?"; } >> "$LOG" 2>&1
  { node packages/cli/src/main.ts submit examples/job.json --cp http://127.0.0.1:18787; echo "EXIT_SUBMIT2_REPLAY=$?"; } >> "$LOG" 2>&1
  JOB=$(grep -oE 'job_id:  [A-Za-z0-9_-]+' "$LOG" | tail -1 | sed 's/job_id:  //')
  log "JOB_ID=$JOB"
  if [ -n "$JOB" ]; then
    { node packages/cli/src/main.ts status "$JOB" --cp http://127.0.0.1:18787; echo "EXIT_STATUS=$?"; } >> "$LOG" 2>&1
    { node packages/cli/src/main.ts logs "$JOB" --cp http://127.0.0.1:18787; echo "EXIT_LOGS=$?"; } >> "$LOG" 2>&1
    { node packages/cli/src/main.ts artifacts "$JOB" --cp http://127.0.0.1:18787; echo "EXIT_ARTIFACTS=$?"; } >> "$LOG" 2>&1
    { node packages/cli/src/main.ts evidence "$JOB" --cp http://127.0.0.1:18787; echo "EXIT_EVIDENCE=$?"; } >> "$LOG" 2>&1
  fi
fi

# admin: fail-closed no-bootstrap (expect nonzero exit, no listener), then real boot against live CP
rm -rf "$SRC/.ecf-admin-q04"; mkdir -p "$SRC/.ecf-admin-q04"
{ ECF_ADMIN_DB=$SRC/.ecf-admin-q04/admin.sqlite node packages/admin/src/main.ts --port 18788; echo "EXIT_ADMIN_NOBOOTSTRAP=$?"; } >> "$LOG" 2>&1
curl -s -o /dev/null -w "admin_nobootstrap_probe_http=%{http_code}\n" --max-time 2 http://127.0.0.1:18788/ >> "$LOG" 2>&1
ECF_ADMIN_BOOTSTRAP_PASSWORD=q04-admin-pw ECF_ADMIN_DB=$SRC/.ecf-admin-q04/admin.sqlite ECF_CP_URL=http://127.0.0.1:18787 node packages/admin/src/main.ts --port 18788 >> "$LOG" 2>&1 &
ADMIN_PID=$!
aready=""
for i in $(seq 1 30); do curl -sf -o /dev/null http://127.0.0.1:18788/ && { aready=1; break; }; sleep 1; done
log "ADMIN_READY=$aready"
if [ "$aready" = "1" ]; then
  curl -s -o /dev/null -w "admin_root_http=%{http_code}\n" http://127.0.0.1:18788/ >> "$LOG" 2>&1
  curl -s -o /dev/null -w "admin_login_page_http=%{http_code}\n" http://127.0.0.1:18788/login >> "$LOG" 2>&1
  curl -s -o /dev/null -w "admin_badlogin_http=%{http_code}\n" -X POST -d "username=admin&password=wrong" http://127.0.0.1:18788/login >> "$LOG" 2>&1
fi
kill $ADMIN_PID 2>/dev/null; wait $ADMIN_PID 2>/dev/null
log "ADMIN_STOPPED"

kill $SERVE_PID 2>/dev/null; wait $SERVE_PID 2>/dev/null
log "SERVE_STOPPED"
log "WSL_RUN2_COMPLETE"
