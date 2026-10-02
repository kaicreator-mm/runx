#!/usr/bin/env bash
# W1 continuation — upstream-unavailability and replacement-worker steps.
# (Split from w1-oci.sh so a failed offline step cannot abort the sequence.)
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
set -uo pipefail   # re-assert after lib.sh: offline steps are EXPECTED to fail
set +e

DIND_A=runx-l1-dind-a
DIND_B=runx-l1-dind-b
now_ms() { date +%s%3N; }

# build_step_nofail <result-name> <dind> <dockerfile> <tag>  (offline-safe: no eth0)
build_step_nofail() {
  local name="$1" dind="$2" dockerfile="$3" tag="$4"
  local t0 t1 rc
  t0=$(now_ms)
  docker exec "$dind" docker build --pull=false -f "/fixtures/$dockerfile" -t "$tag" /fixtures \
    > "$RESULTS/$name.log" 2>&1
  rc=$?
  t1=$(now_ms)
  printf '{"exit_code":%d,"duration_ms":%d,"rx_bytes":0,"note":"network disconnected during step"}\n' \
    "$rc" "$((t1 - t0))" > "$RESULTS/$name.json"
  log "$name exit=$rc duration=$((t1 - t0))ms"
  return 0
}

log "W1b: offline + replacement-worker steps start"

# ensure worker A is connected and has image+cache from a fresh warm build
if ! docker exec "$DIND_A" docker info >/dev/null 2>&1; then start_dind "$DIND_A"; fi
docker network connect bridge "$DIND_A" 2>/dev/null || true
rx0=$(dind_rx "$DIND_A"); t0=$(now_ms)
docker exec "$DIND_A" docker build --pull=false -f /fixtures/Dockerfile.app -t runx-l1/app:warmbase /fixtures > "$RESULTS/oci-prewarm-a.log" 2>&1
t1=$(now_ms); rx1=$(dind_rx "$DIND_A")
printf '{"exit_code":%d,"duration_ms":%d,"rx_bytes":%s}\n' "$?" "$((t1-t0))" "$((rx1-rx0))" > "$RESULTS/oci-prewarm-a.json"

docker network disconnect bridge "$DIND_A"

# (a) offline warm build WITH '# syntax=docker/dockerfile:1' mutable frontend tag
build_step_nofail oci-offline-warm-syntax-a "$DIND_A" Dockerfile.app runx-l1/app:off1
# (b) offline warm build WITHOUT the syntax directive (built-in frontend)
build_step_nofail oci-offline-warm-nosyntax-a "$DIND_A" Dockerfile.app-nosyntax runx-l1/app:off2
# (c) offline pull of an absent image: must fail truthfully
t0=$(now_ms)
docker exec "$DIND_A" docker pull busybox:1.37 > "$RESULTS/oci-offline-pull.log" 2>&1
rc=$?
t1=$(now_ms)
printf '{"exit_code":%d,"duration_ms":%d}\n' "$rc" "$((t1-t0))" > "$RESULTS/oci-offline-pull.json"
log "oci-offline-pull exit=$rc duration=$((t1-t0))ms"

docker network connect bridge "$DIND_A"

# final state of worker A
{
  echo "== docker system df =="; docker exec "$DIND_A" docker system df
  echo "== image sizes (bytes) =="
  docker exec "$DIND_A" sh -c 'for i in $(docker images --format "{{.Repository}}:{{.Tag}}"); do printf "%s %s\n" "$i" "$(docker image inspect "$i" --format "{{.Size}}")"; done'
} > "$RESULTS/oci-state-final-a.txt" 2>&1

# ---- replacement worker B: brand-new dind ----
start_dind "$DIND_B"
rx0=$(dind_rx "$DIND_B"); tx0=$(dind_tx "$DIND_B"); t0=$(now_ms)
docker exec "$DIND_B" docker build --pull=false -f /fixtures/Dockerfile.app -t runx-l1/app:1 /fixtures \
  > "$RESULTS/oci-cold-b-replacement.log" 2>&1
rc=$?
t1=$(now_ms); rx1=$(dind_rx "$DIND_B"); tx1=$(dind_tx "$DIND_B")
printf '{"exit_code":%d,"duration_ms":%d,"rx_bytes_start":%s,"rx_bytes_end":%s,"rx_bytes":%s,"tx_bytes":%s}\n' \
  "$rc" "$((t1-t0))" "$rx0" "$rx1" "$((rx1-rx0))" "$((tx1-tx0))" > "$RESULTS/oci-cold-b-replacement.json"
log "oci-cold-b-replacement exit=$rc"

docker rm -f "$DIND_A" "$DIND_B" >/dev/null 2>&1 || true
log "W1b: done"
