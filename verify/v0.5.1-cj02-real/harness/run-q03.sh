#!/usr/bin/env bash
# Q03 #310 orchestrator — the real CJ02 WSL terminal. Runs INSIDE WSL Ubuntu
# as root, ONE invocation (WSL sessions die with their client — the INT001
# harness precedent): preflight tuple -> RT002 real-tuple suite -> production
# stack up -> journey driver -> postmortem forensics -> teardown.
#
# Environment:
#   Q03_RUNX  worktree root as visible from WSL (e.g. /mnt/c/xDev/.../runx-i310-q03)
#   Q03_EV    evidence directory (inside the worktree; committed after the run)
set -u
export PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
RUNX="${Q03_RUNX:?Q03_RUNX required}"
EV="${Q03_EV:?Q03_EV required}"
RUN_ROOT="/root/q03-run"
REGISTRY_NAME="runx-rt002-registry"
BUILDER_NAME="runx-rt002-builder"
HOLDER="busybox@sha256:bdf57e528e45e4433820e045b29b4597825a1c9e38353532d90a01445013f82e"
DNS_IP="10.220.53.1"
TENANT="tenant-q03-t01"
HARNESS="$RUNX/verify/v0.5.1-cj02-real/harness"

log() { printf '[%s] %s\n' "$(date -u +%H:%M:%S)" "$*"; }
rnd() { tr -dc a-z0-9 </dev/urandom | head -c 20; }
AGENT_SECRET="q03-agent-secret-$(rnd)"
ADMIN_TOKEN="q03-admin-token-$(rnd)"
ASSERTION_SECRET="q03-assertion-secret-$(rnd)"
WRONG_SECRET="q03-WRONG-secret-$(rnd)0000000000"
BOOTSTRAP_PW="q03-bootstrap-$(rnd)"
REGISTRY_AUTH_NAME="${REGISTRY_AUTH_NAME:-runx-rt002-registry-auth}"
mkdir -p "$RUN_ROOT" "$EV/raw"

converge_host() {
  sysctl -qw net.ipv4.ip_forward=1 || return 1
  if ! nft list chain ip nat POSTROUTING 2>/dev/null | grep -q 10.221.0.0/16; then
    ( nft add table ip nat >/dev/null 2>&1 || true
      nft add chain ip nat POSTROUTING '{ type nat hook postrouting priority 100 ; }' >/dev/null 2>&1 || true
      nft add rule ip nat POSTROUTING ip saddr 10.221.0.0/16 oifname "eth0" masquerade ) || return 1
  fi
  ip addr add ${DNS_IP}/32 dev lo 2>/dev/null || true
  return 0
}

node_reach() { # the CP/agent runtime is node fetch — verify with the same stack
  node -e "fetch('$1/v2/').then(r=>{console.log('node_fetch='+r.status);process.exit(r.ok?0:1)}).catch(e=>{console.log('node_fetch_error='+e.cause?.code ?? e.message);process.exit(1)})" >/dev/null 2>&1
}

ensure_registry() {
  # idempotent: NEVER recreate a healthy registry — docker-desktop's published
  # port forwarder has a rebind race after rm/run, and a healthy container
  # already holds the data the build/verify chain needs.
  if docker ps --format '{{.Names}}' | grep -qx "$REGISTRY_NAME" \
     && curl -s -o /dev/null http://127.0.0.1:5000/v2/ \
     && node_reach "http://127.0.0.1:5000"; then
    return 0
  fi
  docker rm -f "$REGISTRY_NAME" >/dev/null 2>&1 || true
  docker image inspect registry:2 >/dev/null 2>&1 || docker pull registry:2 >/dev/null 2>&1 || return 1
  docker run -d --name "$REGISTRY_NAME" -p 127.0.0.1:5000:5000 registry:2 >/dev/null || return 1
  for i in $(seq 1 30); do
    curl -s -o /dev/null http://127.0.0.1:5000/v2/ 2>/dev/null && node_reach "http://127.0.0.1:5000" && return 0
    sleep 0.5
  done
  return 1
}

ensure_auth_registry() {
  # RT002-P6 variant: throwaway htpasswd registry:2 on loopback:5001. The
  # operator credential REFERENCE is a docker config.json path; credential
  # VALUES live only in /root/q03-run (never committed, never logged).
  docker rm -f "$REGISTRY_AUTH_NAME" >/dev/null 2>&1 || true
  local hash
  hash="$(docker run --rm --entrypoint htpasswd registry:2 -Bbn q03 x 2>/dev/null)" \
    || hash="$(docker run --rm --entrypoint htpasswd httpd:2 -Bbn q03 x 2>/dev/null)" || return 1
  [ -n "$hash" ] || return 1
  printf '%s\n' "$hash" > "$RUN_ROOT/htpasswd"
  docker run -d --name "$REGISTRY_AUTH_NAME" -p 127.0.0.1:5001:5000 \
    -v "$RUN_ROOT/htpasswd:/auth/htpasswd:ro" \
    -e REGISTRY_AUTH=htpasswd \
    -e REGISTRY_AUTH_HTPASSWD_REALM="q03-rt002" \
    -e REGISTRY_AUTH_HTPASSWD_PATH=/auth/htpasswd \
    -e REGISTRY_HTTP_SECRET="$(rnd)$(rnd)" \
    registry:2 >/dev/null || return 1
  for i in $(seq 1 30); do curl -s -o /dev/null http://127.0.0.1:5001/v2/ 2>/dev/null && return 0; sleep 0.5; done
  return 1
}

push_base() { # -> echoes repo@digest
  docker image inspect "$HOLDER" >/dev/null 2>&1 || docker pull "$HOLDER" >/dev/null 2>&1 || return 1
  docker tag "$HOLDER" 127.0.0.1:5000/q03/base >/dev/null
  local d
  d="$(docker push 127.0.0.1:5000/q03/base 2>&1 | grep -o 'sha256:[0-9a-f]\{64\}' | tail -1)"
  [ -n "$d" ] || return 1
  echo "127.0.0.1:5000/q03/base@$d"
}

ensure_builder() {
  # The builder MUST be created with the SAME DOCKER_CONFIG the CP's buildx
  # invocation uses (buildx instance registration lives under $DOCKER_CONFIG/
  # buildx; INT001 harness class-(a) fix), and buildkit needs the plaintext
  # http registry stanza for the throwaway loopback registries (5000 anon +
  # 5001 htpasswd).
  mkdir -p "$RUN_ROOT"
  local basic; basic="$(printf 'q03:x' | base64 -w0)"
  printf '{"auths":{"127.0.0.1:5000":{"auth":"%s"},"127.0.0.1:5001":{"auth":"%s"}}}' "$basic" "$basic" > "$RUN_ROOT/config.json"
  cat > "$RUN_ROOT/buildkitd.toml" <<'EOF'
[registry."127.0.0.1:5000"]
  http = true

[registry."127.0.0.1:5001"]
  http = true
EOF
  DOCKER_CONFIG="$RUN_ROOT" docker buildx rm "$BUILDER_NAME" >/dev/null 2>&1 || true
  DOCKER_CONFIG="$RUN_ROOT" docker buildx create --name "$BUILDER_NAME" --driver docker-container --driver-opt network=host --config "$RUN_ROOT/buildkitd.toml" >/dev/null || return 1
  DOCKER_CONFIG="$RUN_ROOT" docker buildx inspect --bootstrap "$BUILDER_NAME" >/dev/null 2>&1 || return 1
}

PHASE="${Q03_PHASE:-all}"

# ---------------- 1. preflight ----------------
log "preflight (phase=$PHASE)"
{
  echo "== Q03 #310 tuple preflight =="
  echo "date: $(date -u +%Y-%m-%dT%H:%M:%SZ)"
  echo "kernel: $(uname -a)"
  echo "uid: $(id -u)"
  echo "node: $(node --version 2>&1) at $(command -v node)"
  echo "docker: $(docker version --format '{{.Client.Version}} / server {{.Server.Version}} ({{.Server.Os}}/{{.Server.Arch}})' 2>&1)"
  echo "buildx: $(docker buildx version 2>&1)"
  echo "nft: $(nft --version 2>&1)"
  echo "subject: version/v0.5.1@$(git -C "$RUNX" rev-parse HEAD 2>/dev/null || echo "$Q03_SUBJECT (verified by the caller)")"
  echo "worktree: $RUNX"
} >> "$EV/01-preflight.txt" 2>&1
grep -E "subject|node:|docker:|buildx:" "$EV/01-preflight.txt" || true

if [ "${Q03_PHASE:-all}" != "2" ]; then :; fi
# Rerun-only fix (#310 Controller, 2026-10-12): the run1 harness hardcoded the
# run1 subject; it is replaced by fail-closed controller pinning. Nothing else
# in this harness changed vs the run1 bytes (sha256 recorded in the evidence).
SUBJECT="${Q03_SUBJECT:?Controller must supply exact merged version SHA}"
ACTUAL="$(git -C "$RUNX" rev-parse --verify 'HEAD^{commit}')" || exit 3
if [ "$ACTUAL" != "$SUBJECT" ]; then
  log "FATAL: Q03 worktree HEAD $ACTUAL != controller-pinned subject $SUBJECT"
  exit 3
fi

if [ "$PHASE" != "2" ]; then
converge_host || { log "FATAL: host converge failed"; exit 4; }
fi
echo "host-converge: OK (ip_forward=$(sysctl -n net.ipv4.ip_forward); nft_masquerade=$(nft list chain ip nat POSTROUTING 2>/dev/null | grep -c 10.221.0.0/16))" >> "$EV/01-preflight.txt"

ensure_registry || { log "FATAL: registry failed"; exit 5; }
BASE_IMAGE="$(push_base)" || { log "FATAL: base push failed"; exit 5; }
BASE_REPO="${BASE_IMAGE%@*}"
BASE_DIGEST="${BASE_IMAGE#*@}"
BASE_MEDIA="$(curl -s -o /dev/null -D - -H 'Accept: application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json' "http://127.0.0.1:5000/v2/q03/base/manifests/$BASE_DIGEST" | tr -d '\r' | grep -i '^content-type:' | cut -d' ' -f2 | cut -d';' -f1)"
echo "registry: OK (throwaway loopback registry:2; base $BASE_IMAGE media=$BASE_MEDIA)" >> "$EV/01-preflight.txt"
ensure_builder || { log "FATAL: builder failed"; exit 6; }
echo "builder: OK (docker-container $BUILDER_NAME + buildkitd http stanza + DOCKER_CONFIG=$RUN_ROOT/config.json)" >> "$EV/01-preflight.txt"
log "preflight done (base $BASE_IMAGE)"

# ---------------- 2. RT002 real-tuple suite ----------------
if [ "$PHASE" = "2" ] || [ "$PHASE" = "3" ]; then
  RT002_RC="${Q03_RT002_RC:-0}"
  log "phase 2: skipping preflight+RT002 (inherited RT002_RC=$RT002_RC)"
else
log "RT002 real-tuple suite starting (this builds several real images)"
REGISTRY_AUTH_NAME="runx-rt002-registry-auth"
export REGISTRY_AUTH_NAME
if ensure_auth_registry; then
  echo "auth-registry: OK (htpasswd registry:2 on 127.0.0.1:5001; credentials by reference $RUN_ROOT/config.json)" >> "$EV/01-preflight.txt"
  RT002_AUTH_ENV=(RUNX_RT002_REGISTRY_AUTH="http://127.0.0.1:5001" RUNX_RT002_DOCKER_CONFIG="$RUN_ROOT/config.json")
else
  echo "auth-registry: UNAVAILABLE (bcrypt htpasswd generation failed) — P6 variant will skip as NOT_RUN" >> "$EV/01-preflight.txt"
  RT002_AUTH_ENV=()
fi
cd "$RUNX"
# DOCKER_CONFIG is REQUIRED here even for the anonymous oracles: the builder
# instance was registered under $RUN_ROOT/buildx (docker-container driver),
# and buildx resolves builders via $DOCKER_CONFIG/buildx (the INT001 class-(a)
# lesson). The CP side derives the same dir from build.adapter.registry
# .credentials_ref at runtime.
env \
  DOCKER_CONFIG="$RUN_ROOT" \
  RUNX_RT002_REAL_TUPLE=1 \
  RUNX_RT002_REGISTRY="http://127.0.0.1:5000" \
  RUNX_RT002_BUILDER="$BUILDER_NAME" \
  RUNX_RT002_REGISTRY_CONTAINER="$REGISTRY_NAME" \
  RUNX_RT002_RECORD="$EV/rt002-record.json" \
  ${RT002_AUTH_ENV+"${RT002_AUTH_ENV[@]}"} \
  node "$RUNX/node_modules/vitest/vitest.mjs" run --project @ecf/control-plane packages/control-plane/test/build-adapter-real.test.ts \
  > "$EV/02-rt002-real-tuple.log" 2>&1
RT002_RC=$?
echo "rt002_rc=$RT002_RC" >> "$EV/02-rt002-real-tuple.log"
log "RT002 suite rc=$RT002_RC"
fi

if [ "$PHASE" = "1" ]; then
  log "phase 1 done (rt002=$RT002_RC); registry/builder left up for phase 2"
  exit $RT002_RC
fi

# ---------------- 3. stack up ----------------
# defensive cleanup of any stale harness processes from an aborted prior run
# (NEVER a broad pkill: the caller's own cmdline embeds /root/q03-run)
pkill -f "runx/packages/node-agent/src/main.ts" 2>/dev/null || true
pkill -f "harness/lib/stack-cp.mjs" 2>/dev/null || true
pkill -f "harness/lib/admin-entry.mjs" 2>/dev/null || true
pkill -f "harness/lib/dns-fixture.mjs" 2>/dev/null || true
sleep 1
converge_host || exit 4
ensure_registry || exit 5
BASE_IMAGE="$(push_base)" || exit 5   # idempotent: same bytes -> same digest
echo "stack-registry: reachable again before CP up (node fetch OK; base $BASE_IMAGE)" >> "$EV/01-preflight.txt"
node "$HARNESS/lib/dns-fixture.mjs" > "$RUN_ROOT/dns.log" 2>&1 &
echo $! > "$RUN_ROOT/dns.pid"
# scoped-proxy stub: the CP gate topology designates 10.220.53.1:9999 as the
# per-job scoped proxy endpoint, and the N001 readiness probe TCP-connects to
# it from the job netns before admitting (fail-closed). This run's workloads
# perform NO external egress, so a TCP-accept stub (NOT an HTTP proxy) is
# sufficient; this is recorded as such in the evidence.
node -e "require('net').createServer((s)=>s.end()).listen(9999,'10.220.53.1',()=>console.log('proxy stub up'))" > "$RUN_ROOT/proxy-stub.log" 2>&1 &
echo $! > "$RUN_ROOT/proxy-stub.pid"
# egress-probe fixture: a REAL listener on the host eth0 — the n-net-refused
# job targets it from inside the job netns; the N001 gate must DENY it even
# though the endpoint is demonstrably up (leak => NETWORK_LEAK marker => FAIL).
node -e "require('http').createServer((q,s)=>s.end('EGRESS_PROBE_OK')).listen(8099,'0.0.0.0',()=>console.log('probe up'))" > "$RUN_ROOT/probe.log" 2>&1 &
echo $! > "$RUN_ROOT/probe.pid"
ETH0_IP="$(ip -4 addr show eth0 | awk '/inet /{print substr($2,1,index($2,"/")-1); exit}')"
echo "$ETH0_IP" > "$RUN_ROOT/eth0-ip.txt"
sleep 1
curl -s "http://${ETH0_IP}:8099/" | grep -q EGRESS_PROBE_OK && echo "egress-probe: OK (http://${ETH0_IP}:8099 reachable from the host)" >> "$EV/01-preflight.txt"

Q03_RUNX="$RUNX" Q03_RUN_ROOT="$RUN_ROOT" Q03_TENANT="$TENANT" \
Q03_AGENT_SECRET="$AGENT_SECRET" Q03_ADMIN_TOKEN="$ADMIN_TOKEN" Q03_ASSERTION_SECRET="$ASSERTION_SECRET" \
Q03_REGISTRY="http://127.0.0.1:5000" Q03_BUILDER="$BUILDER_NAME" Q03_DOCKER_CONFIG="$RUN_ROOT/config.json" \
Q03_REGISTRY_CONTAINER="$REGISTRY_NAME" Q03_SEED_FOREIGN_TENANT=1 \
Q03_SEED_PREBUILT="${Q03_SEED_PREBUILT:-0}" Q03_BASE_REPO="$BASE_REPO" Q03_BASE_DIGEST="$BASE_DIGEST" Q03_BASE_MEDIA="$BASE_MEDIA" \
  node "$HARNESS/lib/stack-cp.mjs" > "$RUN_ROOT/cp.json" 2> "$RUN_ROOT/cp.err" &
echo $! > "$RUN_ROOT/cp.pid"
for i in $(seq 1 240); do [ -s "$RUN_ROOT/cp.json" ] && break; sleep 0.5; done
[ -s "$RUN_ROOT/cp.json" ] || { cat "$RUN_ROOT/cp.err" >&2; log "FATAL: cp did not come up"; exit 8; }
CPURL="$(tail -1 "$RUN_ROOT/cp.json" | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{const j=JSON.parse(s);console.log(j.url)})")"
CPTMP="$(tail -1 "$RUN_ROOT/cp.json" | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{const j=JSON.parse(s);console.log(j.tmp)})")"
CPPID="$(tail -1 "$RUN_ROOT/cp.json" | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{const j=JSON.parse(s);console.log(j.pid)})")"
log "cp up: $CPURL (tmp $CPTMP)"

# pool node A + agent token + REAL agent process (docker runtime lane)
curl -s -X POST "$CPURL/v1/pool/nodes" -H "authorization: Bearer $ADMIN_TOKEN" -H "content-type: application/json" \
  -d '{"node_id":"q03-node-a","name":"q03 primary node","arch":"x86_64","isolation":"trusted_pool","cpu_total":16,"memory_gib_total":16,"region":"fake-east"}' > "$RUN_ROOT/pool-node-a.json"
TOKEN_A="$(node -e "import('file://$RUNX/packages/contracts/src/index.ts').then(m=>console.log(m.signAgentToken({agent_id:'q03-agent-a',lease_id:'q03-node-a',epoch:1},'$AGENT_SECRET')))")"
printf '%s' "$TOKEN_A" > "$RUN_ROOT/agent-token-a.txt"; chmod 600 "$RUN_ROOT/agent-token-a.txt"
mkdir -p "$RUN_ROOT/agent-a-work"
ECF_CONTROL_PLANE_URL="$CPURL" ECF_AGENT_TOKEN="$TOKEN_A" \
ECF_GATED_OCI_HOLDER_IMAGE="$HOLDER" \
ECF_GATE_DNS_PROBE_NAME=probe.ecf.internal ECF_GATE_DNS_PROBE_EXPECT_A=198.51.100.10 \
ECF_STORAGE_DIR="$RUN_ROOT/shared-storage" \
ECF_WORK_DIR="$RUN_ROOT/agent-a-work" \
ECF_AGENT_ID=q03-agent-a ECF_ROLE=pool ECF_LEASE_ID=q03-node-a ECF_EPOCH=1 \
ECF_RUNTIME_BACKEND=docker ECF_HEARTBEAT_INTERVAL_SECONDS=1 \
  node "$RUNX/packages/node-agent/src/main.ts" > "$RUN_ROOT/agent-a.log" 2>&1 &
echo $! > "$RUN_ROOT/agent-a.pid"
sleep 8
log "agent A up (pid $(cat "$RUN_ROOT/agent-a.pid"))"

mkdir -p "$RUN_ROOT/creds"
# fresh admin state per bring-up (a stale DB makes bootstrap+seedUsers violate
# UNIQUE — the INT001 harness precedent)
rm -f "$RUN_ROOT/creds/admin-a.sqlite" "$RUN_ROOT/creds/admin-a.sqlite-wal" "$RUN_ROOT/creds/admin-a.sqlite-shm" \
      "$RUN_ROOT/creds/admin-w.sqlite" "$RUN_ROOT/creds/admin-w.sqlite-wal" "$RUN_ROOT/creds/admin-w.sqlite-shm"
ECF_ADMIN_BOOTSTRAP_PASSWORD="$BOOTSTRAP_PW" \
Q03_RUNX="$RUNX" Q03_CP_URL="$CPURL" Q03_CREDS_DIR="$RUN_ROOT/creds" Q03_TENANT="$TENANT" \
Q03_ADMIN_TOKEN="$ADMIN_TOKEN" Q03_ASSERTION_SECRET="$ASSERTION_SECRET" \
Q03_ADMIN_DB="$RUN_ROOT/creds/admin-a.sqlite" Q03_ADMIN_SUFFIX=a \
  node "$HARNESS/lib/admin-entry.mjs" > "$RUN_ROOT/admin-a.json" 2> "$RUN_ROOT/admin-a.err" &
echo $! > "$RUN_ROOT/admin-a.pid"
for i in $(seq 1 150); do [ -s "$RUN_ROOT/admin-a.json" ] && break; sleep 0.5; done
[ -s "$RUN_ROOT/admin-a.json" ] || { cat "$RUN_ROOT/admin-a.err" >&2; log "FATAL: admin did not come up"; exit 9; }
ADMINURL="$(tail -1 "$RUN_ROOT/admin-a.json" | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{const j=JSON.parse(s);console.log(j.url)})")"
log "admin up: $ADMINURL"

ECF_ADMIN_BOOTSTRAP_PASSWORD="$BOOTSTRAP_PW" \
Q03_RUNX="$RUNX" Q03_CP_URL="$CPURL" Q03_CREDS_DIR="$RUN_ROOT/creds" Q03_TENANT="$TENANT" \
Q03_ADMIN_TOKEN="$ADMIN_TOKEN" Q03_ASSERTION_SECRET="$ASSERTION_SECRET" \
Q03_WRONG_SECRET=1 Q03_WRONG_SECRET_VALUE="$WRONG_SECRET" \
Q03_ADMIN_DB="$RUN_ROOT/creds/admin-w.sqlite" Q03_ADMIN_SUFFIX=w \
  node "$HARNESS/lib/admin-entry.mjs" > "$RUN_ROOT/admin-w.json" 2> "$RUN_ROOT/admin-w.err" &
echo $! > "$RUN_ROOT/admin-w.pid"
for i in $(seq 1 150); do [ -s "$RUN_ROOT/admin-w.json" ] && break; sleep 0.5; done
[ -s "$RUN_ROOT/admin-w.json" ] || { cat "$RUN_ROOT/admin-w.err" >&2; log "FATAL: wrong-secret admin did not come up"; exit 9; }
ADMIN2URL="$(tail -1 "$RUN_ROOT/admin-w.json" | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{const j=JSON.parse(s);console.log(j.url)})")"
log "wrong-secret admin up: $ADMIN2URL"

# ---------------- 4. journey driver ----------------
log "journey driver starting"
Q03_RUNX="$RUNX" Q03_RUN="$EV" Q03_CREDS="$RUN_ROOT/creds" \
Q03_CP_URL="$CPURL" Q03_CP_TMP="$CPTMP" Q03_ADMIN_URL="$ADMINURL" Q03_ADMIN2_URL="$ADMIN2URL" \
Q03_ADMIN_TOKEN="$ADMIN_TOKEN" Q03_ASSERTION_SECRET="$ASSERTION_SECRET" Q03_AGENT_SECRET="$AGENT_SECRET" \
Q03_TENANT="$TENANT" Q03_REGISTRY="http://127.0.0.1:5000" Q03_REGISTRY_CONTAINER="$REGISTRY_NAME" \
Q03_RUN_ROOT="$RUN_ROOT" Q03_HOLDER="$HOLDER" Q03_BASE_IMAGE="$BASE_IMAGE" \
Q03_AGENT_PIDFILE="$RUN_ROOT/agent-a.pid" Q03_AGENT_B_PIDFILE="$RUN_ROOT/agent-b.pid" \
Q03_AGENT_TOKEN_FILE="$RUN_ROOT/agent-token-a.txt" \
Q03_EGRESS_PROBE_URL="http://$(cat "$RUN_ROOT/eth0-ip.txt"):8099/" \
Q03_SEED_PREBUILT="${Q03_SEED_PREBUILT:-0}" Q03_BASE_REPO="$BASE_REPO" Q03_BASE_DIGEST="$BASE_DIGEST" Q03_BASE_MEDIA="$BASE_MEDIA" \
  node "$HARNESS/drivers/${Q03_DRIVER:-q03-drive.mjs}" 2>&1 | tee "$EV/${Q03_DRIVE_LOG:-03-drive.log}"
DRIVE_RC="${PIPESTATUS[0]}"
log "journey driver rc=$DRIVE_RC"

# ---------------- 5. postmortem ----------------
log "postmortem"
kill "$(cat "$RUN_ROOT/agent-b.pid" 2>/dev/null)" 2>/dev/null || true
kill "$CPPID" "$(cat "$RUN_ROOT/admin-a.pid")" "$(cat "$RUN_ROOT/admin-w.pid")" 2>/dev/null || true
sleep 3
kill -9 "$CPPID" 2>/dev/null || true

cp "$RUN_ROOT/agent-a.log" "$EV/raw/agent-a.log" 2>/dev/null || true
cp "$CPTMP/config.json" "$EV/raw/cp-config-redacted.json" 2>/dev/null || true
node -e "
const fs=require('fs');
try{const c=JSON.parse(fs.readFileSync('$RUN_ROOT/config.json','utf8'));
for(const k of Object.keys(c.auths??{})){} 
fs.writeFileSync('$EV/raw/docker-config-redacted.json', JSON.stringify({auths:Object.fromEntries(Object.keys(c.auths??{}).map(h=>[h,{auth:'<redacted-basic-credential>'}]))},null,2)+'\n');}catch(e){console.error(e.message)}
" 2>/dev/null || true

node - "$CPTMP/cp.sqlite" > "$EV/04-sqlite-forensics.json" 2>&1 <<'EOF'
const dbPath = process.argv[2];
const { DatabaseSync } = require("node:sqlite");
const db = new DatabaseSync(dbPath, { readOnly: false });
const q = (sql) => { try { return db.prepare(sql).all(); } catch (e) { return [{ error: e.message }]; } };
const out = {};
out.tables = q("select name from sqlite_master where type='table' order by name").map((r) => r.name);
out.jobs = q("select id, tenant, state, idempotency_key, attempt, lease_id, created_at, started_at, finished_at from jobs order by created_at");
out.job_revision_bindings = q("select * from job_revision_bindings order by created_at");
out.runtime_consumer_references = q("select * from runtime_consumer_references");
out.runtime_revisions = q("select revision_id, tenant, state, repository, manifest_digest, platform, created_at from runtime_revisions");
out.build_operations = q("select operation_id, tenant, state, error from runtime_build_operations order by rowid");
out.assignments = q("select * from assignments order by rowid");
out.enforcement_bindings = q("select job_id, lease_id, epoch, policy_revision, status, last_reason from enforcement_bindings order by rowid");
out.leases = q("select * from leases");
out.pool_nodes = q("select * from pool_nodes");
out.agent_rows = q("select * from agents");
out.counts = {
  jobs: out.jobs.length,
  job_revision_bindings: out.job_revision_bindings.length,
  runtime_consumer_references: out.runtime_consumer_references.length,
  ready_revisions: out.runtime_revisions.filter((r) => r.state === "READY").length,
};
console.log(JSON.stringify(out, null, 2));
EOF

{
  echo "== Q03 postmortem =="
  echo "-- worker A log tail --"; tail -25 "$RUN_ROOT/agent-a.log" 2>/dev/null
  echo "-- worker B log tail --"; tail -25 "$RUN_ROOT/agent-b.log" 2>/dev/null || echo "(no worker B log)"
  echo "-- registry catalog --"; curl -s "http://127.0.0.1:5000/v2/_catalog"
  echo
  echo "-- holder RepoDigests (independent digest identity observation) --"
  docker image inspect "$HOLDER" --format '{{json .RepoDigests}}' 2>/dev/null
  echo "-- managed lane containers after the run (expect none) --"
  docker ps -a --filter "label=ecf.net001.managed" --format "{{.Names}} {{.Status}}" | head -5
  echo "(end)"
} > "$EV/05-postmortem.txt" 2>&1

{
  echo "== host identity =="
  cat "$EV/01-preflight.txt"
  echo "registry image: $(docker inspect --format '{{.Config.Image}} {{.Image}}' "$REGISTRY_NAME" 2>/dev/null)"
  echo "builder: $(docker buildx inspect "$BUILDER_NAME" 2>/dev/null | head -3 | tr '\n' ' ')"
} > "$EV/host.txt" 2>&1

# ---------------- 6. teardown ----------------
docker rm -f "$REGISTRY_NAME" "$REGISTRY_AUTH_NAME" >/dev/null 2>&1 || true
kill "$(cat "$RUN_ROOT/probe.pid" 2>/dev/null)" 2>/dev/null || true
DOCKER_CONFIG="$RUN_ROOT" docker buildx rm "$BUILDER_NAME" >/dev/null 2>&1 || true
ip addr del ${DNS_IP}/32 dev lo 2>/dev/null || true
kill "$(cat "$RUN_ROOT/dns.pid" 2>/dev/null)" 2>/dev/null || true
{
  echo "== teardown $(date -u +%Y-%m-%dT%H:%M:%SZ) =="
  echo "registry containers left: $(docker ps -a --filter "name=$REGISTRY_NAME" -q | wc -l) (expect 0)"
  echo "builders left: $(docker buildx ls 2>/dev/null | grep -c "$BUILDER_NAME") (expect 0)"
  echo "managed lane containers left: $(docker ps -a --filter "label=ecf.net001.managed" -q | wc -l) (expect 0)"
} > "$EV/06-teardown.txt" 2>&1

printf 'RT002_RC=%s\nDRIVE_RC=%s\n' "$RT002_RC" "$DRIVE_RC" | tee "$EV/run-result.txt"
log "Q03 run complete (rt002=$RT002_RC drive=$DRIVE_RC)"
[ "$RT002_RC" = "0" ] && [ "$DRIVE_RC" = "0" ]
