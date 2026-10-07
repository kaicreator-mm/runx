#!/usr/bin/env bash
# Lifecycle-Convergence (#230, v0.4-LIFE-B1) decisive oracle — the REAL
# assembled stack: throwaway registry:2 + digest-pinned busybox base + the
# docker-container buildx builder (the compg2 build topology — the CJ chain
# needs a DOCKERFILE-backed revision for the #6 resume-materialization seam)
# + DNS fixture + CP real buildSystem (gate + principal channel; the #230
# saveFromClaim/deleteFromClaim dispatch callers composed inside
# createControlPlane) + the REAL node main() polling agent with the designated
# checkpoint storage root. AC-L9: the CJ s7->s13 chain completes on production
# composition (save -> release -> resume -> READY -> continue), the same-env
# execute-teardown -> capture converges, cross-env capture converges while a
# foreign execute is in flight (#5), and DELETE terminalizes with the purge
# row (#7).
set -u
PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:/home/cc/.local/opt/node/bin:/home/cc/.local/opt/node-24.21.0/bin
export PATH
RUNX="${LIFE_WSL_RUNX:-$HOME/life-run/runx}"
HARNESS="$(cd "$(dirname "$0")" && pwd)"
OUT="${LIFE_OUT:-/root/life}"
mkdir -p "$OUT"
cd "$RUNX"
CANDIDATE="$(git rev-parse HEAD)"
echo "host: $(uname -a)"
echo "node: $(node --version)  docker: $(docker --version)  buildx: $(docker buildx version | head -1)"
echo "commit under test: $CANDIDATE ($(git log --oneline -1 | head -c 70))"
echo "harness: $HARNESS"
export LIFE_ROOT="$RUNX"
export LIFE_REGISTRY="${LIFE_REGISTRY:-http://127.0.0.1:5000}"
export LIFE_AGENT_SECRET="${LIFE_AGENT_SECRET:-life-env-agent-secret}"
export LIFE_ASSERTION_SECRET="${LIFE_ASSERTION_SECRET:-life-env-assertion-secret-value}"
export LIFE_AGENT_ID="life-env-agent"
export LIFE_NODE_ID="life-env-node"
export LIFE_BUILDER="${LIFE_BUILDER:-life-builder}"

echo "== preflight =="
HOLDER="busybox@sha256:bdf57e528e45e4433820e045b29b4597825a1c9e38353532d90a01445013f82e"
docker image inspect "$HOLDER" >/dev/null 2>&1 || docker pull "$HOLDER" 2>&1 | tail -1
docker image inspect "$HOLDER" >/dev/null 2>&1 || { echo "holder image MISSING even after pull"; exit 4; }
echo "holder image OK (digest-pinned busybox present)"
export LIFE_BASE_IMAGE="$HOLDER"

echo "== registry:2 + busybox push (the dockerfile FROM base) =="
docker rm -f life-registry >/dev/null 2>&1 || true
docker run -d --name life-registry -p 127.0.0.1:5000:5000 registry:2 >/dev/null
sleep 2
curl -s http://127.0.0.1:5000/v2/ >/dev/null || { echo "registry:2 not reachable"; docker rm -f life-registry; exit 6; }
docker tag "$HOLDER" 127.0.0.1:5000/life/base
docker push 127.0.0.1:5000/life/base >/dev/null 2>&1 || { echo "push failed"; docker rm -f life-registry; exit 7; }
BASE_DIGEST="$(docker image inspect 127.0.0.1:5000/life/base --format '{{join .RepoDigests "\n"}}' | grep '127.0.0.1:5000/life/base' | head -1)"
echo "pushed base: $BASE_DIGEST"

echo "== docker config + buildx docker-container builder (compg2 topology) =="
mkdir -p "$OUT/docker-config"
printf '{"auths":{"127.0.0.1:5000":{"auth":"%s"}}}' "$(printf 'life:life' | base64 -w0)" > "$OUT/docker-config/config.json"
export LIFE_DOCKER_CONFIG="$OUT/docker-config/config.json"
cat > "$OUT/docker-config/buildkitd.toml" <<'CFG'
[registry."127.0.0.1:5000"]
  http = true
CFG
if ! DOCKER_CONFIG="$OUT/docker-config" docker buildx inspect "$LIFE_BUILDER" >/dev/null 2>&1; then
  DOCKER_CONFIG="$OUT/docker-config" docker buildx create --name "$LIFE_BUILDER" --driver docker-container \
    --driver-opt network=host --config "$OUT/docker-config/buildkitd.toml" >/dev/null || { echo "builder create failed"; exit 7; }
fi
DOCKER_CONFIG="$OUT/docker-config" docker buildx inspect "$LIFE_BUILDER" | head -4

echo "== DNS fixture (dedicated /32 on lo) =="
ip addr add 10.220.53.1/32 dev lo 2>/dev/null || echo "(address already present)"
node "$HARNESS/life-tuple/life-dns.mjs" > "$OUT/dns.log" 2>&1 &
DNS_PID=$!
sleep 1
cat "$OUT/dns.log"

echo "== CP (real buildSystem; gate + principal channel; #230 dispatch callers composed in createControlPlane) =="
mkdir -p "$OUT/shared-storage"
LIFE_DOCKER_CONFIG="$LIFE_DOCKER_CONFIG" LIFE_SHARED_STORAGE="$OUT/shared-storage" node "$HARNESS/life-tuple/life-cp.mjs" > "$OUT/cp-env.json" 2> "$OUT/cp-env.err" &

CP_PID=$!
for i in $(seq 1 60); do [ -s "$OUT/cp-env.json" ] && break; sleep 0.5; done
cat "$OUT/cp-env.err" >&2
CPURL=$(tail -1 "$OUT/cp-env.json" | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>console.log(JSON.parse(s).url))")
export LIFE_DB=$(tail -1 "$OUT/cp-env.json" | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>console.log(JSON.parse(s).dbPath))")
echo "CP=$CPURL (pid $CP_PID, db $LIFE_DB)"

echo "== fixed-pool node registration =="
TOKEN=$(node -e "import('$RUNX/packages/contracts/src/index.ts').then(m=>console.log(m.signAgentToken({agent_id:'$LIFE_AGENT_ID',lease_id:'$LIFE_NODE_ID',epoch:1},'$LIFE_AGENT_SECRET')))")
curl -s -X POST "$CPURL/v1/pool/nodes" -H "authorization: Bearer life-admin-token" -H "content-type: application/json" \
  -d '{"node_id":"life-env-node","name":"life env node","arch":"x86_64","isolation":"trusted_pool","cpu_total":4,"memory_gib_total":8,"region":"fake-east"}' | head -c 120; echo

echo "== agent (REAL main(); gated lane + DNS probe; ECF_STORAGE_DIR = the deployment-designated shared object-storage root, ECF_CHECKPOINT_STORAGE_DIR = the CHK002 checkpoint root) =="
mkdir -p "$OUT/shared-storage" "$OUT/checkpoint-storage"
export LIFE_CHECKPOINT_ROOT="$OUT/checkpoint-storage"
export LIFE_SHARED_STORAGE="$OUT/shared-storage"
ECF_CONTROL_PLANE_URL="$CPURL" ECF_AGENT_TOKEN="$TOKEN" \
ECF_GATED_OCI_HOLDER_IMAGE="$HOLDER" \
ECF_GATE_DNS_PROBE_NAME=probe.ecf.internal ECF_GATE_DNS_PROBE_EXPECT_A=198.51.100.10 \
ECF_STORAGE_DIR="$LIFE_SHARED_STORAGE" \
ECF_CHECKPOINT_STORAGE_DIR="$LIFE_CHECKPOINT_ROOT" \
ECF_AGENT_ID="$LIFE_AGENT_ID" ECF_ROLE=pool ECF_LEASE_ID="$LIFE_NODE_ID" ECF_EPOCH=1 ECF_RUNTIME_BACKEND=process \
  node packages/node-agent/src/main.ts > "$OUT/agent.log" 2>&1 &
AGENT_PID=$!
sleep 15
echo "== agent log tail (post-boot) =="; tail -6 "$OUT/agent.log"

FAIL=0
echo "== driver (CJ s1..s13 + cross-env quiescence + DELETE) =="
LIFE_CHECKPOINT_ROOT="$LIFE_CHECKPOINT_ROOT" node "$HARNESS/life-tuple/drive-life.mjs" "$CPURL" | tee "$OUT/06-drive-life.log"
[ "${PIPESTATUS[0]}" -ne 0 ] && FAIL=1

echo "== agent log tail (POST-run) =="; tail -20 "$OUT/agent.log"

kill "$AGENT_PID" >/dev/null 2>&1 || true
kill "$CP_PID" >/dev/null 2>&1 || true
for i in $(seq 1 20); do kill -0 "$CP_PID" 2>/dev/null || break; sleep 0.5; done
if kill -0 "$CP_PID" 2>/dev/null; then kill -9 "$CP_PID" 2>/dev/null || true; sleep 1; fi
sleep 1

echo "== postmortem sqlite facts (durable truth; CP stopped) =="
node --input-type=module -e '
import { DatabaseSync } from "node:sqlite";
const db = new DatabaseSync(process.env.LIFE_DB, { readOnly: true });
db.exec("PRAGMA busy_timeout = 5000;");
for (const row of db.prepare("SELECT env_id, state, generation, state_version, current_owner_id, current_checkpoint_id, deleted_at, purge_status FROM environments ORDER BY created_at").all()) {
  console.log(`env ${row.env_id} state=${row.state} gen=${row.generation} v=${row.state_version} owner=${row.current_owner_id} chk=${row.current_checkpoint_id} deleted_at=${row.deleted_at} purge=${row.purge_status}`);
}
for (const row of db.prepare("SELECT op_id, env_id, kind, phase, error, result_json FROM environment_operations ORDER BY created_at").all()) {
  console.log(`op ${String(row.op_id).slice(0,26)} env=${row.env_id} kind=${row.kind} phase=${row.phase} error=${row.error ?? null}`);
}
for (const row of db.prepare("SELECT checkpoint_id, env_id, checkpoint_revision, op_id, owner_id FROM checkpoints ORDER BY committed_at").all()) {
  console.log(`chk ${row.checkpoint_id} env=${row.env_id} rev=${row.checkpoint_revision} op=${row.op_id} owner=${row.owner_id}`);
}
for (const row of db.prepare("SELECT allocation_id, consumer_id, generation, state, release_effect_key FROM allocations ORDER BY created_at").all()) {
  console.log(`alloc ${row.allocation_id} env=${row.consumer_id} gen=${row.generation} state=${row.state} rel_key=${row.release_effect_key}`);
}
for (const row of db.prepare("SELECT owner_id, env_id, generation, ended_at FROM environment_runtime_owners ORDER BY created_at").all()) {
  console.log(`owner ${row.owner_id} env=${row.env_id} gen=${row.generation} ended=${row.ended_at}`);
}
for (const row of db.prepare("SELECT record_id, env_id, status, substr(reason,1,80) AS reason FROM environment_placement_rejections ORDER BY created_at").all()) {
  console.log(`placement-rejection ${row.record_id} env=${row.env_id} status=${row.status} reason=${row.reason}`);
}
db.close();
' 2>&1 | tee "$OUT/06-postmortem-sqlite.log"

kill "$DNS_PID" 2>/dev/null || true
DOCKER_CONFIG="$OUT/docker-config" docker buildx rm --keep-state "$LIFE_BUILDER" >/dev/null 2>&1 || true
docker rm -f life-registry >/dev/null 2>&1 || true
ip addr del 10.220.53.1/32 dev lo 2>/dev/null || true
if [ "$FAIL" -eq 0 ]; then echo "ORACLE LIFE CJ-CHAIN PASS"; else echo "ORACLE LIFE CJ-CHAIN FAIL"; fi
exit $FAIL
