#!/usr/bin/env bash
# COMP3 (#228) decisive oracle — the REAL assembled stack (the compg2
# cc2-tuple topology reused: throwaway registry:2 + digest-pinned busybox
# revision verified through the composed production verifier + DNS fixture +
# CP real buildSystem (gate + principal channel) + the REAL node main()
# polling agent). AC-CP3-3: a READY owned environment's VIEW projects its
# real generation/state_version through the real API002 channel, and ONE
# execute admission (CAS fence taken from that view) succeeds — the exact
# leg the INT001 R2 routed defect #3 blocked (the view was typed
# `unavailable`, so the fence values were unobtainable).
set -u
PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:/home/cc/.local/opt/node/bin:/home/cc/.local/opt/node-24.21.0/bin
export PATH
RUNX="${CC3_WSL_RUNX:-$HOME/compg3-run/runx}"
HARNESS="$(cd "$(dirname "$0")" && pwd)"
OUT="${CC3_OUT:-/root/compg3}"
mkdir -p "$OUT"
cd "$RUNX"
CANDIDATE="$(git rev-parse HEAD)"
echo "host: $(uname -a)"
echo "node: $(node --version)  docker: $(docker --version)"
echo "commit under test: $CANDIDATE ($(git log --oneline -1 | head -c 70))"
echo "harness: $HARNESS"
export CC3_ROOT="$RUNX"
export CC3_REGISTRY="${CC3_REGISTRY:-http://127.0.0.1:5000}"
export CC3_AGENT_SECRET="${CC3_AGENT_SECRET:-compg3-env-agent-secret}"
export CC3_ASSERTION_SECRET="${CC3_ASSERTION_SECRET:-compg3-env-assertion-secret-value}"
export CC3_AGENT_ID="compg3-env-agent"
export CC3_NODE_ID="compg3-env-node"

echo "== preflight =="
HOLDER="busybox@sha256:bdf57e528e45e4433820e045b29b4597825a1c9e38353532d90a01445013f82e"
docker pull "$HOLDER" 2>&1 | tail -1
docker image inspect "$HOLDER" >/dev/null 2>&1 || { echo "holder image MISSING even after pull"; exit 4; }
echo "holder image OK (digest-pinned busybox present)"

echo "== registry:2 + busybox push =="
docker rm -f compg3-registry >/dev/null 2>&1 || true
docker run -d --name compg3-registry -p 127.0.0.1:5000:5000 registry:2 >/dev/null
sleep 2
curl -s http://127.0.0.1:5000/v2/ >/dev/null || { echo "registry:2 not reachable"; docker rm -f compg3-registry; exit 6; }
docker tag "$HOLDER" 127.0.0.1:5000/compg3/env-busybox
PUSH_OUT="$(docker push 127.0.0.1:5000/compg3/env-busybox 2>&1)"
DIGEST="$(printf '%s\n' "$PUSH_OUT" | grep -o 'sha256:[0-9a-f]\{64\}' | tail -1)"
[ -n "$DIGEST" ] || { echo "push digest parse failed"; docker rm -f compg3-registry; exit 7; }
MEDIA="$(curl -s -o /dev/null -D - -H 'Accept: application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json, application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.list.v2+json' \
  "http://127.0.0.1:5000/v2/compg3/env-busybox/manifests/$DIGEST" | tr -d '\r' | grep -i '^content-type:' | cut -d' ' -f2 | cut -d';' -f1)"
[ -n "$MEDIA" ] || MEDIA="application/vnd.docker.distribution.manifest.v2+json"
echo "pushed digest: $DIGEST  media: $MEDIA"
export CC3_REVISION_DIGEST="$DIGEST"
export CC3_REVISION_MEDIA="$MEDIA"

echo "== DNS fixture (dedicated /32 on lo) =="
ip addr add 10.220.53.1/32 dev lo 2>/dev/null || echo "(address already present)"
node "$HARNESS/cc3-tuple/cc3-dns.mjs" > "$OUT/dns.log" 2>&1 &
DNS_PID=$!
sleep 1
cat "$OUT/dns.log"

echo "== CP (real buildSystem; gate + principal channel; ownerProjection composed in createControlPlane) =="
CC3_REVISION_DIGEST="$DIGEST" CC3_REVISION_MEDIA="$MEDIA" node "$HARNESS/cc3-tuple/cp-env.mjs" > "$OUT/cp-env.json" 2> "$OUT/cp-env.err" &
CP_PID=$!
for i in $(seq 1 60); do [ -s "$OUT/cp-env.json" ] && break; sleep 0.5; done
cat "$OUT/cp-env.err" >&2
CPURL=$(tail -1 "$OUT/cp-env.json" | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>console.log(JSON.parse(s).url))")
export CC3_DB=$(tail -1 "$OUT/cp-env.json" | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>console.log(JSON.parse(s).dbPath))")
echo "CP=$CPURL (pid $CP_PID, db $CC3_DB)"
grep -o '"ownerProjectionComposed":[a-z]*' "$OUT/cp-env.err" || echo "OWNER-PROJECTION COMPOSITION MARKER MISSING"

echo "== fixed-pool node registration =="
TOKEN=$(node -e "import('$RUNX/packages/contracts/src/index.ts').then(m=>console.log(m.signAgentToken({agent_id:'$CC3_AGENT_ID',lease_id:'$CC3_NODE_ID',epoch:1},'$CC3_AGENT_SECRET')))")
curl -s -X POST "$CPURL/v1/pool/nodes" -H "authorization: Bearer compg3-admin-token" -H "content-type: application/json" \
  -d '{"node_id":"compg3-env-node","name":"compg3 env node","arch":"x86_64","isolation":"trusted_pool","cpu_total":4,"memory_gib_total":8,"region":"fake-east"}' | head -c 120; echo

DRIVER="$HARNESS/cc3-tuple/drive-owner.mjs"
FAIL=0

echo "== phase create (invoke route; ENV003 prepare intent queued) =="
node "$DRIVER" "$CPURL" create | tee "$OUT/06-create.log"
[ "${PIPESTATUS[0]}" -ne 0 ] && FAIL=1
ENV_ID=$(grep -o 'ENV_ID=.*' "$OUT/06-create.log" | tail -1 | cut -d= -f2)
OP_ID=$(grep -o 'OP_ID=.*' "$OUT/06-create.log" | tail -1 | cut -d= -f2)
echo "ENV_ID=$ENV_ID OP_ID=$OP_ID"

echo "== agent (REAL main(); gated lane + DNS probe + designated checkpoint storage) =="
mkdir -p "$OUT/checkpoint-storage"
ECF_CONTROL_PLANE_URL="$CPURL" ECF_AGENT_TOKEN="$TOKEN" \
ECF_GATED_OCI_HOLDER_IMAGE="$HOLDER" \
ECF_GATE_DNS_PROBE_NAME=probe.ecf.internal ECF_GATE_DNS_PROBE_EXPECT_A=198.51.100.10 \
ECF_CHECKPOINT_STORAGE_DIR="$OUT/checkpoint-storage" \
ECF_AGENT_ID="$CC3_AGENT_ID" ECF_ROLE=pool ECF_LEASE_ID="$CC3_NODE_ID" ECF_EPOCH=1 ECF_RUNTIME_BACKEND=process \
  node packages/node-agent/src/main.ts > "$OUT/agent.log" 2>&1 &
AGENT_PID=$!
sleep 15
echo "== agent log tail (post-boot) =="; tail -6 "$OUT/agent.log"

echo "== phase oracle (VIEW -> CAS execute -> terminal) =="
node "$DRIVER" "$CPURL" oracle "$ENV_ID" "$OP_ID" | tee "$OUT/06-owner-view-oracle.log"
[ "${PIPESTATUS[0]}" -ne 0 ] && FAIL=1

echo "== agent log tail (POST-run) =="; tail -12 "$OUT/agent.log"

kill "$AGENT_PID" >/dev/null 2>&1 || true
kill "$CP_PID" >/dev/null 2>&1 || true
for i in $(seq 1 20); do kill -0 "$CP_PID" 2>/dev/null || break; sleep 0.5; done
if kill -0 "$CP_PID" 2>/dev/null; then kill -9 "$CP_PID" 2>/dev/null || true; sleep 1; fi
sleep 1

echo "== postmortem sqlite facts (durable truth behind the view; CP stopped) =="
node --input-type=module -e '
import { DatabaseSync } from "node:sqlite";
const db = new DatabaseSync(process.env.CC3_DB, { readOnly: true });
db.exec("PRAGMA busy_timeout = 5000;");
for (const row of db.prepare("SELECT env_id, state, generation, state_version, current_owner_id FROM environments ORDER BY created_at").all()) {
  console.log(`env ${row.env_id} state=${row.state} gen=${row.generation} v=${row.state_version} owner=${row.current_owner_id}`);
}
for (const row of db.prepare("SELECT owner_id, env_id, generation, node_id, agent_incarnation_id, actual_digest, ended_at FROM environment_runtime_owners ORDER BY created_at").all()) {
  console.log(`owner ${row.owner_id} env=${row.env_id} gen=${row.generation} node=${row.node_id} incarnation=${row.agent_incarnation_id} digest=${String(row.actual_digest).slice(0,19)} ended=${row.ended_at}`);
}
for (const row of db.prepare("SELECT op_id, env_id, kind, phase, error FROM environment_operations ORDER BY created_at").all()) {
  console.log(`op ${op_idOrShort(row)} env=${row.env_id} kind=${row.kind} phase=${row.phase} error=${row.error ?? null}`);
}
function op_idOrShort(row) { return `${String(row.op_id).slice(0, 24)}…`; }
for (const row of db.prepare("SELECT execution_id, env_id, op_id, status, result_json FROM environment_executions ORDER BY created_at").all()) {
  console.log(`execution ${row.execution_id} env=${row.env_id} op=${String(row.op_id).slice(0,24)}… status=${row.status} result=${String(row.result_json).slice(0, 60)}`);
}
db.close();
' 2>&1 | tee "$OUT/06-postmortem-sqlite.log"

kill "$DNS_PID" 2>/dev/null || true
docker rm -f compg3-registry >/dev/null 2>&1 || true
ip addr del 10.220.53.1/32 dev lo 2>/dev/null || true
if [ "$FAIL" -eq 0 ]; then echo "ORACLE COMP3 OWNER-VIEW PASS"; else echo "ORACLE COMP3 OWNER-VIEW FAIL"; fi
exit $FAIL
