#!/usr/bin/env bash
# INT001 harness — N8 401-classification repro: does the admin revoke BOTH the
# session and the machine token of one principal after N requests? Prints the
# status sequence. Diagnostic only (no evidence claim).
set -u
cd "$(dirname "$0")/../../.." || exit 1
ROOT="$(pwd -W)"
RR=$(mktemp -d -t int001-auth-XXXX)
RRW=$(cygpath -w "$RR")
INT001_ROOT="$ROOT" INT001_AGENT_SECRET=a-secret-value-123456 INT001_ASSERTION_SECRET=an-assertion-secret-value \
INT001_ADMIN_TOKEN=win-neg-token INT001_CP_PORT=0 \
  node verify/v0.4-int001/harness/lib/win-cp.mjs > "$RR/cp.json" 2> "$RR/cp.err" &
CP_PID=$!
sleep 7
CPURL=$(tail -1 "$RR/cp.json" | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>console.log(JSON.parse(s).url))")
echo "CP=$CPURL"
INT001_ROOT="$ROOT" INT001_CP_URL="$CPURL" INT001_CREDS_DIR="$RRW" INT001_ADMIN_PORT=18095 \
INT001_ADMIN_DB="$RRW\\admin.sqlite" ECF_ADMIN_BOOTSTRAP_PASSWORD=boot-pass-123 \
ECF_APPLICATION_ASSERTION_SECRET=an-assertion-secret-value \
  node verify/v0.4-int001/harness/lib/admin-entry.mjs > "$RR/admin.json" 2> "$RR/admin.err" &
AD_PID=$!
sleep 6
TOKENB=$(cat "$RR/creds/token-b.txt")
SESSB=$(node -e "console.log(JSON.parse(require('fs').readFileSync(process.argv[1],'utf8')).cookie)" "$RRW\\creds\\session-b.json")
for i in $(seq 1 16); do
  S=$(curl -s -o /dev/null -w "%{http_code}" -H "authorization: Bearer $TOKENB" http://127.0.0.1:18095/api/v1/environments)
  T=$(curl -s -o /dev/null -w "%{http_code}" -H "cookie: $SESSB" http://127.0.0.1:18095/api/v1/environments)
  echo "req$i: bearer=$S session=$T"
done
kill "$AD_PID" "$CP_PID" 2>/dev/null
echo repro-done
