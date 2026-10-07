#!/usr/bin/env bash
# #227 (v0.4-ENV003-RVK1) convergence oracle — the REAL assembled stack in the
# compg2/lifecycle topology: throwaway registry:2 + digest-pinned busybox base
# + the docker-container buildx builder + DNS fixture + CP real buildSystem
# (gate + principal channel; the #225 prepare/execute dispatch callers
# composed inside createControlPlane) + the REAL node main() polling agent.
# The incarnation-revoke-during-prepare window is driven by drive-rvk.mjs:
# a scripted OLD incarnation (same real agent token) receives and holds the
# real prepare command; the REAL agent process (a fresh random incarnation)
# then lands the revoke. Authority-prescribed convergence per #227: the
# intent RE-QUEUES to the successor (the ENV002 frozen state machine has no
# CREATING-exit other than commitReady under the active CREATE op), the
# environment reaches READY through the real agent, the revoked incarnation's
# late result is typed stale with zero mutation, and a post-convergence
# EXECUTE completes (successor proceeds; admissible state).
set -u
PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
export PATH
RUNX="${RVK_WSL_RUNX:-/root/rvk-run/runx}"
HARNESS="$(cd "$(dirname "$0")" && pwd)"
OUT="${RVK_OUT:-/root/rvk}"
mkdir -p "$OUT"
cd "$RUNX"
CANDIDATE="$(git rev-parse HEAD)"
echo "host: $(uname -a)"
echo "node: $(node --version)  docker: $(docker --version)  buildx: $(docker buildx version | head -1)"
echo "commit under test: $CANDIDATE ($(git log --oneline -1 | head -c 70))"
echo "harness: $HARNESS"
export RVK_ROOT="$RUNX"
export RVK_REGISTRY="${RVK_REGISTRY:-http://127.0.0.1:5000}"
export RVK_AGENT_SECRET="${RVK_AGENT_SECRET:-rvk-env-agent-secret}"
export RVK_ASSERTION_SECRET="${RVK_ASSERTION_SECRET:-rvk-env-assertion-secret-value}"
export RVK_AGENT_ID="rvk-env-agent"
export RVK_NODE_ID="rvk-env-node"
export RVK_BUILDER="${RVK_BUILDER:-rvk-builder}"
export RVK_OLD_INCARNATION="rvk-old-inc-$(date +%s)"
export RVK_MARKER="$OUT/old-incarnation-holds.marker"

echo "== preflight =="
HOLDER="busybox@sha256:bdf57e528e45e4433820e045b29b4597825a1c9e38353532d90a01445013f82e"
docker image inspect "$HOLDER" >/dev/null 2>&1 || docker pull "$HOLDER" 2>&1 | tail -1
docker image inspect "$HOLDER" >/dev/null 2>&1 || { echo "holder image MISSING even after pull"; exit 4; }
echo "holder image OK (digest-pinned busybox present)"
export RVK_BASE_IMAGE="$HOLDER"

echo "== registry:2 + busybox push (the dockerfile FROM base) =="
docker rm -f rvk-registry >/dev/null 2>&1 || true
docker run -d --name rvk-registry -p 127.0.0.1:5000:5000 registry:2 >/dev/null
sleep 2
curl -s http://127.0.0.1:5000/v2/ >/dev/null || { echo "registry:2 not reachable"; docker rm -f rvk-registry; exit 6; }
docker tag "$HOLDER" 127.0.0.1:5000/rvk/base
docker push 127.0.0.1:5000/rvk/base >/dev/null 2>&1 || { echo "push failed"; docker rm -f rvk-registry; exit 7; }
docker image inspect 127.0.0.1:5000/rvk/base --format '{{join .RepoDigests "\n"}}' | grep '127.0.0.1:5000/rvk/base' | head -1

echo "== docker config + buildx docker-container builder (compg2/lifecycle topology) =="
mkdir -p "$OUT/docker-config"
printf '{"auths":{"127.0.0.1:5000":{"auth":"%s"}}}' "$(printf 'rvk:rvk' | base64 -w0)" > "$OUT/docker-config/config.json"
export RVK_DOCKER_CONFIG="$OUT/docker-config/config.json"
cat > "$OUT/docker-config/buildkitd.toml" <<'CFG'
[registry."127.0.0.1:5000"]
  http = true
CFG
if ! DOCKER_CONFIG="$OUT/docker-config" docker buildx inspect "$RVK_BUILDER" >/dev/null 2>&1; then
  DOCKER_CONFIG="$OUT/docker-config" docker buildx create --name "$RVK_BUILDER" --driver docker-container \
    --driver-opt network=host --config "$OUT/docker-config/buildkitd.toml" >/dev/null || { echo "builder create failed"; exit 7; }
fi
DOCKER_CONFIG="$OUT/docker-config" docker buildx inspect "$RVK_BUILDER" | head -4

echo "== DNS fixture (dedicated /32 on lo) =="
ip addr add 10.220.53.1/32 dev lo 2>/dev/null || echo "(address already present)"
node "$HARNESS/rvk-tuple/rvk-dns.mjs" > "$OUT/dns.log" 2>&1 &
DNS_PID=$!
sleep 1
cat "$OUT/dns.log"

echo "== CP (real buildSystem; gate + principal channel; #225 dispatch callers composed in createControlPlane) =="
mkdir -p "$OUT/shared-storage"
RVK_DOCKER_CONFIG="$RVK_DOCKER_CONFIG" RVK_SHARED_STORAGE="$OUT/shared-storage" node "$HARNESS/rvk-tuple/rvk-cp.mjs" > "$OUT/cp-env.json" 2> "$OUT/cp-env.err" &
CP_PID=$!
for i in $(seq 1 60); do [ -s "$OUT/cp-env.json" ] && break; sleep 0.5; done
cat "$OUT/cp-env.err" >&2
CPURL=$(tail -1 "$OUT/cp-env.json" | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>console.log(JSON.parse(s).url))")
export RVK_DB=$(tail -1 "$OUT/cp-env.json" | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>console.log(JSON.parse(s).dbPath))")
echo "CP=$CPURL (pid $CP_PID, db $RVK_DB)"

echo "== fixed-pool node registration =="
TOKEN=$(node -e "import('$RUNX/packages/contracts/src/index.ts').then(m=>console.log(m.signAgentToken({agent_id:'$RVK_AGENT_ID',lease_id:'$RVK_NODE_ID',epoch:1},'$RVK_AGENT_SECRET')))")
export RVK_AGENT_TOKEN="$TOKEN"
curl -s -X POST "$CPURL/v1/pool/nodes" -H "authorization: Bearer rvk-admin-token" -H "content-type: application/json" \
  -d '{"node_id":"rvk-env-node","name":"rvk env node","arch":"x86_64","isolation":"trusted_pool","cpu_total":4,"memory_gib_total":8,"region":"fake-east"}' | head -c 120; echo

FAIL=0
echo "== driver (s0..s8; the REAL agent starts only when the OLD incarnation holds the command — see the marker) =="
rm -f "$RVK_MARKER"
RVK_MARKER="$RVK_MARKER" node "$HARNESS/rvk-tuple/drive-rvk.mjs" "$CPURL" > "$OUT/06-drive-rvk.log" 2>&1 &
DRIVER_PID=$!

echo "== waiting for the OLD incarnation to hold the real prepare command (marker) =="
AGENT_STARTED=no
for i in $(seq 1 300); do
  if [ "$AGENT_STARTED" = no ] && [ -f "$RVK_MARKER" ]; then
    echo "marker at $(cat "$RVK_MARKER") — starting the REAL node agent (the SUCCESSOR incarnation)"
    mkdir -p "$OUT/shared-storage" "$OUT/checkpoint-storage"
    ECF_CONTROL_PLANE_URL="$CPURL" ECF_AGENT_TOKEN="$TOKEN" \
      ECF_GATED_OCI_HOLDER_IMAGE="$HOLDER" \
      ECF_GATE_DNS_PROBE_NAME=probe.ecf.internal ECF_GATE_DNS_PROBE_EXPECT_A=198.51.100.10 \
      ECF_STORAGE_DIR="$OUT/shared-storage" \
      ECF_CHECKPOINT_STORAGE_DIR="$OUT/checkpoint-storage" \
      ECF_AGENT_ID="$RVK_AGENT_ID" ECF_ROLE=pool ECF_LEASE_ID="$RVK_NODE_ID" ECF_EPOCH=1 ECF_RUNTIME_BACKEND=process \
      node packages/node-agent/src/main.ts > "$OUT/agent.log" 2>&1 &
    AGENT_PID=$!
    AGENT_STARTED=yes
    echo "REAL agent pid $AGENT_PID (fresh random incarnation, same token)"
  fi
  if ! kill -0 "$DRIVER_PID" 2>/dev/null; then break; fi
  sleep 0.5
done
wait "$DRIVER_PID"; DRIVER_EXIT=$?
[ "$DRIVER_EXIT" -ne 0 ] && FAIL=1
cat "$OUT/06-drive-rvk.log"

echo "== agent log tail (POST-run) =="; tail -12 "$OUT/agent.log" 2>/dev/null || echo "(no agent log)"

if [ "$AGENT_STARTED" = yes ]; then kill "$AGENT_PID" >/dev/null 2>&1 || true; fi
kill "$CP_PID" >/dev/null 2>&1 || true
for i in $(seq 1 20); do kill -0 "$CP_PID" 2>/dev/null || break; sleep 0.5; done
if kill -0 "$CP_PID" 2>/dev/null; then kill -9 "$CP_PID" 2>/dev/null || true; sleep 1; fi
sleep 1
echo "== CP registry evidence (env003 registry bounded diagnostics on SIGTERM) =="; tail -40 "$OUT/cp-env.err" 2>/dev/null || true

echo "== postmortem sqlite facts (durable truth; CP stopped) =="
node --input-type=module -e '
import { DatabaseSync } from "node:sqlite";
const db = new DatabaseSync(process.env.RVK_DB, { readOnly: true });
db.exec("PRAGMA busy_timeout = 5000;");
for (const row of db.prepare("SELECT env_id, state, generation, state_version, current_owner_id, active_operation_id, deleted_at FROM environments ORDER BY created_at").all()) {
  console.log(`env ${row.env_id} state=${row.state} gen=${row.generation} v=${row.state_version} owner=${row.current_owner_id} active_op=${row.active_operation_id}`);
}
for (const row of db.prepare("SELECT op_id, env_id, kind, phase, error FROM environment_operations ORDER BY created_at").all()) {
  console.log(`op ${String(row.op_id).slice(0,26)} env=${row.env_id} kind=${row.kind} phase=${row.phase} error=${row.error ?? null}`);
}
for (const row of db.prepare("SELECT owner_id, env_id, generation, agent_incarnation_id, ended_at FROM environment_runtime_owners ORDER BY created_at").all()) {
  console.log(`owner ${String(row.owner_id).slice(0,20)} env=${row.env_id} gen=${row.generation} incarnation=${row.agent_incarnation_id} ended=${row.ended_at}`);
}
for (const row of db.prepare("SELECT allocation_id, consumer_id, generation, state FROM allocations ORDER BY created_at").all()) {
  console.log(`alloc ${String(row.allocation_id).slice(0,24)} env=${row.consumer_id} gen=${row.generation} state=${row.state}`);
}
for (const row of db.prepare("SELECT execution_id, env_id, status, agent_incarnation_id FROM environment_executions ORDER BY created_at").all()) {
  console.log(`exec ${String(row.execution_id).slice(0,24)} env=${row.env_id} status=${row.status} incarnation=${row.agent_incarnation_id}`);
}
db.close();
' 2>&1 | tee "$OUT/06-postmortem-sqlite.log"

kill "$DNS_PID" 2>/dev/null || true
DOCKER_CONFIG="$OUT/docker-config" docker buildx rm --keep-state "$RVK_BUILDER" >/dev/null 2>&1 || true
docker rm -f rvk-registry >/dev/null 2>&1 || true
ip addr del 10.220.53.1/32 dev lo 2>/dev/null || true
if [ "$FAIL" -eq 0 ]; then echo "ORACLE ENV003-RVK CONVERGENCE PASS"; else echo "ORACLE ENV003-RVK CONVERGENCE FAIL"; fi
exit $FAIL
