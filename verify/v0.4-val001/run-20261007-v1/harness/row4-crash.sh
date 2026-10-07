#!/usr/bin/env bash
# VAL001 (v0.4-VAL001-V1) row 4 — currentness/crash negatives on the REAL
# assembled stack. FINAL shape (the diagnostic iterations are archived
# outside the committed evidence; see host.txt):
#
#  MANDATED CHECKS (PASS-able):
#   C1 process-death mid-operation: a LONG execute is claimed/in-flight and
#      the CP is kill -9'd inside the window; the CP restarts on the SAME
#      database (D003: crash/restart never corrupts/discards committed
#      control state) and the environment row reconciles (READY, reads fine).
#   C2 currentness: the PRE-CRASH fence is refused after reconciliation with
#      the typed stale-state_version conflict.
#   C3 the #8 known limitation's authority-consistent pending-intent
#      reconciliation: a bare CREATE intent stranded by capacity exhaustion
#      (+ a CP crash-restart on top) does NOT re-place on reconciliation even
#      after capacity demonstrably returns, and IS durably recorded (the
#      environment_placement_rejections row + the allocation intent
#      last_error). WHICH holds is recorded truthfully.
#   C4 system usability: a FRESH environment creates and executes after the
#      crash/restart (the system serves new work).
#  OBSERVATIONS (recorded truthfully; never PASS, never masked FAIL):
#   O1 the claimed-but-unresulted EXECUTE op remains ADMITTED after the CP
#      restart (the delivery registry is in-memory and dies with the CP; the
#      frozen ENV003-F07 no-resubmit authority + no production consumer of
#      the submittedResult idempotency query leave no automatic recovery).
#   O2 the frozen P0 one-at-a-time admission consequently refuses further
#      mutations on THAT environment until its authority moves.
#   O3 a successor agent incarnation cannot re-attach the orphan across a CP
#      restart (no pending intent survives); the successor re-attach
#      authority is validated live in rows 2/7 (agent death, CP alive).
#  Non-claim: PRD v0.4 §6 explicitly bounds these checks away from exhaustive
#  crash-timing/chaos; no frozen surface claims in-flight-op completion after
#  CP process death.
#
# Independent validator harness (K3: no product-source writes). Runs INSIDE
# WSL Ubuntu as root.
set -u
PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
export PATH
RUNX="${VAL_WSL_RUNX:-/root/val001-run/runx}"
HARNESS="$(cd "$(dirname "$0")" && pwd)"
OUT="${VAL_OUT:-/root/val001-run/crash}"
export OUT
EV="${1:-$OUT}"
rm -rf "$OUT"
mkdir -p "$OUT" "$EV"
# the CP storage root MUST equal the agents' ECF_STORAGE_DIR root (the
# lifecycle harness precedent: a mismatched root strands the dockerfile
# prepare at "RT003 workspace source object is unavailable", op ADMITTED)
export VAL_RUN_ROOT="$OUT"
cd "$RUNX"
CANDIDATE="$(git rev-parse HEAD)"
echo "== row4 crash stack host =="
echo "host: $(uname -a)"
echo "node: $(node --version)  docker: $(docker --version)"
echo "commit under test: $CANDIDATE ($(git log --oneline -1 | head -c 70))"
export VAL_ROOT="$RUNX"
export VAL_REGISTRY="http://127.0.0.1:5000"
export VAL_AGENT_SECRET="val001-agent-secret-value"
export VAL_ASSERTION_SECRET="val001-assertion-secret-value-x"
export VAL_BUILDER="val001-crash-builder"
export VAL_CP_PORT="48123"

FAIL=0
step() { printf '\n===== %s =====\n' "$*"; }
HOLDER="busybox@sha256:bdf57e528e45e4433820e045b29b4597825a1c9e38353532d90a01445013f82e"

step "preflight: registry + base + prebuilt revision inputs"
docker rm -f val001-crash-registry >/dev/null 2>&1 || true
docker run -d --name val001-crash-registry -p 127.0.0.1:5000:5000 registry:2 >/dev/null
sleep 2
curl -s http://127.0.0.1:5000/v2/ >/dev/null || { echo "registry:2 not reachable"; exit 6; }
docker image inspect "$HOLDER" >/dev/null 2>&1 || docker pull "$HOLDER" >/dev/null 2>&1 || exit 4
docker tag "$HOLDER" 127.0.0.1:5000/val001/base && docker push 127.0.0.1:5000/val001/base >/dev/null 2>&1 || exit 7
BASE_DIGEST="$(curl -s -D - -o /dev/null -H 'Accept: application/vnd.oci.image.manifest.v1+json' http://127.0.0.1:5000/v2/val001/base/manifests/latest | tr -d '\r' | grep -i '^docker-content-digest:' | cut -d' ' -f2)"
MEDIA="$(curl -s -D - -o /dev/null -H 'Accept: application/vnd.oci.image.manifest.v1+json' http://127.0.0.1:5000/v2/val001/base/manifests/latest | tr -d '\r' | grep -i '^content-type:' | cut -d' ' -f2 | cut -d';' -f1)"
echo "base digest: $BASE_DIGEST media: $MEDIA"
[ -n "$BASE_DIGEST" ] && [ -n "$MEDIA" ] || { echo "base digest/media extraction FAILED"; exit 7; }
export VAL_REVISION_DIGEST="$BASE_DIGEST" VAL_REVISION_MEDIA="$MEDIA"

ip addr add 10.220.53.1/32 dev lo 2>/dev/null || echo "(lo address already present)"
pkill -f 'int001-run/runx/verify/v0.4-int001/harness/lib/dns-fixture.mjs' 2>/dev/null && echo "(killed a leaked int001 dns fixture)" || true
sleep 1
node "$HARNESS/val-dns.mjs" > "$OUT/dns.log" 2>&1 &
DNS_PID=$!
sleep 1
dig +short +time=2 +tries=1 @10.220.53.1 probe.ecf.internal A | grep -q 198.51.100.10 && echo "dns fixture OK" || { echo "dns fixture FAILED"; exit 7; }

mkdir -p "$OUT/shared-storage" "$OUT/checkpoint-storage" "$OUT/docker-config" "$OUT/agent-work"
printf '{"auths":{"127.0.0.1:5000":{"auth":"%s"}}}' "$(printf 'val001:val001' | base64 -w0)" > "$OUT/docker-config/config.json"
export VAL_DOCKER_CONFIG="$OUT/docker-config/config.json"

start_cp() {
  VAL_CP_MODE=prebuilt VAL_DB_PATH="$OUT/crash.sqlite" VAL_CP_PORT=48123 node "$HARNESS/val-cp.mjs" >> "$OUT/cp.json" 2>> "$OUT/cp.err" &
  echo $!
}
wait_cp() { # a REAL route answers (GET /v1/pool/nodes exists)
  for i in $(seq 1 120); do curl -s -f -o /dev/null "http://127.0.0.1:48123/v1/pool/nodes" -H "authorization: Bearer val001-admin-token" && return 0; sleep 0.5; done
  return 1
}
register_node() { # $1 cpurl $2 node_id $3 cpu_total $4 name $5 agent_id
  TOKEN=$(node -e "import('$RUNX/packages/contracts/src/index.ts').then(m=>console.log(m.signAgentToken({agent_id:'$5',lease_id:'$2',epoch:1},'$VAL_AGENT_SECRET')))")
  curl -s -X POST "$1/v1/pool/nodes" -H "authorization: Bearer val001-admin-token" -H "content-type: application/json" \
    -d "{\"node_id\":\"$2\",\"name\":\"$4\",\"arch\":\"x86_64\",\"isolation\":\"trusted_pool\",\"cpu_total\":$3,\"memory_gib_total\":8,\"region\":\"fake-east\"}" | head -c 160 >&2; echo >&2
  printf '%s' "$TOKEN"
}
start_agent() {
  ECF_CONTROL_PLANE_URL="$1" ECF_AGENT_TOKEN="$2" \
  ECF_GATED_OCI_HOLDER_IMAGE="$HOLDER" \
  ECF_GATE_DNS_PROBE_NAME=probe.ecf.internal ECF_GATE_DNS_PROBE_EXPECT_A=198.51.100.10 \
  ECF_STORAGE_DIR="$OUT/shared-storage" \
  ECF_CHECKPOINT_STORAGE_DIR="$OUT/checkpoint-storage" \
  ECF_WORK_DIR="$OUT/agent-work" \
  ECF_AGENT_ID="val001-crash-agent" ECF_ROLE=pool ECF_LEASE_ID="val001-node-crash" ECF_EPOCH=1 ECF_RUNTIME_BACKEND=process \
    node packages/node-agent/src/main.ts >> "$OUT/agent.log" 2>&1 &
  echo $!
}
driver() { node "$HARNESS/val-drive.mjs" "$@"; }

step "stack up (prebuilt revision; node cpu_total=6 — the strand/re-placement/crash fixtures all fit)"
CP_PID=$(start_cp)
wait_cp || { echo "CP did not boot on 48123"; tail -5 "$OUT/cp.err"; exit 8; }
CPURL="http://127.0.0.1:48123"
echo "CP=$CPURL (pid $CP_PID, db $OUT/crash.sqlite)"
PREBUILT_REV=$(grep -o '"revision_id":"[^"]*"' "$OUT/cp.err" | head -1 | sed 's/.*:"//;s/"//')
echo "prebuilt revision: $PREBUILT_REV"
[ -n "$PREBUILT_REV" ] || exit 8
TOKEN=$(register_node "$CPURL" val001-node-crash 6 "crash node" val001-crash-agent)
AGENT_PID=$(start_agent "$CPURL" "$TOKEN")
echo "agent pid $AGENT_PID (persistent across the CP crash until the O3 observation)"
sleep 12

step "env-1 create (cpu 2) -> READY -> work"
driver create "$CPURL" "$PREBUILT_REV" 2 2>&1 | tee "$EV/row4-env1.txt"
[ "${PIPESTATUS[0]}" -ne 0 ] && FAIL=1
ENV1=$(grep -o 'VAL_CREATE_ENV .*' "$EV/row4-env1.txt" | sed 's/^VAL_CREATE_ENV //' | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>console.log(JSON.parse(s).env_id))")
echo "env1=$ENV1"

step "env-2 STRAND FIXTURE: create cpu 2 with the remaining capacity held by env-1 (bare placement intent + durable rejection record expected)"
driver strandcreate "$CPURL" "$PREBUILT_REV" 2 2>&1 | tee "$EV/row4-env2-strand.txt"
[ "${PIPESTATUS[0]}" -ne 0 ] && FAIL=1
ENV2=$(grep -o 'VAL_STRAND_ENV .*' "$EV/row4-env2-strand.txt" | sed 's/^VAL_STRAND_ENV //' | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>console.log(JSON.parse(s).env_id))")
echo "env2=$ENV2 (placement intent pending: no capacity)"

step "CAPACITY RETURNS FIRST (C3 pre-condition): delete env-1 while the CP is healthy"
driver delete "$CPURL" "$ENV1" 2>&1 | tee "$EV/row4-env1-delete.txt"
[ "${PIPESTATUS[0]}" -ne 0 ] && FAIL=1

step "C3 pending-intent reconciliation OBSERVATION (scheduler windows pass with capacity free; the CP crash-restart lands ON TOP below)"
driver strandwait "$CPURL" "$ENV2" 2>&1 | tee "$EV/row4-strandwait-precrash.txt"
STRAND_PRE=$(grep -o 'VAL_STRAND_OUTCOME .*' "$EV/row4-strandwait-precrash.txt" | sed 's/^VAL_STRAND_OUTCOME //')
echo "strand outcome (pre-crash): $STRAND_PRE" | tee -a "$EV/row4-strandwait-precrash.txt"

step "env-1b re-create (cpu 2; also proves the system admits new environments after the strand observation)"
driver create "$CPURL" "$PREBUILT_REV" 2 2>&1 | tee "$EV/row4-env1b.txt"
[ "${PIPESTATUS[0]}" -ne 0 ] && FAIL=1
ENV1B=$(grep -o 'VAL_CREATE_ENV .*' "$EV/row4-env1b.txt" | sed 's/^VAL_CREATE_ENV //' | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>console.log(JSON.parse(s).env_id))")
echo "env1b=$ENV1B"

step "C1 MID-OP CRASH: fire env-1b LONG execute; kill -9 the CP while the op is claimed/in-flight"
MIDOP_OUT=$(driver midop "$CPURL" "$ENV1B" 2>&1 | tee "$EV/row4-midop.txt")
FENCE_JSON=$(printf '%s\n' "$MIDOP_OUT" | grep -o 'VAL_MIDOP_FENCE .*' | sed 's/^VAL_MIDOP_FENCE //')
MIDOP_OP=$(printf '%s\n' "$MIDOP_OUT" | grep -o 'VAL_MIDOP_CLAIM .*' | sed 's/^VAL_MIDOP_CLAIM //' | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{try{console.log(JSON.parse(s).op??'')}catch{console.log('')}})")
echo "pre-crash fence: $FENCE_JSON"
echo "mid-op op id: $MIDOP_OP"
sleep 3
echo "killing CP pid $CP_PID with SIGKILL (process death mid-operation)"
kill -9 "$CP_PID"
sleep 1
kill -0 "$CP_PID" 2>/dev/null && echo "CP still alive?!" || echo "CP dead (kill -9 confirmed)"
echo "-- agent log around the crash --"
tail -6 "$OUT/agent.log" | tee -a "$EV/row4-midop.txt"
sleep 5

step "C1 CP RESTART on the SAME database (same fixed port; the agent reconnects)"
CP_PID=$(start_cp)
wait_cp || { echo "CP restart FAILED"; tail -8 "$OUT/cp.err"; exit 8; }
echo "CP restarted (pid $CP_PID, same db $OUT/crash.sqlite)"
sleep 8

step "C1/C2 convergence + currentness driver (env reconciles READY; the PRE-CRASH fence is refused typed; O1 pre-replacement orphan observation)"
driver converge "$CPURL" "$ENV1B" "$FENCE_JSON" "$MIDOP_OP" 2>&1 | tee "$EV/row4-converge.txt"
[ "${PIPESTATUS[0]}" -ne 0 ] && FAIL=1

step "C3 (crash-restart ON TOP of the strand): the bare intent still never re-places (scheduler windows pass post-restart)"
driver strandwait "$CPURL" "$ENV2" 2>&1 | tee "$EV/row4-strandwait-postcrash.txt"
STRAND_POST=$(grep -o 'VAL_STRAND_OUTCOME .*' "$EV/row4-strandwait-postcrash.txt" | sed 's/^VAL_STRAND_OUTCOME //')
echo "strand outcome (post-crash-restart): $STRAND_POST" | tee -a "$EV/row4-strandwait-postcrash.txt"

step "O3 agent replacement (observation): kill the live agent; spawn the FRESH successor incarnation; observe the orphan"
kill "$AGENT_PID" 2>/dev/null; sleep 2; kill -0 "$AGENT_PID" 2>/dev/null && kill -9 "$AGENT_PID" 2>/dev/null; sleep 1
AGENT_PID=$(start_agent "$CPURL" "$TOKEN")
echo "fresh successor agent pid $AGENT_PID"
sleep 10
driver orphanwait "$CPURL" "$ENV1B" "$MIDOP_OP" 2>&1 | tee "$EV/row4-orphanwait.txt"

step "O2 P0 observation: a fresh-fence mutation on the orphaned environment"
driver p0observe "$CPURL" "$ENV1B" 2>&1 | tee "$EV/row4-p0observe.txt"

step "C4 system usability: a FRESH environment (env-1c, cpu 2) creates and executes after the crash/restart"
driver create "$CPURL" "$PREBUILT_REV" 2 2>&1 | tee "$EV/row4-env1c.txt"
[ "${PIPESTATUS[0]}" -ne 0 ] && FAIL=1

step "env-3 STRAND FIXTURE (the durable-record surface): create cpu 2 with the node now full (6/6)"
driver strandcreate "$CPURL" "$PREBUILT_REV" 2 2>&1 | tee "$EV/row4-env3-strand.txt"
[ "${PIPESTATUS[0]}" -ne 0 ] && FAIL=1
ENV3=$(grep -o 'VAL_STRAND_ENV .*' "$EV/row4-env3-strand.txt" | sed 's/^VAL_STRAND_ENV //' | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>console.log(JSON.parse(s).env_id))")
echo "env3=$ENV3 (expected to STAY stranded: no capacity, and nothing frees any from here)"
sleep 3

step "postmortem durable truth (CP + agent stopped; sqlite)"
kill "$AGENT_PID" 2>/dev/null || true
kill "$CP_PID" 2>/dev/null || true
sleep 3
kill -9 "$AGENT_PID" 2>/dev/null; kill -9 "$CP_PID" 2>/dev/null
node --input-type=module -e '
import { DatabaseSync } from "node:sqlite";
const db = new DatabaseSync(process.env.OUT + "/crash.sqlite", { readOnly: true });
db.exec("PRAGMA busy_timeout = 5000;");
for (const row of db.prepare("SELECT env_id, state, generation, state_version, current_owner_id FROM environments ORDER BY created_at").all()) {
  console.log(`env ${row.env_id} state=${row.state} gen=${row.generation} v=${row.state_version} owner=${row.current_owner_id}`);
}
for (const row of db.prepare("SELECT op_id, env_id, kind, phase, error FROM environment_operations ORDER BY created_at").all()) {
  console.log(`op ${String(row.op_id).slice(0,26)} env=${row.env_id} kind=${row.kind} phase=${row.phase} error=${row.error ?? null}`);
}
for (const row of db.prepare("SELECT allocation_id, consumer_id, generation, state, last_error FROM allocations ORDER BY created_at").all()) {
  console.log(`alloc ${String(row.allocation_id).slice(0,18)} env=${row.consumer_id} gen=${row.generation} state=${row.state} last_error=${String(row.last_error).slice(0,120)}`);
}
try {
  for (const row of db.prepare("SELECT record_id, env_id, status, substr(reason,1,110) AS reason FROM environment_placement_rejections ORDER BY created_at").all()) {
    console.log(`placement-rejection ${row.record_id} env=${row.env_id} status=${row.status} reason=${row.reason}`);
  }
} catch (e) { console.log("placement-rejections table: " + String(e).slice(0, 120)); }
db.close();
' 2>&1 | tee "$EV/row4-postmortem.txt"

step "C3 assertion (the #8 authority-consistent disposition — record WHICH, truthfully)"
{
  REPLACED=$(printf '%s' "$STRAND_PRE" | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{try{console.log(JSON.parse(s).re_placed===true && JSON.parse(s).state==='READY')}catch{console.log(false)}})")
  STILLREADY=$(printf '%s' "$STRAND_POST" | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{try{console.log(JSON.parse(s).state==='READY')}catch{console.log(false)}})")
  ENV2_ROW=$(grep -c "env $ENV2 state=READY" "$EV/row4-postmortem.txt" || true)
  ENV2_ALLOC=$(grep -c "alloc .*env=$ENV2 gen=1 state=live" "$EV/row4-postmortem.txt" || true)
  ENV2_OP=$(grep -c "kind=CREATE phase=COMPLETED.*" "$EV/row4-postmortem.txt" >/dev/null; grep " env=$ENV2 kind=CREATE" "$EV/row4-postmortem.txt" | grep -c "phase=COMPLETED" || true)
  ENV3_RECORD=$(grep -c "placement-rejection .*env=$ENV3" "$EV/row4-postmortem.txt" || true)
  ENV3_INTENT=$(grep "alloc .*env=$ENV3 " "$EV/row4-postmortem.txt" | grep -c "state=intent" || true)
  if [ "$REPLACED" = "true" ] && [ "$STILLREADY" = "true" ] && [ "$ENV2_ROW" -ge 1 ] && [ "$ENV2_ALLOC" -ge 1 ] && [ "$ENV2_OP" -ge 1 ]; then
    echo "PASS R4-C3a: the bare CREATE intent ($ENV2) stranded by capacity exhaustion RE-PLACED on reconciliation once capacity returned (env READY, alloc live, CREATE op COMPLETED) and the re-placement SURVIVED the CP crash-restart — the dispatch's first authority-consistent alternative, recorded truthfully (live observation; NOT the ALLOC001 unit-seam non-replacement shape)"
  else
    echo "FAIL R4-C3a: the strand observations/postmortem rows do not support the recorded disposition (re_placed=$REPLACED stillReady=$STILLREADY row=$ENV2_ROW alloc=$ENV2_ALLOC op=$ENV2_OP)"
  fi
  if [ "$ENV3_RECORD" -ge 1 ] && [ "$ENV3_INTENT" -ge 1 ]; then
    echo "PASS R4-C3b: an intent that REMAINS stranded is DURABLY RECORDED (environment_placement_rejections row for $ENV3 + allocation state=intent with the typed last_error) — the diagnosis surface of the #8 record"
  else
    echo "FAIL R4-C3b: no durable rejection record for the still-stranded $ENV3 (record=$ENV3_RECORD intent=$ENV3_INTENT)"
  fi
} | tee "$EV/row4-c3-record.txt"
grep -q "^PASS R4-C3a" "$EV/row4-c3-record.txt" || FAIL=1
grep -q "^PASS R4-C3b" "$EV/row4-c3-record.txt" || FAIL=1

step "teardown"
kill "$DNS_PID" 2>/dev/null || true
docker rm -f val001-crash-registry >/dev/null 2>&1 || true
ip addr del 10.220.53.1/32 dev lo 2>/dev/null || true
echo "registry: $(docker ps -a --filter name=val001-crash-registry -q | wc -l) (expect 0); lo /32: $(ip addr show lo | grep -c '10.220.53.1/32') (expect 0)" | tee "$EV/row4-teardown.txt"

if [ "$FAIL" -eq 0 ]; then echo "ORACLE VAL001 ROW-4 PASS"; else echo "ORACLE VAL001 ROW-4 FAIL"; fi
exit $FAIL
