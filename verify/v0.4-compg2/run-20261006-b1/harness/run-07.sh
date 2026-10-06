#!/usr/bin/env bash
# COMP2 oracle (b) — the REAL environment command loop on the WSL assembled
# stack (COMP-G P3 topology): throwaway registry:2 (busybox revision verified
# through the composed production verifier) + DNS fixture + CP buildSystem +
# the REAL node main() polling agent. A REAL environment create must dispatch
# the ENV003 prepare intent (the polling agent observes a NON-NULL command),
# reach READY through the agent's prepare result, and the execute claim must
# dispatch queueExecute to a terminal COMPLETED op. Negatives: a non-owning
# agent observes {"command":null}; a wrong-incarnation result gets the exact
# stale refusal with zero regression and incarnation-fenced recovery.
set -u
PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:/home/cc/.local/opt/node/bin:/home/cc/.local/opt/node-24.21.0/bin
export PATH
RUNX="${CC2_WSL_RUNX:-$HOME/runx}"
HARNESS="$(cd "$(dirname "$0")" && pwd)"
OUT="${CC2_OUT:-/root/compg2}"
mkdir -p "$OUT"
cd "$RUNX"
CANDIDATE="$(git rev-parse HEAD)"
echo "host: $(uname -a)"
echo "node: $(node --version)  docker: $(docker --version)"
echo "commit under test: $CANDIDATE ($(git log --oneline -1 | head -c 70))"
echo "harness: $HARNESS"
export CC2_ROOT="$RUNX"
export CC2_REGISTRY="${CC2_REGISTRY:-http://127.0.0.1:5000}"
export CC2_AGENT_SECRET="${CC2_AGENT_SECRET:-compg2-env-agent-secret}"
export CC2_ASSERTION_SECRET="${CC2_ASSERTION_SECRET:-compg2-env-assertion-secret-value}"
export CC2_AGENT_ID="compg2-env-agent"
export CC2_NODE_ID="compg2-env-node"

echo "== preflight =="
HOLDER="busybox@sha256:bdf57e528e45e4433820e045b29b4597825a1c9e38353532d90a01445013f82e"
docker pull "$HOLDER" 2>&1 | tail -1
docker image inspect "$HOLDER" >/dev/null 2>&1 || { echo "holder image MISSING even after pull"; docker image inspect "$HOLDER" 2>&1 | head -3; exit 4; }
echo "holder image OK (digest-pinned busybox present)"

echo "== registry:2 + busybox push =="
docker rm -f compg2-registry >/dev/null 2>&1 || true
docker run -d --name compg2-registry -p 127.0.0.1:5000:5000 registry:2 >/dev/null
sleep 2
curl -s http://127.0.0.1:5000/v2/ >/dev/null || { echo "registry:2 not reachable"; docker rm -f compg2-registry; exit 6; }
docker tag "$HOLDER" 127.0.0.1:5000/compg2/env-busybox
PUSH_OUT="$(docker push 127.0.0.1:5000/compg2/env-busybox 2>&1)"
DIGEST="$(printf '%s\n' "$PUSH_OUT" | grep -o 'sha256:[0-9a-f]\{64\}' | tail -1)"
[ -n "$DIGEST" ] || { echo "push digest parse failed"; docker rm -f compg2-registry; exit 7; }
MEDIA="$(curl -s -o /dev/null -D - -H 'Accept: application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json, application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.list.v2+json' \
  "http://127.0.0.1:5000/v2/compg2/env-busybox/manifests/$DIGEST" | tr -d '\r' | grep -i '^content-type:' | cut -d' ' -f2 | cut -d';' -f1)"
[ -n "$MEDIA" ] || MEDIA="application/vnd.docker.distribution.manifest.v2+json"
echo "pushed digest: $DIGEST  media: $MEDIA"
export CC2_REVISION_DIGEST="$DIGEST"
export CC2_REVISION_MEDIA="$MEDIA"

echo "== DNS fixture (dedicated /32 on lo) =="
ip addr add 10.220.53.1/32 dev lo 2>/dev/null || echo "(address already present)"
node "$HARNESS/cc2-tuple/cc2-dns.mjs" > "$OUT/dns.log" 2>&1 &
DNS_PID=$!
sleep 1
cat "$OUT/dns.log"

echo "== CP (real buildSystem; gate + principal channel; G1 registerPrebuilt) =="
CC2_REVISION_DIGEST="$DIGEST" CC2_REVISION_MEDIA="$MEDIA" node "$HARNESS/cc2-tuple/cp-env.mjs" > "$OUT/cp-env.json" 2> "$OUT/cp-env.err" &
CP_PID=$!
for i in $(seq 1 60); do [ -s "$OUT/cp-env.json" ] && break; sleep 0.5; done
cat "$OUT/cp-env.err" >&2
CPURL=$(tail -1 "$OUT/cp-env.json" | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>console.log(JSON.parse(s).url))")
export CC2_DB=$(tail -1 "$OUT/cp-env.json" | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>console.log(JSON.parse(s).dbPath))")
echo "CP=$CPURL (pid $CP_PID, db $CC2_DB)"

echo "== fixed-pool node registration =="
TOKEN=$(node -e "import('$RUNX/packages/contracts/src/index.ts').then(m=>console.log(m.signAgentToken({agent_id:'$CC2_AGENT_ID',lease_id:'$CC2_NODE_ID',epoch:1},'$CC2_AGENT_SECRET')))")
curl -s -X POST "$CPURL/v1/pool/nodes" -H "authorization: Bearer compg2-admin-token" -H "content-type: application/json" \
  -d '{"node_id":"compg2-env-node","name":"compg2 env node","arch":"x86_64","isolation":"trusted_pool","cpu_total":4,"memory_gib_total":8,"region":"fake-east"}' | head -c 120; echo

DRIVER="$HARNESS/cc2-tuple/drive-env.mjs"
FAIL=0

echo "== phase negative1 (no owning live agent) =="
node "$DRIVER" "$CPURL" negative1 | tee "$OUT/07-negative1.log"
[ "${PIPESTATUS[0]}" -ne 0 ] && FAIL=1
ENV1_OP=$(grep -o 'ENV1_OP=.*' "$OUT/07-negative1.log" | tail -1 | cut -d= -f2)
ENV1_ID=$(grep -o 'ENV1_ID=.*' "$OUT/07-negative1.log" | tail -1 | cut -d= -f2)

echo "== agent (REAL main(); gated lane + DNS probe + designated checkpoint storage) =="
ECF_CONTROL_PLANE_URL="$CPURL" ECF_AGENT_TOKEN="$TOKEN" \
ECF_GATED_OCI_HOLDER_IMAGE="$HOLDER" \
ECF_GATE_DNS_PROBE_NAME=probe.ecf.internal ECF_GATE_DNS_PROBE_EXPECT_A=198.51.100.10 \
ECF_CHECKPOINT_STORAGE_DIR="$OUT/checkpoint-storage" \
ECF_AGENT_ID="$CC2_AGENT_ID" ECF_ROLE=pool ECF_LEASE_ID="$CC2_NODE_ID" ECF_EPOCH=1 ECF_RUNTIME_BACKEND=process \
  node packages/node-agent/src/main.ts > "$OUT/agent.log" 2>&1 &
AGENT_PID=$!
sleep 15
echo "== agent log tail (post-boot, PRE-ready) =="; tail -6 "$OUT/agent.log"

echo "== phase wait-ready env1 (the REAL agent prepares env1) =="
node "$DRIVER" "$CPURL" wait-ready "$ENV1_ID" "$ENV1_OP" | tee "$OUT/07-wait-ready.log"
[ "${PIPESTATUS[0]}" -ne 0 ] && FAIL=1

echo "== phase execute env1 (queueExecute -> the REAL agent runs it) =="
( for i in $(seq 1 20); do docker ps -a --filter "label=ecf.net001.managed" --format "{{.Names}} {{.Status}}" >> "$OUT/07-docker-capture.txt" 2>&1; sleep 1; done ) &
CAPTURE_PID=$!
node "$DRIVER" "$CPURL" execute "$ENV1_ID" | tee "$OUT/07-execute.log"
[ "${PIPESTATUS[0]}" -ne 0 ] && FAIL=1
kill "$CAPTURE_PID" 2>/dev/null || true

echo "== phase negative2 (wire positive + wrong incarnation + fenced recovery) =="
node "$DRIVER" "$CPURL" negative2 | tee "$OUT/07-negative2.log"
[ "${PIPESTATUS[0]}" -ne 0 ] && FAIL=1

echo "== agent log tail (POST-run) =="; tail -12 "$OUT/agent.log"
echo "== disabled-capability lines in agent log (expect NONE) =="
grep -c "capability disabled" "$OUT/agent.log" || true
echo "== live gated-lane containers (docker filter ecf.net001.managed; capture) =="
sort -u "$OUT/07-docker-capture.txt" 2>/dev/null | head -6
echo "== final docker filter (post-run) =="
docker ps -a --filter "label=ecf.net001.managed" --format "{{.Names}} {{.Status}}" | head -5

kill "$AGENT_PID" 2>/dev/null || true
kill "$CP_PID" 2>/dev/null || true
for i in $(seq 1 20); do kill -0 "$CP_PID" 2>/dev/null || break; sleep 0.5; done
if kill -0 "$CP_PID" 2>/dev/null; then kill -9 "$CP_PID" 2>/dev/null || true; sleep 1; fi
sleep 1

echo "== post-run sqlite facts (postmortem shape; CP stopped) =="
node --input-type=module -e '
import { DatabaseSync } from "node:sqlite";
const db = new DatabaseSync(process.env.CC2_DB, { readOnly: true });
db.exec("PRAGMA busy_timeout = 5000;");
for (const row of db.prepare("SELECT env_id, state, generation, state_version, current_owner_id FROM environments ORDER BY created_at").all()) {
  console.log(`env ${row.env_id} state=${row.state} gen=${row.generation} v=${row.state_version} owner=${row.current_owner_id}`);
}
for (const row of db.prepare("SELECT owner_id, env_id, agent_incarnation_id, capability_id, node_id FROM environment_runtime_owners ORDER BY created_at").all()) {
  console.log(`owner ${row.owner_id} env=${row.env_id} incarnation=${row.agent_incarnation_id} capability=${row.capability_id} node=${row.node_id}`);
}
for (const row of db.prepare("SELECT op_id, env_id, kind, phase, error FROM environment_operations ORDER BY created_at").all()) {
  console.log(`op ${row.op_id} env=${row.env_id} kind=${row.kind} phase=${row.phase} error=${row.error ?? null}`);
}
for (const row of db.prepare("SELECT execution_id, env_id, status, result_json FROM environment_executions ORDER BY created_at").all()) {
  console.log(`execution ${row.execution_id} env=${row.env_id} status=${row.status} result=${String(row.result_json).slice(0, 80)}`);
}
db.close();
'

kill "$DNS_PID" 2>/dev/null || true
docker rm -f compg2-registry >/dev/null 2>&1 || true
ip addr del 10.220.53.1/32 dev lo 2>/dev/null || true
if [ "$FAIL" -eq 0 ]; then echo "ORACLE-B ENV-LOOP PASS"; else echo "ORACLE-B ENV-LOOP FAIL"; fi
exit $FAIL
