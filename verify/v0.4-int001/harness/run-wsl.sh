#!/usr/bin/env bash
# INT001 harness — WSL family orchestrator (P1 CJ + P2 reuse on the assembled
# multi-process stack). Runs INSIDE WSL Ubuntu as root. Subcommands:
#   preflight <evdir>        DC-TU-1 tuple preflight (fails closed, artifacts 08-*)
#   up <cj|p2> <evdir>       ONE-INVOCATION journey: bring the stack up (cj:
#                            admin 48080, p2: admin 48081), write stack.json +
#                            the sanitized stack-ready.json marker, run the API
#                            drivers (cj: cj-drive s1-s13 THEN neg-wsl-drive
#                            N1/N2/N3/N4/N5/N6/N9 on the CJ revision), hold a
#                            marker-handshake window for the Windows browser
#                            legs (ui-done.marker), then postmortem + teardown.
#                            WSL sessions die with their client, so the
#                            journey NEVER spans sessions (compg run-p3.sh
#                            precedent).
# R2 note (v0.4-INT001-B1-R2): the pool-agent lease binding now follows the
# compg/compg2 proven topology (ECF_LEASE_ID = the registered node id and the
# signed token carries the same lease) — allocation ownership
# (agentOwnsAllocation) binds the fixed-pool node to the polling agent. At the
# R1 base the prepare intent was never queued so the empty lease never
# mattered; at the #226 head it is load-bearing (class (a) harness fix).
#   postmortem <evdir>       capture agent logs / docker evidence / sqlite facts
#   down <evdir>             teardown everything, write teardown record
# Topology reuse: verify/v0.4-compg/run-20261006-b1/harness/run-p3.sh (the
# prior successful production-run transcript named by the bound pack).
set -u
PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
export PATH
RUNX="${INT001_WSL_RUNX:-/root/int001-run/runx}"
HARNESS="$(cd "$(dirname "$0")" && pwd)"
RUN_ROOT="${INT001_WSL_RUN_ROOT:-/root/int001-run}"
HOLDER="busybox@sha256:bdf57e528e45e4433820e045b29b4597825a1c9e38353532d90a01445013f82e"
DNS_IP="10.220.53.1"
REGISTRY_NAME="int001-registry"
BUILDER_NAME="int001-builder"
[ -f "$RUN_ROOT/env.sh" ] && . "$RUN_ROOT/env.sh" || true

log() { printf '[%s] %s\n' "$(date -u +%H:%M:%S)" "$*"; }

ensure_registry() {
  if docker rm -f "$REGISTRY_NAME" >/dev/null 2>&1; then log "removed stale registry"; fi
  docker image inspect registry:2 >/dev/null 2>&1 || docker pull registry:2 >/dev/null 2>&1 || return 1
  docker run -d --name "$REGISTRY_NAME" -p 127.0.0.1:5000:5000 registry:2 >/dev/null
  for i in $(seq 1 20); do curl -s http://127.0.0.1:5000/v2/ >/dev/null && return 0; sleep 0.5; done
  return 1
}

ensure_builder() {
  # DOCKER CONFIG layout: buildx receives DOCKER_CONFIG=dirname(credentials_ref)
  # (credentials.ts dockerConfigEnv) and looks up its INSTANCE REGISTRATION
  # under $DOCKER_CONFIG/buildx — the builder must be created with the SAME
  # DOCKER_CONFIG the CP's buildx invocation uses (harness fix, class (a):
  # the first run failed with `no builder "int001-builder" found`).
  mkdir -p "$RUN_ROOT"
  printf '{"auths":{"127.0.0.1:5000":{"auth":"%s"}}}' "$(printf 'int001:x' | base64 -w0)" > "$RUN_ROOT/config.json"
  cat > "$RUN_ROOT/buildkitd.toml" <<'EOF'
[registry."127.0.0.1:5000"]
  http = true
EOF
  DOCKER_CONFIG="$RUN_ROOT" docker buildx rm "$BUILDER_NAME" >/dev/null 2>&1 || true
  DOCKER_CONFIG="$RUN_ROOT" docker buildx create --name "$BUILDER_NAME" --driver docker-container --driver-opt network=host --config "$RUN_ROOT/buildkitd.toml" >/dev/null || return 1
  DOCKER_CONFIG="$RUN_ROOT" docker buildx inspect --bootstrap "$BUILDER_NAME" >/dev/null 2>&1 || return 1
}

push_base_image() { # -> echoes digest
  docker image inspect "$HOLDER" >/dev/null 2>&1 || docker pull "$HOLDER" >/dev/null 2>&1 || return 1
  docker tag "$HOLDER" 127.0.0.1:5000/int001/base >/dev/null
  docker push 127.0.0.1:5000/int001/base 2>&1 | grep -o 'sha256:[0-9a-f]\{64\}' | tail -1
}

converge_host() {
  # E3-2 host provisioning (INT001-FAIL-5): sysctl ip_forward + nft
  # MASQUERADE for the 10.221.0.0/16 job prefix — converged by the HARNESS,
  # never by patching main().
  sysctl -qw net.ipv4.ip_forward=1 || return 1
  if ! nft list chain ip nat POSTROUTING 2>/dev/null | grep -q 10.221.0.0/16; then
    nft add rule ip nat POSTROUTING ip saddr 10.221.0.0/16 oifname "eth0" masquerade 2>/dev/null || \
    nft add table ip nat >/dev/null 2>&1; nft add chain ip nat POSTROUTING '{ type nat hook postrouting priority 100 ; }' >/dev/null 2>&1; \
    nft add rule ip nat POSTROUTING ip saddr 10.221.0.0/16 oifname "eth0" masquerade || return 1
  fi
  ip addr add ${DNS_IP}/32 dev lo 2>/dev/null || true
  return 0
}

case "${1:-}" in
preflight)
  EV="$2"; mkdir -p "$EV"
  {
    echo "== INT001 DC-TU-1 tuple preflight (WSL side) =="
    echo "date: $(date -u +%Y-%m-%dT%H:%M:%SZ)"
    echo "kernel: $(uname -srvm)"
    echo "id: uid=$(id -u)"
    echo "node: $(node --version 2>&1) at $(command -v node)"
    echo "docker: $(docker version --format '{{.Server.Version}}' 2>&1)"
    echo "buildx: $(docker buildx version 2>&1)"
    for t in nft ip dig nsenter; do printf '%s: %s\n' "$t" "$(command -v $t || echo MISSING)"; done
    echo "holder: $(docker image inspect $HOLDER >/dev/null 2>&1 && echo present || echo MISSING)"
  } > "$EV/08-tuple-preflight.txt" 2>&1
  # host convergence
  if converge_host; then echo "host-converge: OK (ip_forward=$(sysctl -n net.ipv4.ip_forward); nft=$(nft list chain ip nat POSTROUTING 2>/dev/null | grep -c 10.221.0.0/16) masquerade rule(s); lo ${DNS_IP}/32=$(ip addr show lo | grep -c ${DNS_IP}/32))" >> "$EV/08-tuple-preflight.txt"; else echo "host-converge: FAILED" >> "$EV/08-tuple-preflight.txt"; exit 4; fi
  # registry reachability
  if ensure_registry; then
    DIGEST="$(push_base_image)"
    if [ -n "${DIGEST:-}" ]; then
      echo "registry: OK (throwaway registry:2 on 127.0.0.1:5000; base pushed digest ${DIGEST})" >> "$EV/08-tuple-preflight.txt"
      printf '%s' "$DIGEST" > "$RUN_ROOT/base-digest.txt"
    else echo "registry: push FAILED" >> "$EV/08-tuple-preflight.txt"; exit 5; fi
  else echo "registry: FAILED" >> "$EV/08-tuple-prefight.txt"; exit 5; fi
  if ensure_builder; then echo "builder: OK (docker-container $BUILDER_NAME + buildkitd http registry config)" >> "$EV/08-tuple-preflight.txt"; else echo "builder: FAILED" >> "$EV/08-tuple-preflight.txt"; exit 6; fi
  # DNS fixture probe
  node "$HARNESS/lib/dns-fixture.mjs" > "$RUN_ROOT/dns-boot.log" 2>&1 &
  echo "$!" > "$RUN_ROOT/dns.pid"
  sleep 1
  if dig +short +time=2 +tries=1 @"$DNS_IP" probe.ecf.internal A 2>/dev/null | grep -q 198.51.100.10; then
    echo "dns-fixture: OK ($DNS_IP:53 answers probe.ecf.internal -> 198.51.100.10)" >> "$EV/08-tuple-preflight.txt"
  else echo "dns-fixture: FAILED" >> "$EV/08-tuple-preflight.txt"; exit 7; fi
  kill "$(cat "$RUN_ROOT/dns.pid")" 2>/dev/null || true
  cp "$EV/08-tuple-preflight.txt" /dev/stdout
  ;;

up)
  MODE="$2"; EV="$3"
  ADMIN_PORT="$([ "$MODE" = cj ] && echo 48080 || echo 48081)"
  AGENT_ID="int001-agent-$MODE"; NODE_ID="int001-node-$MODE"
  [ -f "$RUN_ROOT/base-digest.txt" ] || { echo "base digest missing (run preflight first)" >&2; exit 3; }
  BASE_DIGEST="$(cat "$RUN_ROOT/base-digest.txt")"
  mkdir -p "$RUN_ROOT/$MODE"
  # defensive cleanup of any stale harness processes from a prior aborted run
  pkill -f "int001-builder/verify/v0.4-int001/harness/lib/" 2>/dev/null
  pkill -f "int001-run/runx/packages/node-agent/src/main.ts" 2>/dev/null
  fuser -k /tcp 2>/dev/null
  sleep 1
  converge_host || { echo "host converge failed" >&2; exit 4; }
  ensure_registry || { echo "registry failed" >&2; exit 5; }
  # the throwaway registry is recreated (fresh storage) per bring-up — repush the
  # base image and refresh the digest the Dockerfiles pin (class (a) fix: the
  # third run failed FROM ...@sha256: not found after a teardown destroyed the
  # previous registry instance's storage).
  NEW_BASE_DIGEST="$(push_base_image)" || { echo "base image push failed" >&2; exit 5; }
  printf '%s' "$NEW_BASE_DIGEST" > "$RUN_ROOT/base-digest.txt"
  node "$HARNESS/lib/dns-fixture.mjs" > "$RUN_ROOT/$MODE/dns.log" 2>&1 &
  echo "$!" > "$RUN_ROOT/$MODE/dns.pid"
  sleep 1
  # revision digest for p2 = the pushed base digest (the holder-derived image)
  MEDIA="$(curl -s -o /dev/null -D - -H 'Accept: application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json' http://127.0.0.1:5000/v2/int001/base/manifests/$BASE_DIGEST | tr -d '\r' | grep -i '^content-type:' | cut -d' ' -f2 | cut -d';' -f1)"
  INT001_ROOT="$RUNX" INT001_RUN_ROOT="$RUN_ROOT/$MODE" INT001_STACK_MODE="$MODE" \
  INT001_AGENT_SECRET="int001-agent-secret-$MODE" INT001_ADMIN_TOKEN="int001-admin-token-$MODE" \
  INT001_ASSERTION_SECRET="int001-assertion-secret-value-$MODE" \
  INT001_REGISTRY="http://127.0.0.1:5000" INT001_NAMESPACE="int001" INT001_DOCKER_CONFIG="$RUN_ROOT/config.json" \
  INT001_REVISION_DIGEST="$BASE_DIGEST" INT001_REVISION_MEDIA="$MEDIA" \
    node "$HARNESS/lib/stack-wsl.mjs" > "$RUN_ROOT/$MODE/cp.json" 2> "$RUN_ROOT/$MODE/cp.err" &
  echo "$!" > "$RUN_ROOT/$MODE/cp.pid"
  for i in $(seq 1 60); do [ -s "$RUN_ROOT/$MODE/cp.json" ] && break; sleep 0.5; done
  [ -s "$RUN_ROOT/$MODE/cp.json" ] || { cat "$RUN_ROOT/$MODE/cp.err" >&2; exit 8; }
  CPURL=$(tail -1 "$RUN_ROOT/$MODE/cp.json" | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>console.log(JSON.parse(s).url))")
  # pool node + agent token (compg pattern; R2: the token lease binds the node
  # so allocation ownership matches the polling agent)
  TOKEN=$(node -e "import('$RUNX/packages/contracts/src/index.ts').then(m=>console.log(m.signAgentToken({agent_id:'$AGENT_ID',lease_id:'$NODE_ID',epoch:1},'int001-agent-secret-$MODE')))")
  curl -s -X POST "$CPURL/v1/pool/nodes" -H "authorization: Bearer int001-admin-token-$MODE" -H "content-type: application/json" \
    -d "{\"node_id\":\"$NODE_ID\",\"name\":\"int001 $MODE node\",\"arch\":\"x86_64\",\"isolation\":\"trusted_pool\",\"cpu_total\":16,\"memory_gib_total\":16,\"region\":\"fake-east\"}" > "$RUN_ROOT/$MODE/pool-node.json"
  # R2: cpu_total 16 — the journey holds up to ~8 concurrent environments on
  # the single fixed-pool node (CJ + UI + N1..N9 setups) and the #3-routed
  # releases cannot free capacity mid-journey; 4 cpu exhausted the node at the
  # 5th create (allocations stuck at `intent`, ops ADMITTED forever).
  mkdir -p "$RUN_ROOT/$MODE/creds"
  # fresh admin state per bring-up (a stale DB makes bootstrap+seedUsers violate UNIQUE)
  rm -f "$RUN_ROOT/$MODE/admin.sqlite" "$RUN_ROOT/$MODE/admin.sqlite-wal" "$RUN_ROOT/$MODE/admin.sqlite-shm"
  printf '%s' "$TOKEN" > "$RUN_ROOT/$MODE/creds/agent-token.txt"
  chmod 600 "$RUN_ROOT/$MODE/creds/agent-token.txt"
  # admin (fixed port for the Windows relay) + ECF_ADMIN_BOOTSTRAP_PASSWORD via env only
  INT001_ROOT="$RUNX" INT001_CP_URL="$CPURL" INT001_CREDS_DIR="$RUN_ROOT/$MODE/creds" \
  INT001_ADMIN_PORT="$ADMIN_PORT" INT001_ADMIN_DB="$RUN_ROOT/$MODE/admin.sqlite" \
  ECF_ADMIN_BOOTSTRAP_PASSWORD="int001-bootstrap-$MODE-$(tr -dc a-z0-9 </dev/urandom | head -c 8)" \
  ECF_APPLICATION_ASSERTION_SECRET="int001-assertion-secret-value-$MODE" \
    node "$HARNESS/lib/admin-entry.mjs" > "$RUN_ROOT/$MODE/admin.json" 2> "$RUN_ROOT/$MODE/admin.err" &
  echo "$!" > "$RUN_ROOT/$MODE/admin.pid"
  for i in $(seq 1 60); do [ -s "$RUN_ROOT/$MODE/admin.json" ] && break; sleep 0.5; done
  [ -s "$RUN_ROOT/$MODE/admin.json" ] || { cat "$RUN_ROOT/$MODE/admin.err" >&2; exit 9; }
  ADMINURL=$(tail -1 "$RUN_ROOT/$MODE/admin.json" | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>console.log(JSON.parse(s).url))")
  # agent: the REAL entry, unmodified; env assembly per AGENT_ENV_MAP. R2:
  # ECF_LEASE_ID = the pool node id (the compg/compg2 proven topology; the
  # heartbeat leases the node + registers the agents row that
  # agentOwnsAllocation matches).
  ECF_CONTROL_PLANE_URL="$CPURL" ECF_AGENT_TOKEN="$TOKEN" \
  ECF_GATED_OCI_HOLDER_IMAGE="$HOLDER" \
  ECF_GATE_DNS_PROBE_NAME=probe.ecf.internal ECF_GATE_DNS_PROBE_EXPECT_A=198.51.100.10 \
  ECF_CHECKPOINT_STORAGE_DIR="$RUN_ROOT/$MODE/checkpoint-storage" \
  ECF_STORAGE_DIR="$RUN_ROOT/$MODE/shared-storage" \
  ECF_WORK_DIR="$RUN_ROOT/$MODE/agent-work" \
  ECF_AGENT_ID="$AGENT_ID" ECF_ROLE=pool ECF_LEASE_ID="$NODE_ID" ECF_EPOCH=1 ECF_RUNTIME_BACKEND=process \
    node "$RUNX/packages/node-agent/src/main.ts" > "$RUN_ROOT/$MODE/agent.log" 2>&1 &
  echo "$!" > "$RUN_ROOT/$MODE/agent.pid"
  sleep 8
  # stack.json (WSL-only, contains the admin token; NEVER committed) + the
  # sanitized stack-ready marker for the Windows browser legs.
  ADMINURL=$(node -e "
    const fs = require('fs');
    const lines = fs.readFileSync('$RUN_ROOT/$MODE/admin.json','utf8').trim().split('\n').filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i--) {
      try { const j = JSON.parse(lines[i]); if (j.role === 'admin' && j.url) { console.log(j.url); process.exit(0); } } catch {}
    }
    process.exit(1);
  ") || { echo "admin url extraction failed" >&2; exit 9; }
  node -e "
    const fs = require('fs');
    const last = (p) => { const l = fs.readFileSync(p,'utf8').trim().split('\n').filter(Boolean); for (let i=l.length-1;i>=0;i--){ try { const j=JSON.parse(l[i]); if (j.role) return j; } catch {} } return null; };
    const cp = last('$RUN_ROOT/$MODE/cp.json');
    const stack = {
      mode: '$MODE', startedAt: new Date().toISOString(),
      cp: { url: '$CPURL', adminToken: 'int001-admin-token-$MODE', pid: $(cat "$RUN_ROOT/$MODE/cp.pid"), seeded: cp.seeded ?? null, capabilities: cp.capabilities, dbTmp: cp.tmp },
      admin: { url: '$ADMINURL', pid: $(cat "$RUN_ROOT/$MODE/admin.pid"), hostPort: $ADMIN_PORT },
      agent: { agent_id: '$AGENT_ID', node_id: '$NODE_ID', incarnation_id: 'env-inc-agent-a-$MODE', pid: $(cat "$RUN_ROOT/$MODE/agent.pid") },
      registry: { url: 'http://127.0.0.1:5000', host: '127.0.0.1:5000', namespace: 'int001' },
      baseImage: '127.0.0.1:5000/int001/base@' + fs.readFileSync('$RUN_ROOT/base-digest.txt','utf8').trim(),
      tuple: { kernel: '$(uname -r)', docker: '$(docker version --format "{{.Server.Version}}")', buildx: '$(docker buildx version | awk "{print \$2}")' },
    };
    fs.writeFileSync('$RUN_ROOT/$MODE/stack.json', JSON.stringify(stack, null, 2));
    // sanitized marker for the Windows side (urls + ui context only; no secrets)
    const uiCtxDir = '/tmp/int001-ui-ctx';
    fs.mkdirSync(uiCtxDir, { recursive: true });
    fs.writeFileSync(uiCtxDir + '/Dockerfile', 'FROM ' + stack.baseImage + '\nRUN echo int001-ui > /int001-ui-marker\n');
    const { execFileSync } = require('child_process');
    const tar = execFileSync('tar', ['-C', uiCtxDir, '-cf', '-', 'Dockerfile']);
    fs.writeFileSync('$EV/stack-ready.json', JSON.stringify({
      mode: '$MODE', adminPort: $ADMIN_PORT, adminUrl: '$ADMINURL',
      baseImage: stack.baseImage, uiContextB64: tar.toString('base64'),
      stackStartedAt: stack.startedAt,
    }, null, 2));
    console.log(JSON.stringify({ role: 'stack-up', mode: '$MODE', cp: stack.cp.url, admin: stack.admin.url, agent_pid: stack.agent.pid, capabilities: cp.capabilities }));
  "
  INCARNATION_LINE=$(grep -o 'env-inc-[a-z0-9-]*' "$RUN_ROOT/$MODE/agent.log" | head -1)
  [ -n "$INCARNATION_LINE" ] && sed -i "s/env-inc-agent-a-$MODE/$INCARNATION_LINE/" "$RUN_ROOT/$MODE/stack.json"
  # ---- single-invocation journey (WSL sessions die with their client; the
  # compg run-p3.sh precedent does everything in ONE invocation). Phase order:
  # API driver -> marker handshake window for the Windows browser legs ->
  # postmortem -> teardown. The Windows orchestrator polls stack-ready.json,
  # runs the relay + playwright specs, then writes ui-done.marker.
  log "stack up (mode=$MODE); running journey phases"
  # clear any stale browser markers NOW (before the drivers): the browser legs
  # may finish BEFORE the API drivers (their marker is valid whenever written —
  # wiping it after the drivers would hang the window on a fast browser run).
  rm -f "$EV/ui-done.marker" "$EV/ui-failed.marker"
  if [ "$MODE" = cj ]; then
    INT001_ROOT="$RUNX" INT001_STACK="$RUN_ROOT/cj/stack.json" INT001_RUN="$EV" INT001_CREDS="$RUN_ROOT/cj/creds" \
    INT001_RUN_ROOT="$RUN_ROOT" INT001_NODE_ID="$NODE_ID" INT001_CP_URL="$CPURL" \
    INT001_AGENT_SECRET="int001-agent-secret-$MODE" INT001_HOLDER="$HOLDER" \
    INT001_CHECKPOINT_ROOT="$RUN_ROOT/cj/checkpoint-storage" \
    INT001_BASE_IMAGE="$(node -e "console.log(JSON.parse(require('fs').readFileSync('$RUN_ROOT/cj/stack.json','utf8')).baseImage)")" \
      node "$HARNESS/drivers/cj-drive.mjs" | tee "$EV/11-cj-drive.txt"
    CJ_RC="${PIPESTATUS[0]}"
    # N1/N2/N3/N4/N5/N6/N9 on the SAME stack (the CJ revision, worker B alive
    # after the s11 swap; the run directory carries both drivers' rows).
    INT001_ROOT="$RUNX" INT001_STACK="$RUN_ROOT/cj/stack.json" INT001_RUN="$EV" INT001_CREDS="$RUN_ROOT/cj/creds" \
    INT001_RUN_ROOT="$RUN_ROOT" INT001_NODE_ID="$NODE_ID" INT001_CP_URL="$CPURL" \
    INT001_AGENT_SECRET="int001-agent-secret-$MODE" INT001_HOLDER="$HOLDER" \
    INT001_CHECKPOINT_ROOT="$RUN_ROOT/cj/checkpoint-storage" \
      node "$HARNESS/drivers/neg-wsl-drive.mjs" | tee "$EV/11-neg-wsl-drive.txt"
    NEG_RC="${PIPESTATUS[0]}"
    DRIVE_RC="$CJ_RC/$NEG_RC"
    # R3 class (a) scheduling: signal the Windows browser legs to start only
    # AFTER the API drivers finish — the diagnostic run found the node
    # runner's capture/restore busy flag is runner-wide (routed defect #5),
    # so concurrent journeys' commands collided with the negatives'
    # release-internal captures (typed NOT_QUIESCENT refusals unrelated to
    # the scenarios under test). The browser journey is sequenced behind the
    # API journeys; defect #5 stays recorded with the diagnostic evidence.
    date -u +%Y-%m-%dT%H:%M:%SZ > "$EV/api-drivers-done.marker"
  else
    ( for i in $(seq 1 120); do docker ps -a --filter "label=ecf.net001.managed" --format "{{.Names}} {{.Status}}" >> "$RUN_ROOT/p2/docker-live.txt" 2>&1; sleep 1; done ) &
    CAP=$!
    INT001_ROOT="$RUNX" INT001_STACK="$RUN_ROOT/p2/stack.json" INT001_RUN="$EV" INT001_CREDS="$RUN_ROOT/p2/creds" \
      node "$HARNESS/drivers/reuse-drive.mjs" | tee "$EV/11-p2-drive.txt"
    DRIVE_RC="${PIPESTATUS[0]}"
    kill "$CAP" 2>/dev/null || true
  fi
  if [ "$MODE" = cj ]; then
    UI_WINDOW="${INT001_UI_WINDOW:-900}"
    log "waiting up to ${UI_WINDOW}s for the Windows browser legs (ui-done.marker)"
    WAITED=0
    while [ $WAITED -lt "$UI_WINDOW" ]; do
      [ -f "$EV/ui-done.marker" ] && { log "browser legs done"; break; }
      [ -f "$EV/ui-failed.marker" ] && { log "browser legs FAILED (marker)"; break; }
      sleep 5; WAITED=$((WAITED + 5))
    done
  fi
  EV="$EV" MODE="$MODE" bash "$0" postmortem "$EV" "$MODE" >/dev/null 2>&1 || true
  EV="$EV" bash "$0" down "$EV" "$MODE" >/dev/null 2>&1 || true
  log "journey complete (mode=$MODE, drive rc=$DRIVE_RC)"
  ;;

postmortem)
  EV="$2"; MODE="${3:-cj}"
  {
    echo "== postmortem captures (mode=$MODE) =="
    echo "-- agent log tail (POST-submit; retry fix 4) --"
    tail -40 "$RUN_ROOT/$MODE/agent.log" 2>/dev/null
    echo "-- worker B (replacement) log tail (R3 s11 spawn) --"
    tail -20 "$RUN_ROOT/$MODE/agent-b.log" 2>/dev/null || echo "(no agent-b.log — worker B not spawned)"
    echo "-- agent capability-disabled lines (expect 0 with ECF_CHECKPOINT_STORAGE_DIR set) --"
    grep -c "capability disabled" "$RUN_ROOT/$MODE/agent.log" 2>/dev/null || true
    echo "-- docker lane containers (filter label=ecf.net001.managed; retry fix 5) --"
    sort -u "$RUN_ROOT/$MODE/docker-live.txt" 2>/dev/null | head -8
    echo "-- final docker filter (post-run; expect empty) --"
    docker ps -a --filter "label=ecf.net001.managed" --format "{{.Names}} {{.Status}}" | head -5
    echo "-- holder image RepoDigests (K2 independent observation) --"
    docker image inspect "$HOLDER" --format '{{json .RepoDigests}}' 2>/dev/null
    echo "-- base image in local registry --"
    curl -s "http://127.0.0.1:5000/v2/int001/base/manifests/$(cat "$RUN_ROOT/base-digest.txt")" -H 'Accept: application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json' -o /dev/null -w 'registry GET status=%{http_code}\n'
    echo "-- CP capability/warning inventory --"
    cat "$RUN_ROOT/$MODE/cp.json" 2>/dev/null | head -2
    echo "-- sqlite facts (if sqlite3 present) --"
    if command -v sqlite3 >/dev/null; then
      CPDB=$(node -e "console.log(JSON.parse(require('fs').readFileSync('$RUN_ROOT/$MODE/stack.json','utf8')).cp.dbTmp + '/cp.sqlite')")
      echo "cp db: $CPDB"
      sqlite3 "$CPDB" "select name from sqlite_master where type='table' order by name;" 2>/dev/null | head -40
      echo "-- runtime_revisions rows --"; sqlite3 -header "$CPDB" "select revision_id,tenant,state,manifest_digest from runtime_revisions;" 2>/dev/null
      echo "-- build operations --"; sqlite3 -header "$CPDB" "select operation_id,state,request_id from build_operations;" 2>/dev/null || sqlite3 -header "$CPDB" "select name from sqlite_master where name like '%build%';" 2>/dev/null
      echo "-- environments rows --"; sqlite3 -header "$CPDB" "select env_id,tenant,state,generation,current_owner_id,active_operation_id from environments;" 2>/dev/null
      echo "-- allocations --"; sqlite3 -header "$CPDB" "select allocation_id,consumer_id,state,node_id from allocations;" 2>/dev/null
      echo "-- environment operations (R2) --"; sqlite3 -header "$CPDB" "select op_id,env_id,kind,phase,expected_generation from environment_operations order by created_at;" 2>/dev/null
      echo "-- checkpoints x op kind (R2) --"; sqlite3 -header "$CPDB" "select c.checkpoint_id, c.env_id, c.checkpoint_revision, o.kind as op_kind, o.phase as op_phase from checkpoints c join environment_operations o on o.op_id = c.op_id order by c.committed_at;" 2>/dev/null
      echo "-- executions (R2) --"; sqlite3 -header "$CPDB" "select execution_id,env_id,generation,status from environment_executions order by created_at;" 2>/dev/null
      echo "-- runtime owners (R2) --"; sqlite3 -header "$CPDB" "select owner_id,env_id,generation,agent_incarnation_id,node_id from environment_runtime_owners order by created_at;" 2>/dev/null
    else echo "sqlite3 not present"; fi
  } > "$EV/09-postmortem-$MODE.txt" 2>&1
  cp "$EV/09-postmortem-$MODE.txt" /dev/stdout
  ;;

down)
  EV="$2"; MODE="${3:-}"
  for M in ${MODE:-cj p2}; do
    for pf in agent agent-b admin cp dns; do
      [ -f "$RUN_ROOT/$M/$pf.pid" ] && kill "$(cat "$RUN_ROOT/$M/$pf.pid")" 2>/dev/null
      rm -f "$RUN_ROOT/$M/$pf.pid"
    done
  done
  docker ps -a --filter "label=ecf.net001.managed" -q | xargs -r docker rm -f >/dev/null 2>&1
  docker rm -f "$REGISTRY_NAME" >/dev/null 2>&1
  docker buildx rm "$BUILDER_NAME" >/dev/null 2>&1
  ip addr del ${DNS_IP}/32 dev lo 2>/dev/null || true
  {
    echo "== teardown $(date -u +%Y-%m-%dT%H:%M:%SZ) =="
    echo "remaining ecf.net001.managed containers: $(docker ps -a --filter 'label=ecf.net001.managed' -q | wc -l)"
    echo "registry container: $(docker ps -a --filter "name=$REGISTRY_NAME" -q | wc -l) (expect 0)"
    echo "builders: $(docker buildx ls 2>/dev/null | grep -c int001) (expect 0)"
    echo "lo ${DNS_IP}/32: $(ip addr show lo | grep -c ${DNS_IP}/32) (expect 0)"
  } > "$EV/10-teardown.txt" 2>&1
  cp "$EV/10-teardown.txt" /dev/stdout
  ;;

*)
  echo "usage: run-wsl.sh preflight|up <cj|p2> <evdir>|postmortem|down" >&2
  exit 2
  ;;
esac
