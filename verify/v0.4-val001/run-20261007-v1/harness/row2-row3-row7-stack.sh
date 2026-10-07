#!/usr/bin/env bash
# VAL001 (v0.4-VAL001-V1) rows 2/3b/5/7 — the REAL assembled stack on the WSL
# tuple (topology per the lifecycle/int001 precedents): throwaway registry:2 +
# digest-pinned busybox base + docker-container buildx builder (http-registry
# config) + DNS fixture (/32 on lo) + CP real buildSystem (plain mode) +
# fixed-pool node + the REAL node main() agent(s).
#
#   ROW 2  real build/registry + COLD replacement pull: dockerfile build ->
#          PUBLISHED revision; the built image exists ONLY in the registry
#          (docker-container builder output goes straight to the registry,
#          never the host store — proven by the failed pre-pull inspect);
#          agent A is killed at rest and a FRESH agent process (no warm
#          cache) pulls the image cold and runs it.
#   ROW 5  live-wire auth negatives on the same env (the API002 suite is
#          separately rerun on the Windows gates host).
#   ROW 7  the fixed-pool two-agent replacement leg (INT001-proven pattern):
#          release -> agent B killed at rest -> FRESH agent C -> RESUME ->
#          READY generation 2 with a NEW owner -> further work.
#   ROW 3b the complete N001 OCI gate lane REPEATED (>=2 consecutive passes)
#          on a second prebuilt-revision stack (the DNS-probe env + the
#          requirements {libc: musl} fixture per the INT001 BINDING retry fix).
#
# Independent validator harness (K3: no product-source writes). Runs INSIDE
# WSL Ubuntu as root. Evidence goes to $EV (the run's raw/ dir via the Windows
# orchestrator).
set -u
PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
export PATH
RUNX="${VAL_WSL_RUNX:-/root/val001-run/runx}"
HARNESS="$(cd "$(dirname "$0")" && pwd)"
OUT="${VAL_OUT:-/root/val001-run/live}"
export OUT
EV="${1:-$OUT}"
rm -rf "$OUT"
mkdir -p "$OUT" "$EV"
# the CP storage root MUST equal the agents' ECF_STORAGE_DIR root (the
# lifecycle harness precedent: a per-boot/mismatched root strands the
# dockerfile prepare at "RT003 workspace source object is unavailable" with
# the op ADMITTED forever)
export VAL_RUN_ROOT="$OUT"
cd "$RUNX"
CANDIDATE="$(git rev-parse HEAD)"
echo "== row2/3b/5/7 stack host =="
echo "host: $(uname -a)"
echo "node: $(node --version)  docker: $(docker --version)  buildx: $(docker buildx version | head -1)"
echo "commit under test: $CANDIDATE ($(git log --oneline -1 | head -c 70))"
echo "tree: $(git rev-parse HEAD^{tree})"
export VAL_ROOT="$RUNX"
export VAL_REGISTRY="http://127.0.0.1:5000"
export VAL_AGENT_SECRET="val001-agent-secret-value"
export VAL_ASSERTION_SECRET="val001-assertion-secret-value-x"
export VAL_BUILDER="val001-builder"

FAIL=0
step() { printf '\n===== %s =====\n' "$*"; }

HOLDER="busybox@sha256:bdf57e528e45e4433820e045b29b4597825a1c9e38353532d90a01445013f82e"

step "preflight: holder + registry + builder + DNS"
docker image inspect "$HOLDER" >/dev/null 2>&1 || docker pull "$HOLDER" 2>&1 | tail -1
docker image inspect "$HOLDER" >/dev/null 2>&1 || { echo "holder image MISSING"; exit 4; }
echo "holder image OK (digest-pinned busybox present)"
export VAL_BASE_IMAGE="$HOLDER"

docker rm -f val001-registry >/dev/null 2>&1 || true
docker run -d --name val001-registry -p 127.0.0.1:5000:5000 registry:2 >/dev/null
sleep 2
curl -s http://127.0.0.1:5000/v2/ >/dev/null || { echo "registry:2 not reachable"; exit 6; }
docker tag "$HOLDER" 127.0.0.1:5000/val001/base
docker push 127.0.0.1:5000/val001/base >/dev/null 2>&1 || { echo "base push failed"; exit 7; }
# The registry-stored manifest identity comes from the REGISTRY's own
# Docker-Content-Digest (the push re-encodes the manifest: the upstream busybox
# digest is NOT what the registry stores — the int001 bring-up recorded the
# same). Read it back by tag with the full Accept set.
BASE_DIGEST="$(curl -s -D - -o /dev/null -H 'Accept: application/vnd.oci.image.manifest.v1+json' http://127.0.0.1:5000/v2/val001/base/manifests/latest | tr -d '\r' | grep -i '^docker-content-digest:' | cut -d' ' -f2)"
MEDIA="$(curl -s -D - -o /dev/null -H 'Accept: application/vnd.oci.image.manifest.v1+json' http://127.0.0.1:5000/v2/val001/base/manifests/latest | tr -d '\r' | grep -i '^content-type:' | cut -d' ' -f2 | cut -d';' -f1)"
echo "pushed base: registry digest $BASE_DIGEST media $MEDIA"
[ -n "$BASE_DIGEST" ] && [ -n "$MEDIA" ] || { echo "base digest/media extraction FAILED"; exit 7; }

mkdir -p "$OUT/docker-config"
printf '{"auths":{"127.0.0.1:5000":{"auth":"%s"}}}' "$(printf 'val001:val001' | base64 -w0)" > "$OUT/docker-config/config.json"
export VAL_DOCKER_CONFIG="$OUT/docker-config/config.json"
cat > "$OUT/docker-config/buildkitd.toml" <<'CFG'
[registry."127.0.0.1:5000"]
  http = true
CFG
DOCKER_CONFIG="$OUT/docker-config" docker buildx rm "$VAL_BUILDER" >/dev/null 2>&1 || true
DOCKER_CONFIG="$OUT/docker-config" docker buildx create --name "$VAL_BUILDER" --driver docker-container --driver-opt network=host --config "$OUT/docker-config/buildkitd.toml" >/dev/null || { echo "builder create failed"; exit 7; }
DOCKER_CONFIG="$OUT/docker-config" docker buildx inspect "$VAL_BUILDER" | head -3

ip addr add 10.220.53.1/32 dev lo 2>/dev/null || echo "(lo address already present)"
# kill leaked DNS fixtures from PRIOR completed harness runs (they hold
# 10.220.53.1:53 and break this run's fixture; e.g. the committed int001
# run's dns-fixture.mjs leak)
pkill -f 'int001-run/runx/verify/v0.4-int001/harness/lib/dns-fixture.mjs' 2>/dev/null && echo "(killed a leaked int001 dns fixture)" || true
pkill -f 'life-run/runx.*life-dns.mjs' 2>/dev/null && echo "(killed a leaked lifecycle dns fixture)" || true
sleep 1
node "$HARNESS/val-dns.mjs" > "$OUT/dns.log" 2>&1 &
DNS_PID=$!
sleep 1
cat "$OUT/dns.log"
dig +short +time=2 +tries=1 @10.220.53.1 probe.ecf.internal A | grep -q 198.51.100.10 && echo "dns fixture OK" || { echo "dns fixture FAILED"; exit 7; }

start_cp() { # $1 mode, $2 dbPath
  VAL_CP_MODE="$1" VAL_DB_PATH="$2" node "$HARNESS/val-cp.mjs" > "$3" 2> "$4" &
  echo $!
}
wait_cp() { # $1 outfile
  for i in $(seq 1 120); do [ -s "$1" ] && break; sleep 0.5; done
  [ -s "$1" ] || { echo "CP did not boot"; cat "${1%.json}.err" 2>/dev/null; return 1; }
  tail -1 "$1" | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{const j=JSON.parse(s);console.log(j.url)})"
}
register_node() { # $1 cpurl $2 node_id $3 cpu_total $4 name $5 agent_id -> echoes the agent token (registration result to stderr)
  TOKEN=$(node -e "import('$RUNX/packages/contracts/src/index.ts').then(m=>console.log(m.signAgentToken({agent_id:'$5',lease_id:'$2',epoch:1},'$VAL_AGENT_SECRET')))")
  curl -s -X POST "$1/v1/pool/nodes" -H "authorization: Bearer val001-admin-token" -H "content-type: application/json" \
    -d "{\"node_id\":\"$2\",\"name\":\"$4\",\"arch\":\"x86_64\",\"isolation\":\"trusted_pool\",\"cpu_total\":$3,\"memory_gib_total\":16,\"region\":\"fake-east\"}" | head -c 160 >&2
  echo >&2
  printf '%s' "$TOKEN"
}
start_agent() { # $1 cpurl $2 token $3 agent_id $4 node_id $5 logfile $6 workdir
  mkdir -p "$OUT/shared-storage" "$OUT/checkpoint-storage" "$6"
  ECF_CONTROL_PLANE_URL="$1" ECF_AGENT_TOKEN="$2" \
  ECF_GATED_OCI_HOLDER_IMAGE="$HOLDER" \
  ECF_GATE_DNS_PROBE_NAME=probe.ecf.internal ECF_GATE_DNS_PROBE_EXPECT_A=198.51.100.10 \
  ECF_STORAGE_DIR="$OUT/shared-storage" \
  ECF_CHECKPOINT_STORAGE_DIR="$OUT/checkpoint-storage" \
  ECF_WORK_DIR="$6" \
  ECF_AGENT_ID="$3" ECF_ROLE=pool ECF_LEASE_ID="$4" ECF_EPOCH=1 ECF_RUNTIME_BACKEND=process \
    node packages/node-agent/src/main.ts > "$5" 2>&1 &
  echo $!
}

driver() { # $1.. args; env VAL_* must be set
  node "$HARNESS/val-drive.mjs" "$@"
}

# ===========================================================================
step "STACK A (plain CP) — row 2 real build + cold replacement pull"
# ===========================================================================
mkdir -p "$OUT/shared-storage" "$OUT/checkpoint-storage"
CP_A_PID=$(start_cp plain "$OUT/stackA.sqlite" "$OUT/cpA.json" "$OUT/cpA.err")
CPURL=$(wait_cp "$OUT/cpA.json") || exit 8
echo "CP-A=$CPURL (pid $CP_A_PID, db $OUT/stackA.sqlite)"
# ONE fixed-pool node + ONE agent identity for the whole replacement chain
# (the INT001 worker-B pattern: same agent_id + lease; each replacement is a
# FRESH process/incarnation, never a superseding live agent).
VAL_A_TOKEN=$(register_node "$CPURL" val001-node 8 "val001 fixed-pool node" val001-agent)
echo "fixed-pool node registered"
AGENT_A_PID=$(start_agent "$CPURL" "$VAL_A_TOKEN" val001-agent val001-node "$OUT/agentA.log" "$OUT/workA")
echo "agent A (incarnation 1) pid $AGENT_A_PID (real main(); gated lane + DNS probe)"
sleep 12
echo "-- agent A boot tail --"; tail -4 "$OUT/agentA.log"

VAL_DOCKER_CONFIG="$VAL_DOCKER_CONFIG" driver build "$CPURL" 2>&1 | tee "$EV/row2-build.txt"
[ "${PIPESTATUS[0]}" -ne 0 ] && FAIL=1
BUILD_JSON=$(grep -o 'VAL_BUILD_RESULT .*' "$EV/row2-build.txt" | tail -1 | sed 's/^VAL_BUILD_RESULT //')
REVISION_ID=$(printf '%s' "$BUILD_JSON" | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>console.log(JSON.parse(s).revision_id))")
DIGEST=$(printf '%s' "$BUILD_JSON" | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>console.log(JSON.parse(s).manifest_digest))")
REPOSITORY=$(printf '%s' "$BUILD_JSON" | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>console.log(JSON.parse(s).repository))")
echo "built: revision=$REVISION_ID digest=$DIGEST repo=$REPOSITORY"
IMAGEREF="$REPOSITORY@$DIGEST"

step "ROW 2 COLD PROOF: the built image must be ABSENT from the host docker store (docker-container builder output goes straight to the registry)"
if docker image inspect "$IMAGEREF" >/dev/null 2>&1; then
  echo "FAIL: $IMAGEREF already in the host store — the cold-pull proof is void"; FAIL=1
else
  echo "PASS: docker image inspect $IMAGEREF -> ABSENT (host store cold; only the throwaway registry holds the image)"
  # content-negotiation probe with the FULL Accept set (the pushed manifest is
  # an OCI INDEX; single-type Accept gets a 404)
  curl -s -o /dev/null -w 'registry manifest GET (all4 accepts) status=%{http_code} type=%{content_type}\n' \
    -H 'Accept: application/vnd.oci.image.manifest.v1+json, application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.v2+json, application/vnd.docker.distribution.manifest.list.v2+json' \
    "http://127.0.0.1:5000/v2/${REPOSITORY#127.0.0.1:5000/}/manifests/$DIGEST"
fi | tee "$EV/row2-coldproof-pre.txt"

step "ROW 2/7 replacement boundary 1: kill agent A at rest; spawn the FRESH agent B (no warm cache)"
kill "$AGENT_A_PID" 2>/dev/null; sleep 2; kill -0 "$AGENT_A_PID" 2>/dev/null && kill -9 "$AGENT_A_PID" 2>/dev/null; sleep 1
echo "agent A killed (at rest; log tail follows)"; tail -3 "$OUT/agentA.log"
{ echo "== agent A full log (flushed at exit) =="; cat "$OUT/agentA.log"; } > "$EV/row2-agentA-log.txt"
# the SAME node + agent identity, FRESH process (incarnation 2) — the
# replacement worker takes over the fixed-pool node
AGENT_B_PID=$(start_agent "$CPURL" "$VAL_A_TOKEN" val001-agent val001-node "$OUT/agentB.log" "$OUT/workB")
echo "FRESH agent B pid $AGENT_B_PID (same identity, new process/incarnation)"
sleep 12
echo "-- agent B boot tail --"; tail -4 "$OUT/agentB.log"

step "ROW 2 coldpull driver: create on the FRESH agent -> the gated prepare pulls COLD -> execute inside the pulled image"
driver coldpull "$CPURL" "$BUILD_JSON" 2>&1 | tee "$EV/row2-coldpull.txt"
[ "${PIPESTATUS[0]}" -ne 0 ] && FAIL=1
COLD_ENV=$(grep -o 'VAL_COLDPULL_ENV .*' "$EV/row2-coldpull.txt" | tail -1 | sed 's/^VAL_COLDPULL_ENV //' | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>console.log(JSON.parse(s).env_id))")

step "ROW 2 COLD PROOF (post): the image is NOW in the host store with the exact digest RepoDigest binding"
{
  docker image inspect "$IMAGEREF" --format 'present: {{.Id}}' 2>&1
  docker image inspect "$IMAGEREF" --format '{{json .RepoDigests}}' 2>&1
} | tee "$EV/row2-coldproof-post.txt"
docker image inspect "$IMAGEREF" >/dev/null 2>&1 || { echo "FAIL: image still absent after coldpull"; FAIL=1; }

step "ROW 5 live-wire auth negatives (viewer / guessed-ID / cross-tenant / machine-scope / forged principal)"
driver authprobe "$CPURL" "$COLD_ENV" 2>&1 | tee "$EV/row5-authprobe.txt"
[ "${PIPESTATUS[0]}" -ne 0 ] && FAIL=1

step "ROW 7 replacement leg: release (save_then_release) on agent B"
driver release "$CPURL" "$COLD_ENV" 2>&1 | tee "$EV/row7-release.txt"
[ "${PIPESTATUS[0]}" -ne 0 ] && FAIL=1

step "ROW 7 replacement boundary 2: kill agent B at rest; spawn the FRESH agent C"
kill "$AGENT_B_PID" 2>/dev/null; sleep 2; kill -0 "$AGENT_B_PID" 2>/dev/null && kill -9 "$AGENT_B_PID" 2>/dev/null; sleep 1
echo "agent B killed (at rest; log tail follows)"; tail -3 "$OUT/agentB.log"
# node stdout to a file is block-buffered: only now (post-exit) is the full
# agent B boot + pull log flushed — capture the pull evidence at this point
{ echo "== agent B full log (flushed at exit; the cold-pull prepare) =="; cat "$OUT/agentB.log"; } > "$EV/row2-agentB-log.txt"
grep -c "pull" "$EV/row2-agentB-log.txt" | sed 's/^/agent B log lines mentioning pull: /' | tee -a "$EV/row2-agentB-log.txt" || true
AGENT_C_PID=$(start_agent "$CPURL" "$VAL_A_TOKEN" val001-agent val001-node "$OUT/agentC.log" "$OUT/workC")
echo "FRESH agent C pid $AGENT_C_PID (same identity, new process/incarnation)"
sleep 12
echo "-- agent C boot tail --"; tail -4 "$OUT/agentC.log"

step "ROW 7 resume driver: RESUME -> READY gen 2 NEW owner on agent C -> further work"
driver resume "$CPURL" "$COLD_ENV" 2>&1 | tee "$EV/row7-resume.txt"
[ "${PIPESTATUS[0]}" -ne 0 ] && FAIL=1

step "postmortem stack A (durable sqlite truth; CP still up for the dump route via node)"
kill "$AGENT_C_PID" 2>/dev/null || true
sleep 2
kill "$CP_A_PID" 2>/dev/null || true
for i in $(seq 1 20); do kill -0 "$CP_A_PID" 2>/dev/null || break; sleep 0.5; done
kill -9 "$CP_A_PID" 2>/dev/null || true
sleep 1
node --input-type=module -e '
import { DatabaseSync } from "node:sqlite";
const db = new DatabaseSync(process.env.OUT + "/stackA.sqlite", { readOnly: true });
db.exec("PRAGMA busy_timeout = 5000;");
for (const row of db.prepare("SELECT env_id, state, generation, state_version, current_owner_id, current_checkpoint_id FROM environments ORDER BY created_at").all()) {
  console.log(`env ${row.env_id} state=${row.state} gen=${row.generation} v=${row.state_version} owner=${row.current_owner_id} chk=${row.current_checkpoint_id}`);
}
for (const row of db.prepare("SELECT op_id, env_id, kind, phase, error FROM environment_operations ORDER BY created_at").all()) {
  console.log(`op ${String(row.op_id).slice(0,26)} env=${row.env_id} kind=${row.kind} phase=${row.phase} error=${row.error ?? null}`);
}
for (const row of db.prepare("SELECT revision_id, state, source_kind, manifest_digest FROM runtime_revisions ORDER BY created_at").all()) {
  console.log(`rev ${String(row.revision_id).slice(0,30)} state=${row.state} source=${row.source_kind} digest=${String(row.manifest_digest).slice(0,22)}…`);
}
for (const row of db.prepare("SELECT owner_id, env_id, generation, ended_at FROM environment_runtime_owners ORDER BY created_at").all()) {
  console.log(`owner ${String(row.owner_id).slice(0,22)} env=${row.env_id} gen=${row.generation} ended=${row.ended_at}`);
}
for (const row of db.prepare("SELECT allocation_id, consumer_id, generation, state, node_id FROM allocations ORDER BY created_at").all()) {
  console.log(`alloc ${String(row.allocation_id).slice(0,18)} env=${row.consumer_id} gen=${row.generation} state=${row.state} node=${row.node_id}`);
}
db.close();
' 2>&1 | tee "$EV/row2-7-postmortem.txt"

# ===========================================================================
step "STACK B (prebuilt CP, requirements fixture) — row 3b gated lane REPEATED"
# ===========================================================================
export VAL_REVISION_DIGEST="$BASE_DIGEST" VAL_REVISION_MEDIA="$MEDIA"
CP_B_PID=$(start_cp prebuilt "$OUT/stackB.sqlite" "$OUT/cpB.json" "$OUT/cpB.err")
CPURL_B=$(wait_cp "$OUT/cpB.json") || exit 8
echo "CP-B=$CPURL_B (pid $CP_B_PID; prebuilt revision registered with requirements {libc: musl})"
PREBUILT_REV=$(grep -o '"revision_id":"[^"]*"' "$OUT/cpB.err" | head -1 | sed 's/.*:"//;s/"//')
echo "prebuilt revision: $PREBUILT_REV"
[ -n "$PREBUILT_REV" ] || { echo "prebuilt revision id not recovered"; exit 8; }
VAL_P_TOKEN=$(register_node "$CPURL_B" val001-node-p 8 "val001 gated node" val001-agent-p)
AGENT_P_PID=$(start_agent "$CPURL_B" "$VAL_P_TOKEN" val001-agent-p val001-node-p "$OUT/agentP.log" "$OUT/workP")
echo "gated agent pid $AGENT_P_PID (the DNS-probe env: probe.ecf.internal -> 198.51.100.10)"
sleep 12
echo "-- gated agent boot tail (holder verification + DNS probe) --"; tail -6 "$OUT/agentP.log"

step "ROW 3b gated lane driver: TWO consecutive create->execute->delete passes through the complete N001 OCI gate"
driver gatedrepeat "$CPURL_B" "$PREBUILT_REV" 2>&1 | tee "$EV/row3-gatedrepeat.txt"
[ "${PIPESTATUS[0]}" -ne 0 ] && FAIL=1

kill "$AGENT_P_PID" 2>/dev/null || true
sleep 2
{ echo "== gated agent full log (flushed at exit) =="; cat "$OUT/agentP.log"; } > "$EV/row3-agentP-log.txt"
kill "$CP_B_PID" 2>/dev/null || true
sleep 2

step "teardown"
kill "$DNS_PID" 2>/dev/null || true
DOCKER_CONFIG="$OUT/docker-config" docker buildx rm --keep-state "$VAL_BUILDER" >/dev/null 2>&1 || true
docker rm -f val001-registry >/dev/null 2>&1 || true
ip addr del 10.220.53.1/32 dev lo 2>/dev/null || true
{
  echo "remaining ecf-labeled containers: $(docker ps -a --filter label=ecf.net001.managed -q | wc -l) (expect 0)"
  echo "registry container: $(docker ps -a --filter name=val001-registry -q | wc -l) (expect 0)"
  echo "lo 10.220.53.1/32: $(ip addr show lo | grep -c '10.220.53.1/32') (expect 0)"
} | tee "$EV/teardown.txt"

if [ "$FAIL" -eq 0 ]; then echo "ORACLE VAL001 ROWS-2/3b/5/7 PASS"; else echo "ORACLE VAL001 ROWS-2/3b/5/7 FAIL"; fi
exit $FAIL
