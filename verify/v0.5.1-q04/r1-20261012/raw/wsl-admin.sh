#!/usr/bin/env bash
set -u
export PATH="$HOME/.local/opt/node-24.21.0/bin:$PATH"
cd ~/q04-v051
LOG=~/q04-wsl-admin2.log
: > "$LOG"
ECF_ADMIN_BOOTSTRAP_PASSWORD=q04-admin-pw ECF_ADMIN_DB="$HOME/q04-v051/.ecf-admin-q04/admin.sqlite" ECF_CP_URL=http://127.0.0.1:9999 ECF_ADMIN_PORT=18788 node packages/admin/src/main.ts >> "$LOG" 2>&1 &
AP=$!
aready=""
for i in $(seq 1 20); do curl -sf -o /dev/null http://127.0.0.1:18788/ && { aready=1; break; }; sleep 1; done
echo "ADMIN_READY=$aready" | tee -a "$LOG"
if [ "$aready" = "1" ]; then
  curl -s -o /dev/null -w "admin_root_http=%{http_code}\n" http://127.0.0.1:18788/ | tee -a "$LOG"
  curl -s -o /dev/null -w "admin_login_page_http=%{http_code}\n" http://127.0.0.1:18788/login | tee -a "$LOG"
  curl -s -o /dev/null -w "admin_badlogin_http=%{http_code}\n" -X POST -d "username=admin&password=wrong" http://127.0.0.1:18788/login | tee -a "$LOG"
fi
kill $AP 2>/dev/null; wait $AP 2>/dev/null
echo "ADMIN_STOPPED" | tee -a "$LOG"
