#!/usr/bin/env bash
# INT001 harness — Windows loopback family runner (N3/N4/N5/N6/N7/N8/N9/N10
# admission+auth/UI-truth legs; API002-P4 two-process topology: REAL CP
# (buildSystem) + REAL admin on 127.0.0.1). Run from Git Bash in the worktree.
# Usage: run-win-negatives.sh <evidenceRunDir>
set -u
ROOT="$(cd "$(dirname "$0")/../../.." && pwd)"   # the repo worktree root
HARNESS="$(cd "$(dirname "$0")" && pwd)"
EV="${1:?evidence run dir required}"
mkdir -p "$EV"
RUNROOT="$(cygpath -w "$(mktemp -d -t int001-win-XXXX)")"
MODE="win"
AGENT_SECRET="int001-agent-secret-$MODE"
ASSERTION_SECRET="int001-assertion-secret-value-$MODE"
ADMIN_TOKEN="int001-admin-token-$MODE"
ADMIN_PORT=18090

cleanup() {
  [ -f "$RUNROOT/cp.pid" ] && kill "$(cat "$RUNROOT/cp.pid")" 2>/dev/null
  [ -f "$RUNROOT/admin.pid" ] && kill "$(cat "$RUNROOT/admin.pid")" 2>/dev/null
}
trap cleanup EXIT

echo "== Windows loopback stack up =="
INT001_ROOT="$(cygpath -w "$ROOT")" INT001_AGENT_SECRET="$AGENT_SECRET" INT001_ASSERTION_SECRET="$ASSERTION_SECRET" \
INT001_ADMIN_TOKEN="$ADMIN_TOKEN" INT001_CP_PORT=0 \
  node "$HARNESS/lib/win-cp.mjs" > "$RUNROOT/cp.json" 2> "$RUNROOT/cp.err" &
echo "$!" > "$RUNROOT/cp.pid"
for i in $(seq 1 60); do [ -s "$RUNROOT/cp.json" ] && break; sleep 0.5; done
[ -s "$RUNROOT/cp.json" ] || { cat "$RUNROOT/cp.err"; exit 8; }
CPURL=$(tail -1 "$RUNROOT/cp.json" | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>console.log(JSON.parse(s).url))")
echo "CP=$CPURL"

INT001_ROOT="$(cygpath -w "$ROOT")" INT001_CP_URL="$CPURL" INT001_CREDS_DIR="$RUNROOT/creds" \
INT001_ADMIN_PORT="$ADMIN_PORT" INT001_ADMIN_DB="$RUNROOT/admin.sqlite" \
ECF_ADMIN_BOOTSTRAP_PASSWORD="int001-bootstrap-$MODE-$(tr -dc a-z0-9 </dev/urandom | head -c 8)" \
ECF_APPLICATION_ASSERTION_SECRET="$ASSERTION_SECRET" \
  node "$HARNESS/lib/admin-entry.mjs" > "$RUNROOT/admin.json" 2> "$RUNROOT/admin.err" &
echo "$!" > "$RUNROOT/admin.pid"
for i in $(seq 1 60); do [ -s "$RUNROOT/admin.json" ] && break; sleep 0.5; done
[ -s "$RUNROOT/admin.json" ] || { cat "$RUNROOT/admin.err"; exit 9; }
ADMINURL=$(tail -1 "$RUNROOT/admin.json" | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>console.log(JSON.parse(s).url))")
echo "ADMIN=$ADMINURL"

RUNROOT_W="$RUNROOT" CPURL="$CPURL" ADMINURL="$ADMINURL" ADMIN_TOKEN="$ADMIN_TOKEN" node -e "
  const fs = require('fs');
  const root = process.env.RUNROOT_W;
  const last = (p) => { const l = fs.readFileSync(p, 'utf8').trim().split('\n').filter(Boolean); for (let i = l.length - 1; i >= 0; i--) { try { const j = JSON.parse(l[i]); if (j.role) return j; } catch {} } throw new Error('no identity line in ' + p); };
  const cp = last(root + '/cp.json');
  const stack = {
    mode: 'win', startedAt: new Date().toISOString(),
    cp: { url: process.env.CPURL, adminToken: process.env.ADMIN_TOKEN, revision: cp.revision, dbPath: cp.dbPath },
    admin: { url: process.env.ADMINURL },
  };
  fs.writeFileSync(root + '/stack.json', JSON.stringify(stack, null, 2));
  console.log('stack.json written');
"

echo "== negatives driver (API legs) =="
INT001_ROOT="$(cygpath -w "$ROOT")" INT001_STACK="$RUNROOT/stack.json" INT001_RUN="$EV" INT001_CREDS="$RUNROOT/creds" \
INT001_AGENT_SECRET="$AGENT_SECRET" \
  node "$HARNESS/drivers/neg-win-drive.mjs" | tee "$EV/11-neg-win-drive.txt"
DRIVE_RC=${PIPESTATUS[0]}

NEGENV=$(node -e "try{const j=JSON.parse(require('fs').readFileSync(process.argv[1],'utf8'));console.log(j.body?.operation?.env_id ?? '')}catch{console.log('')}" "$(cygpath -m "$EV/raw/neg-setup-create.json")")
echo "neg env id: $NEGENV"

echo "== negatives browser legs =="
INT001_ROOT="$(cygpath -w "$ROOT")" INT001_BASE_URL="$ADMINURL" INT001_CREDS="$RUNROOT/creds" INT001_RUN="$EV" \
INT001_NEG_ENV_ID="$NEGENV" \
  node "$HARNESS/ui/negatives.spec.mjs" | tee "$EV/12-neg-win-ui.txt"
UI_RC=${PIPESTATUS[0]}

# topology identity for the evidence bundle (no secrets)
cp "$RUNROOT/cp.json" "$EV/raw/13-win-cp-identity.json"
cp "$RUNROOT/admin.json" "$EV/raw/13-win-admin-identity.json"
echo "drive rc=$DRIVE_RC ui rc=$UI_RC"
[ "$DRIVE_RC" = 0 ] && [ "$UI_RC" = 0 ]
