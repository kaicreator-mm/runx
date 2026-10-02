#!/usr/bin/env bash
# W1 — OCI/Dockerfile workload with repeated immutable layers, executed inside
# measurement-owned docker:dind instances (worker A / replacement worker B) so
# image store and BuildKit cache are isolated from the host Docker caches.
# Records: cold/warm build durations, origin bytes (dind eth0 rx), base-image
# layer body bytes (registry manifest), BuildKit cache + image physical bytes,
# sibling-workload layer sharing, eviction re-execution, upstream-unavailability.
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

NODE_BASE='node@sha256:43ac6c60b8f89723f746e8a92ce91abd5017e627ce1ddfe4238355d3a30b772c'
DIND_A=runx-l1-dind-a
DIND_B=runx-l1-dind-b

now_ms() { date +%s%3N; }

# build_step <result-name> <dind> <dockerfile> <tag>
build_step() {
  local name="$1" dind="$2" dockerfile="$3" tag="$4"
  local rx0 tx0 t0 rx1 tx1 t1
  rx0=$(dind_rx "$dind"); tx0=$(dind_tx "$dind"); t0=$(now_ms)
  set +e
  docker exec "$dind" docker build --pull=false -f "/fixtures/$dockerfile" -t "$tag" /fixtures \
    > "$RESULTS/$name.log" 2>&1
  local rc=$?
  set -e
  t1=$(now_ms); rx1=$(dind_rx "$dind"); tx1=$(dind_tx "$dind")
  printf '{"exit_code":%d,"duration_ms":%d,"rx_bytes_start":%s,"rx_bytes_end":%s,"tx_bytes_start":%s,"tx_bytes_end":%s,"rx_bytes":%s,"tx_bytes":%s}\n' \
    "$rc" "$((t1 - t0))" "$rx0" "$rx1" "$tx0" "$tx1" "$((rx1 - rx0))" "$((tx1 - tx0))" > "$RESULTS/$name.json"
  log "$name exit=$rc $(cat "$RESULTS/$name.json")"
}

dind_state() { # <name> <dind>
  local name="$1" dind="$2"
  {
    echo "== docker system df =="; docker exec "$dind" docker system df
    echo "== buildx du =="; docker exec "$dind" docker buildx du 2>&1 || true
    echo "== image sizes (bytes) =="
    docker exec "$dind" sh -c 'for i in $(docker images --format "{{.Repository}}:{{.Tag}}"); do printf "%s %s\n" "$i" "$(docker image inspect "$i" --format "{{.Size}}")"; done'
    echo "== buildkit dir bytes =="; docker exec "$dind" du -sb /var/lib/docker/buildkit 2>/dev/null || echo 0
    echo "== overlay2 dir bytes =="; docker exec "$dind" du -sb /var/lib/docker/overlay2 2>/dev/null || echo 0
  } > "$RESULTS/$name.txt" 2>&1
  log "$name captured"
}

log "W1: oci workload start"

# ---- worker A: cold build (fresh dind: no image store, no BuildKit cache) ----
start_dind "$DIND_A"
build_step oci-cold-a "$DIND_A" Dockerfile.app runx-l1/app:1
dind_state oci-state-after-cold-a "$DIND_A"

# ---- base image artifact-body bytes from registry manifest (metadata query) ----
docker exec "$DIND_A" docker buildx imagetools inspect "$NODE_BASE" --raw \
  > "$RESULTS/oci-base-manifest.raw.json" 2>"$RESULTS/oci-base-manifest.err" || true
node -e '
  const fs = require("fs");
  const m = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
  const layers = (m.layers || (m.manifests ? [] : [])).map(l => l.size);
  fs.writeFileSync(process.argv[2], JSON.stringify({
    mediaType: m.mediaType, layer_count: layers.length,
    layer_bytes: layers, total_layer_bytes: layers.reduce((a, b) => a + b, 0)
  }, null, 2));
' "$RESULTS/oci-base-manifest.raw.json" "$RESULTS/oci-base-layer-bytes.json" 2>/dev/null \
  || log "WARN: manifest layer sum failed (see oci-base-manifest.err)"
log "W1: base layer bytes $(cat "$RESULTS/oci-base-layer-bytes.json" 2>/dev/null || echo unknown)"

# ---- warm builds on worker A x3 ----
for i in 1 2 3; do build_step "oci-warm-a-$i" "$DIND_A" Dockerfile.app runx-l1/app:1; done

# ---- sibling workload (shares base + both immutable RUN layers) ----
build_step oci-sibling-a "$DIND_A" Dockerfile.sibling runx-l1/sibling:1
dind_state oci-state-after-sibling-a "$DIND_A"

# ---- controlled eviction of BuildKit cache only, base image retained ----
docker exec "$DIND_A" docker builder prune -af > "$RESULTS/oci-builder-prune-a.log" 2>&1
build_step oci-evicted-buildcache-a "$DIND_A" Dockerfile.app runx-l1/app:2

# ---- full eviction: images + build cache ----
docker exec "$DIND_A" docker system prune -af > "$RESULTS/oci-system-prune-a.log" 2>&1
docker exec "$DIND_A" docker builder prune -af >> "$RESULTS/oci-system-prune-a.log" 2>&1
build_step oci-evicted-full-a "$DIND_A" Dockerfile.app runx-l1/app:3

# ---- upstream unavailability (disconnect dind from bridge) ----
docker network disconnect bridge "$DIND_A" 2>/dev/null || true
# warm build offline (image + build cache present from previous step)
build_step oci-offline-warm-a "$DIND_A" Dockerfile.app runx-l1/app:4
# pull of an image not present locally: must fail truthfully
rx0=$(dind_rx "$DIND_A"); t0=$(now_ms)
set +e
docker exec "$DIND_A" docker pull busybox:1.37 > "$RESULTS/oci-offline-pull.log" 2>&1
rc=$?
set -e
t1=$(now_ms); rx1=$(dind_rx "$DIND_A")
printf '{"exit_code":%d,"duration_ms":%d,"rx_bytes":%s}\n' "$rc" "$((t1-t0))" "$((rx1-rx0))" > "$RESULTS/oci-offline-pull.json"
log "oci-offline-pull exit=$rc"
docker network connect bridge "$DIND_A"

dind_state oci-state-final-a "$DIND_A"

# ---- replacement worker B: brand-new dind, cold build ----
start_dind "$DIND_B"
build_step oci-cold-b-replacement "$DIND_B" Dockerfile.app runx-l1/app:1
dind_state oci-state-b "$DIND_B"

docker rm -f "$DIND_A" "$DIND_B" >/dev/null 2>&1 || true
log "W1: oci workload done"
