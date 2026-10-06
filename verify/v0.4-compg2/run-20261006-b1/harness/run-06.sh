#!/usr/bin/env bash
# COMP2 oracle (a) — the REAL build-commit loop on the WSL assembled stack:
# throwaway registry:2 + docker-container buildx builder + CP buildSystem with
# LIVE build admission + the production application invoke route. A REAL
# requestBuild must reach a READY revision row through the composed
# verifyAndCommitReady caller (the INT001 defect: builds stopped at VERIFYING
# with an empty runtime_revisions table). §3c negative: a broken context keeps
# the typed build-op failure with no revision row.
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
echo "node: $(node --version)  docker: $(docker --version)  buildx: $(docker buildx version | head -1)"
echo "commit under test: $CANDIDATE ($(git log --oneline -1 | head -c 70))"
echo "harness: $HARNESS"
export CC2_ROOT="$RUNX"
export CC2_REGISTRY="${CC2_REGISTRY:-http://127.0.0.1:5000}"
export CC2_REGISTRY_HOST="${CC2_REGISTRY#http://}"
export CC2_AGENT_SECRET="${CC2_AGENT_SECRET:-compg2-agent-secret}"
export CC2_ASSERTION_SECRET="${CC2_ASSERTION_SECRET:-compg2-assertion-secret-value}"
export CC2_BUILDER="${CC2_BUILDER:-compg2-builder}"

echo "== registry:2 (throwaway loopback) =="
docker rm -f compg2-registry >/dev/null 2>&1 || true
docker run -d --name compg2-registry -p 127.0.0.1:5000:5000 registry:2 >/dev/null
sleep 2
curl -s http://127.0.0.1:5000/v2/ >/dev/null || { echo "registry:2 not reachable"; docker rm -f compg2-registry; exit 6; }
echo "registry:2 OK on 127.0.0.1:5000"

echo "== docker config (RT002-K4 credential reference; anonymous local registry) =="
mkdir -p "$OUT/docker-config"
printf '{"auths":{"127.0.0.1:5000":{"auth":"%s"}}}' "$(printf 'compg2:compg2' | base64 -w0)" > "$OUT/docker-config/config.json"
export CC2_DOCKER_CONFIG="$OUT/docker-config/config.json"

echo "== buildx docker-container builder =="
# The adapter passes DOCKER_CONFIG=dirname(credentials_ref) to buildx, so the
# builder must exist under THAT config dir (buildx stores builders per config).
# RT002 real-tuple precedent (verify/v0.4-rt002 host.txt): docker-container
# builder with network=host + buildkitd [registry."127.0.0.1:5000"] http=true
# so buildkit can push to the loopback registry over plain HTTP.
cat > "$OUT/docker-config/buildkitd.toml" <<'CFG'
[registry."127.0.0.1:5000"]
  http = true
CFG
if ! DOCKER_CONFIG="$OUT/docker-config" docker buildx inspect "$CC2_BUILDER" >/dev/null 2>&1; then
  DOCKER_CONFIG="$OUT/docker-config" docker buildx create --name "$CC2_BUILDER" --driver docker-container     --driver-opt network=host --config "$OUT/docker-config/buildkitd.toml" >/dev/null || { echo "builder create failed"; exit 7; }
fi
DOCKER_CONFIG="$OUT/docker-config" docker buildx inspect "$CC2_BUILDER" | head -4

echo "== CP (real buildSystem; LIVE build admission) =="
CC2_DOCKER_CONFIG="$CC2_DOCKER_CONFIG" node "$HARNESS/cc2-tuple/cp-build.mjs" > "$OUT/cp-build.json" 2> "$OUT/cp-build.err" &
CP_PID=$!
for i in $(seq 1 60); do [ -s "$OUT/cp-build.json" ] && break; sleep 0.5; done
cat "$OUT/cp-build.err" >&2
CPURL=$(tail -1 "$OUT/cp-build.json" | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>console.log(JSON.parse(s).url))")
export CC2_DB=$(tail -1 "$OUT/cp-build.json" | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>console.log(JSON.parse(s).dbPath))")
echo "CP=$CPURL (pid $CP_PID, db $CC2_DB)"

echo "== driver (oracle a) =="
node "$HARNESS/cc2-tuple/drive-build.mjs" "$CPURL"
EXIT=$?

kill "$CP_PID" 2>/dev/null || true
for i in $(seq 1 20); do kill -0 "$CP_PID" 2>/dev/null || break; sleep 0.5; done
if kill -0 "$CP_PID" 2>/dev/null; then kill -9 "$CP_PID" 2>/dev/null || true; sleep 1; fi

echo "== post-run sqlite facts (postmortem shape) =="
node -e '
const { DatabaseSync } = require("node:sqlite");
const db = new DatabaseSync(process.env.CC2_DB, { readOnly: true });
db.exec("PRAGMA busy_timeout = 5000;");
for (const row of db.prepare("SELECT operation_id, state, error FROM runtime_build_operations ORDER BY created_at").all()) {
  console.log(`build-op ${row.operation_id} state=${row.state} error=${row.error ?? null}`);
}
for (const row of db.prepare("SELECT revision_id, state, build_id, repository, manifest_digest, platform FROM runtime_revisions").all()) {
  console.log(`revision ${row.revision_id} state=${row.state} build=${row.build_id} platform=${row.platform} digest=${String(row.manifest_digest).slice(0, 19)}…`);
}
db.close();
' 2>/dev/null || node --input-type=module -e '
import { DatabaseSync } from "node:sqlite";
const db = new DatabaseSync(process.env.CC2_DB, { readOnly: true });
db.exec("PRAGMA busy_timeout = 5000;");
for (const row of db.prepare("SELECT operation_id, state, error FROM runtime_build_operations ORDER BY created_at").all()) {
  console.log(`build-op ${row.operation_id} state=${row.state} error=${row.error ?? null}`);
}
for (const row of db.prepare("SELECT revision_id, state, build_id, repository, manifest_digest, platform FROM runtime_revisions").all()) {
  console.log(`revision ${row.revision_id} state=${row.state} build=${row.build_id} platform=${row.platform} digest=${String(row.manifest_digest).slice(0, 19)}…`);
}
db.close();
'

docker rm -f compg2-registry >/dev/null 2>&1 || true
docker buildx rm "$CC2_BUILDER" >/dev/null 2>&1 || true
echo "driver exit: $EXIT"
exit $EXIT
