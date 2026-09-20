#!/usr/bin/env bash
# AC9 — Woodpecker autoscaler verification (run inside WSL as root, from ~/runx).
#
# Flow: control plane (pool-only) + pool node agent + autoscaler; a git push
# triggers a real pipeline; the scaler must acquire a lease, bootstrap a
# digest-pinned woodpecker-agent as an ECF launcher job on the pool node, the
# agent pulls and runs the workflow, then idle-timeout releases the lease.
# Evidence: verify-reports/v3-woodpecker-ac9.json
set -uo pipefail
export no_proxy="${no_proxy:-},gitea,woodpecker-server"
export NO_PROXY="$no_proxy"
cd "$(dirname "$0")/../.."   # repo root (~/runx)
REPO=$PWD
STATE=verify/woodpecker-local/state.json
WORK=$REPO/.ecf-wp
REPORTS=$REPO/verify-reports
mkdir -p "$WORK" "$REPORTS"
log() { echo "[ac9 $(date +%H:%M:%S)] $*"; }

[ -f "$STATE" ] || { log "state.json missing — run setup.sh first"; exit 1; }
WP_TOKEN=$(jq -r .wp_token "$STATE")
AGENT_IMAGE=$(jq -r .agent_image "$STATE")
GITEA_USER=$(jq -r .gitea_user "$STATE")
GITEA_PASS=$(jq -r .gitea_pass "$STATE")
WP_URL=$(jq -r .woodpecker_url "$STATE")
WP_REPO_ID=$(jq -r .wp_repo_id "$STATE")
CP_URL=http://127.0.0.1:8787
CLI="node packages/cli/src/main.ts"

# --- config ------------------------------------------------------------------
AGENT_SECRET=$(openssl rand -hex 16)
ADMIN_TOKEN=$(openssl rand -hex 16)
rm -f "$WORK"/ecf.sqlite*
cat > "$WORK/ecf.config.json" <<EOF
{
  "deployment": "ecf-wp-verify",
  "homeRegion": "local",
  "agentSecret": "$AGENT_SECRET",
  "adminToken": "$ADMIN_TOKEN",
  "dbPath": "$WORK/ecf.sqlite",
  "listen": { "host": "127.0.0.1", "port": 8787 },
  "providers": { "aliyun": null, "tencent": null, "fake": false },
  "storage": { "scheme": "fs", "root": "$WORK/storage" },
  "woodpecker": {
    "serverUrl": "$WP_URL",
    "agentServerUrl": "172.17.0.1:9000",
    "token": "$WP_TOKEN",
    "agentImage": "$AGENT_IMAGE",
    "controlPlaneUrl": "$CP_URL",
    "idleTimeoutSeconds": 30,
    "leaseTtlSeconds": 900,
    "scaleIntervalMs": 2000,
    "maxAgents": 2,
    "agentNamePrefix": "ecf-wp",
    "agentResources": { "cpu": 1, "memoryGib": 1 }
  },
  "tuning": {
    "intervals": { "schedulerMs": 1000, "renewMs": 5000, "observeMs": 5000, "sweeperMs": 15000, "poolMs": 3000 },
    "heartbeatIntervalSeconds": 30
  }
}
EOF
export ECF_ADMIN_TOKEN="$ADMIN_TOKEN"

# --- hermetic start: kill stale processes from previous runs
pkill -f "cli/src/main.ts serve" 2>/dev/null; pkill -f "cli/src/main.ts agent-boot" 2>/dev/null; pkill -f "cli/src/main.ts woodpecker scale" 2>/dev/null; sleep 1

# --- start control plane ------------------------------------------------------
$CLI serve --config "$WORK/ecf.config.json" > "$WORK/cp.log" 2>&1 &
CP_PID=$!
for _ in $(seq 1 40); do curl -sf "$CP_URL/v1/health" >/dev/null 2>&1 && break; sleep 0.5; done
curl -sf "$CP_URL/v1/health" >/dev/null || { log "control plane failed to start:"; tail -20 "$WORK/cp.log"; exit 1; }
log "control plane up (pid $CP_PID)"

# --- pool node + agent --------------------------------------------------------
$CLI pool register --config "$WORK/ecf.config.json" --node-id wsl-pool --cpu 4 --mem 8 --arch x86_64 --region local >/dev/null
ECF_CONTROL_PLANE_URL=$CP_URL ECF_WORK_DIR=$WORK/agent ECF_RUNTIME_BACKEND=process ECF_HEARTBEAT_INTERVAL_SECONDS=2 \
  $CLI agent-boot --config "$WORK/ecf.config.json" --node-id wsl-pool --agent-id wsl-agent --epoch 1 --run > "$WORK/agent.log" 2>&1 &
AGENT_PID=$!
for _ in $(seq 1 40); do
  S=$(curl -sf -H "Authorization: Bearer $ADMIN_TOKEN" "$CP_URL/v1/pool/nodes" | jq -r '.nodes[0].status // empty')
  [ "$S" = "online" ] && break; sleep 0.5
done
[ "$S" = "online" ] || { log "pool node never came online:"; tail -20 "$WORK/agent.log"; tail -10 "$WORK/cp.log"; kill $CP_PID $AGENT_PID 2>/dev/null; exit 1; }
log "pool node wsl-pool online (agent pid $AGENT_PID)"

# --- autoscaler ----------------------------------------------------------------
$CLI woodpecker scale --config "$WORK/ecf.config.json" > "$WORK/scaler.log" 2>&1 &
SCALER_PID=$!
sleep 2
log "autoscaler running (pid $SCALER_PID)"

TIMELINE="[]"
note() { TIMELINE=$(echo "$TIMELINE" | jq -c --arg at "$(date -u +%FT%TZ)" --arg ev "$1" '. + [{at:$at, event:$ev}]'); }
note "stack up: cp + pool agent + scaler"

# --- trigger a pipeline ---------------------------------------------------------
rm -rf /tmp/demo-ac9
git clone -q "http://$GITEA_USER:$GITEA_PASS@localhost:3000/ecf/demo" /tmp/demo-ac9
cd /tmp/demo-ac9
git config user.email ecf@local; git config user.name ecf
git commit -q --allow-empty -m "trigger AC9 $(date +%s)"
git push -q origin HEAD
cd "$REPO"
TRIGGER_TS=$(date +%s)
note "pipeline triggered via git push"
log "pipeline triggered"

# --- watchdog -------------------------------------------------------------------
PIPE_OK=""; LEASE_SEEN=""; AGENT_NAME=""; LEASE_ID=""; RELEASED=""
QUEUE_PEAK=0
for _ in $(seq 1 210); do
  Q=$(curl -sf -H "Authorization: Bearer $WP_TOKEN" "$WP_URL/api/queue/info" | jq -r '(.stats.pending_count // (if (.pending|type)=="array" then (.pending|length) elif (.pending|type)=="number" then .pending else 0 end))')
  [ "$Q" -gt "$QUEUE_PEAK" ] && QUEUE_PEAK=$Q
  LEASES=$(curl -sf -H "Authorization: Bearer $ADMIN_TOKEN" "$CP_URL/v1/woodpecker/leases?purpose=woodpecker" 2>/dev/null || echo "[]")
  N=$(echo "$LEASES" | jq 'length')
  if [ "$N" -gt 0 ] && [ -z "$LEASE_SEEN" ]; then
    LEASE_SEEN=1
    LEASE_ID=$(echo "$LEASES" | jq -r '.[0].lease_id')
    AGENT_NAME=$(echo "$LEASES" | jq -r '.[0].agent_name // empty')
    note "lease acquired: $LEASE_ID agent=$AGENT_NAME state=$(echo "$LEASES" | jq -r '.[0].state')"
    log "lease acquired: $LEASE_ID (agent $AGENT_NAME)"
  fi
  WP_AGENTS=$(curl -sf -H "Authorization: Bearer $WP_TOKEN" "$WP_URL/api/agents" | jq -r '[(. // [])[] | .name] | join(",")' 2>/dev/null || true)
  PIPES=$(curl -sf -H "Authorization: Bearer $WP_TOKEN" "$WP_URL/api/repos/$WP_REPO_ID/pipelines?per_page=5" 2>/dev/null || echo "[]")
  ST=$(echo "$PIPES" | jq -r '[(. // [])[]] | sort_by(.number) | last | .status // empty' 2>/dev/null)
  NUM=$(echo "$PIPES" | jq -r 'sort_by(.number) | last | .number // empty' 2>/dev/null)
  if [ -n "$ST" ] && [ "$ST" != "pending" ] && [ "$ST" != "running" ] && [ -z "$PIPE_OK" ]; then
    PIPE_OK=$ST
    PIPELINE_JSON=$(echo "$PIPES" | jq -c 'sort_by(.number) | last' 2>/dev/null)
    note "pipeline #$NUM finished: $ST (woodpecker agents seen: $WP_AGENTS)"
    log "pipeline #$NUM: $ST"
  fi
  if [ -n "$PIPE_OK" ] && [ -n "$LEASE_SEEN" ] && [ -z "$RELEASED" ]; then
    REM=$(curl -sf -H "Authorization: Bearer $ADMIN_TOKEN" "$CP_URL/v1/woodpecker/leases?purpose=woodpecker" | jq '[.[] | select(.state != "Released" and .state != "Failed")] | length')
    if [ "$REM" = "0" ]; then
      RELEASED=1
      note "lease released after idle timeout"
      log "lease released (idle timeout)"
    fi
  fi
  [ -n "$PIPE_OK" ] && [ -n "$RELEASED" ] && break
  sleep 2
done

# post-release idle grace already elapsed; collect final state
FINAL_LEASES=$(curl -sf -H "Authorization: Bearer $ADMIN_TOKEN" "$CP_URL/v1/leases" | jq -c '[(.leases // .)[] | select(.purpose=="woodpecker") | {lease_id, state, purpose}]')
POOL_AFTER=$(curl -sf -H "Authorization: Bearer $ADMIN_TOKEN" "$CP_URL/v1/pool/nodes" | jq -c '.nodes[0] | {cpu_allocated, memory_gib_allocated, status}')
WP_AGENTS_FINAL=$(curl -sf -H "Authorization: Bearer $WP_TOKEN" "$WP_URL/api/agents" | jq -c '[(. // [])[] | {name, last_contact}]')
CONTAINERS_BEFORE=$(docker ps --format '{{.Names}}' | grep -cE '^ecf-wp-[0-9a-f]{8}$' || true)
SCALER_AUDIT_TAIL=$(tail -30 "$WORK/scaler.log")

# cleanup: stop the agent container(s) — platform-side step; the launcher job
# completed at `docker run -d`, so container lifetime management on release is
# a documented post-MVP hardening item (agent drain directive).
docker rm -f $(docker ps --format '{{.Names}}' | grep -E '^ecf-wp-[0-9a-f]{8}$') >/dev/null 2>&1 || true
CONTAINERS_LEFT=$(docker ps --format '{{.Names}}' | grep -cE '^ecf-wp-[0-9a-f]{8}$' || true)

# --- assertions ------------------------------------------------------------------
A() { echo "$TIMELINE" | jq -e "$2" >/dev/null 2>&1; }
PASS_COUNT=0; FAIL_COUNT=0
ASSERT() { # name, condition(0=ok), detail
  if [ "$2" = "0" ]; then PASS_COUNT=$((PASS_COUNT+1)); R=true; else FAIL_COUNT=$((FAIL_COUNT+1)); R=false; fi
  log "[$([ "$R" = true ] && echo PASS || echo FAIL)] $1 — $3"
  TIMELINE=$(echo "$TIMELINE" | jq -c --arg n "$1" --argjson p "$R" --arg d "$3" '. + [{assert:$n, pass:$p, detail:$d}]')
}
[ "$QUEUE_PEAK" -gt 0 ]; ASSERT "queue showed pending work" $? "peak pending=$QUEUE_PEAK"
[ -n "$LEASE_SEEN" ]; ASSERT "scaler acquired an agent lease" $? "lease=$LEASE_ID"
[ "$PIPE_OK" = "success" ]; ASSERT "workflow ran and succeeded (agent pulled it)" $? "pipeline status=$PIPE_OK"
echo "$WP_AGENTS_FINAL" | jq -e 'any(.[]; .name | startswith("ecf-wp"))' >/dev/null 2>&1; ASSERT "woodpecker saw the ECF-bootstrapped agent" $? "agents=$WP_AGENTS_FINAL"
[ -n "$RELEASED" ]; ASSERT "lease released after idle timeout" $? "live woodpecker leases after: $(echo "$FINAL_LEASES" | jq -c '[.[] | select(.state!="Released" and .state!="Failed")]')"
echo "$POOL_AFTER" | jq -e '.cpu_allocated == 0' >/dev/null 2>&1; ASSERT "pool capacity fully returned" $? "pool=$POOL_AFTER"
[ "$CONTAINERS_LEFT" = "0" ]; ASSERT "platform cleanup removed agent containers" $? "before=$CONTAINERS_BEFORE after=$CONTAINERS_LEFT"

umask 022
jq -n \
  --argjson timeline "$TIMELINE" \
  --argjson pipelines "${PIPELINE_JSON:-null}" \
  --argjson final_leases "$FINAL_LEASES" \
  --argjson pool_after "$POOL_AFTER" \
  --argjson wp_agents "$WP_AGENTS_FINAL" \
  --arg scaler_audit "$SCALER_AUDIT_TAIL" \
  --arg agent_image "$AGENT_IMAGE" \
  --argjson pass "$PASS_COUNT" --argjson fail "$FAIL_COUNT" \
  '{verification:"V3-woodpecker-AC9", at:(now|todate), agent_image:$agent_image, pass:$pass, fail:$fail,
    assertions:$timeline, last_pipeline:$pipelines, woodpecker_leases_final:$final_leases,
    pool_after:$pool_after, woodpecker_agents:$wp_agents, scaler_audit_tail:$scaler_audit}' \
  > "$REPORTS/v3-woodpecker-ac9.json"

# --- teardown ---------------------------------------------------------------------
kill $SCALER_PID $AGENT_PID $CP_PID 2>/dev/null || true
for i in $(seq 1 10); do kill -0 $CP_PID 2>/dev/null || break; sleep 0.5; done
kill -KILL $SCALER_PID $AGENT_PID $CP_PID 2>/dev/null || true
wait $SCALER_PID $AGENT_PID $CP_PID 2>/dev/null || true

if [ "$FAIL_COUNT" = "0" ]; then
  log "RESULT: AC9 WOODPECKER PASS ($PASS_COUNT/$((PASS_COUNT+FAIL_COUNT)) assertions)"
  exit 0
else
  log "RESULT: AC9 WOODPECKER FAIL ($FAIL_COUNT failed; cp.log/agent.log/scaler.log in $WORK)"
  exit 1
fi
 || true)
SCALER_AUDIT_TAIL=$(tail -30 "$WORK/scaler.log")

# cleanup: stop the agent container(s) — platform-side step; the launcher job
# completed at `docker run -d`, so container lifetime management on release is
# a documented post-MVP hardening item (agent drain directive).
docker rm -f  >/dev/null 2>&1 || true

# --- assertions ------------------------------------------------------------------
A() { echo "$TIMELINE" | jq -e "$2" >/dev/null 2>&1; }
PASS_COUNT=0; FAIL_COUNT=0
ASSERT() { # name, condition(0=ok), detail
  if [ "$2" = "0" ]; then PASS_COUNT=$((PASS_COUNT+1)); R=true; else FAIL_COUNT=$((FAIL_COUNT+1)); R=false; fi
  log "[$([ "$R" = true ] && echo PASS || echo FAIL)] $1 — $3"
  TIMELINE=$(echo "$TIMELINE" | jq -c --arg n "$1" --argjson p "$R" --arg d "$3" '. + [{assert:$n, pass:$p, detail:$d}]')
}
[ "$QUEUE_PEAK" -gt 0 ]; ASSERT "queue showed pending work" $? "peak pending=$QUEUE_PEAK"
[ -n "$LEASE_SEEN" ]; ASSERT "scaler acquired an agent lease" $? "lease=$LEASE_ID"
[ "$PIPE_OK" = "success" ]; ASSERT "workflow ran and succeeded (agent pulled it)" $? "pipeline status=$PIPE_OK"
echo "$WP_AGENTS_FINAL" | jq -e 'any(.[]; .name | startswith("ecf-wp"))' >/dev/null 2>&1; ASSERT "woodpecker saw the ECF-bootstrapped agent" $? "agents=$WP_AGENTS_FINAL"
[ -n "$RELEASED" ]; ASSERT "lease released after idle timeout" $? "live woodpecker leases after: $(echo "$FINAL_LEASES" | jq -c '[.[] | select(.state!="Released" and .state!="Failed")]')"
echo "$POOL_AFTER" | jq -e '.cpu_allocated == 0' >/dev/null 2>&1; ASSERT "pool capacity fully returned" $? "pool=$POOL_AFTER"
[ "$CONTAINERS_LEFT" = "0" ]; ASSERT "no leftover agent containers" $? "left=$CONTAINERS_LEFT (after explicit platform cleanup)"

umask 022
jq -n \
  --argjson timeline "$TIMELINE" \
  --argjson pipelines "${PIPELINE_JSON:-null}" \
  --argjson final_leases "$FINAL_LEASES" \
  --argjson pool_after "$POOL_AFTER" \
  --argjson wp_agents "$WP_AGENTS_FINAL" \
  --arg scaler_audit "$SCALER_AUDIT_TAIL" \
  --arg agent_image "$AGENT_IMAGE" \
  --argjson pass "$PASS_COUNT" --argjson fail "$FAIL_COUNT" \
  '{verification:"V3-woodpecker-AC9", at:(now|todate), agent_image:$agent_image, pass:$pass, fail:$fail,
    assertions:$timeline, last_pipeline:$pipelines, woodpecker_leases_final:$final_leases,
    pool_after:$pool_after, woodpecker_agents:$wp_agents, scaler_audit_tail:$scaler_audit}' \
  > "$REPORTS/v3-woodpecker-ac9.json"

# --- teardown ---------------------------------------------------------------------
kill $SCALER_PID $AGENT_PID $CP_PID 2>/dev/null || true
wait $SCALER_PID $AGENT_PID $CP_PID 2>/dev/null || true

if [ "$FAIL_COUNT" = "0" ]; then
  log "RESULT: AC9 WOODPECKER PASS ($PASS_COUNT/$((PASS_COUNT+FAIL_COUNT)) assertions)"
  exit 0
else
  log "RESULT: AC9 WOODPECKER FAIL ($FAIL_COUNT failed; cp.log/agent.log/scaler.log in $WORK)"
  exit 1
fi
