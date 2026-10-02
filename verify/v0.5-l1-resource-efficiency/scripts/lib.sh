#!/usr/bin/env bash
# Common helpers for runx v0.5 L1 resource-efficiency measurement.
# All caches/volumes/containers created by these scripts are measurement-owned
# (runx-l1-* prefix) and safe to create/remove; no host or unrelated caches
# are touched.
set -euo pipefail

EVIDENCE_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
RESULTS="$EVIDENCE_ROOT/results"
FIXTURES="$EVIDENCE_ROOT/fixtures"
mkdir -p "$RESULTS"

NODE_IMAGE='node@sha256:43ac6c60b8f89723f746e8a92ce91abd5017e627ce1ddfe4238355d3a30b772c'
PYTHON_IMAGE='python@sha256:bb2988715db2cf7ace7b53f38f3cffbef7c7046a656bee66245eb0ed386e2e81'
DIND_IMAGE='docker@sha256:7dcdfc4a20246236f558175182ccace1eb15a41bd3eb119dd2284f393498b7c1'

log() { printf '%s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*" | tee -a "$RESULTS/run.log" >&2; }

# Git Bash path mangling guard: we convert host paths explicitly with cygpath,
# so disable MSYS2 automatic argument path conversion for docker calls.
export MSYS2_ARG_CONV_EXCL='*'
hostp() { cygpath -w "$1"; }

# Run one instrumented workload container.
# usage: run_measured <result-name> <image> <mounts> <network> <inner-command>
#   mounts:  comma-separated list of vol=<name>@<path> or host=<dir>@<path>
#   network: "bridge" (default) or "none"
# The wrapper records start/end time (ms), eth0 rx/tx bytes (start/end/delta),
# per-mount du bytes, and exit code into results/<name>.json; the command's
# stdout/stderr goes to results/<name>.log.
run_measured() {
  local name="$1" image="$2" mounts="$3" network="$4" inner="$5"
  local docker_args=(--name "runx-l1-m-$name" -v "$(hostp "$RESULTS"):/out" -e INNER_CMD="$inner" -e DU_TARGETS="")
  local IFS=','; read -ra vols <<< "$mounts"; unset IFS
  local spec du_targets=()
  for spec in "${vols[@]}"; do
    [ -z "$spec" ] && continue
    local src="${spec%%@*}" path="${spec##*@}"
    case "$src" in
      host=*) docker_args+=(-v "$(hostp "${src#host=}"):$path") ;;
      vol=*)  docker_args+=(-v "${src#vol=}:$path") ;;
      *)      log "bad mount spec: $spec"; return 1 ;;
    esac
    du_targets+=("$path")
  done
  docker_args+=(-e "DU_TARGETS=${du_targets[*]}")
  if [ "$network" = "none" ]; then docker_args+=(--network none); fi
  docker_args+=("$image" sh -c '
    rx0=0; tx0=0
    if [ -r /sys/class/net/eth0/statistics/rx_bytes ]; then
      rx0=$(cat /sys/class/net/eth0/statistics/rx_bytes)
      tx0=$(cat /sys/class/net/eth0/statistics/tx_bytes)
    fi
    t0=$(date +%s%N)
    sh -c "$INNER_CMD" > /out/'"$name"'.log 2>&1; rc=$?
    t1=$(date +%s%N)
    rx1=0; tx1=0
    if [ -r /sys/class/net/eth0/statistics/rx_bytes ]; then
      rx1=$(cat /sys/class/net/eth0/statistics/rx_bytes)
      tx1=$(cat /sys/class/net/eth0/statistics/tx_bytes)
    fi
    du_json=""
    for d in $DU_TARGETS; do
      b=$(du -sb "$d" 2>/dev/null | cut -f1)
      du_json="$du_json\"$d\":${b:-0},"
    done
    du_json="${du_json%,}"
    printf "{\"exit_code\":%d,\"duration_ms\":%d,\"rx_bytes_start\":%s,\"rx_bytes_end\":%s,\"tx_bytes_start\":%s,\"tx_bytes_end\":%s,\"rx_bytes\":%s,\"tx_bytes\":%s,\"mount_bytes\":{%s}}\n" \
      "$rc" "$(( (t1 - t0) / 1000000 ))" "$rx0" "$rx1" "$tx0" "$tx1" "$((rx1-rx0))" "$((tx1-tx0))" "$du_json" \
      > /out/'"$name"'.json
    exit $rc
  ')
  set +e
  docker run "${docker_args[@]}"
  local rc=$?
  set -e
  docker rm -f "runx-l1-m-$name" >/dev/null 2>&1 || true
  log "$name exit=$rc $(cat "$RESULTS/$name.json" 2>/dev/null || echo 'no result json')"
  return 0
}

# dind helpers: bytes via exec inside the dind container (busybox date lacks %N,
# so timing for dind-side steps uses host GNU date in ms).
dind_rx() { docker exec "$1" sh -c 'cat /sys/class/net/eth0/statistics/rx_bytes 2>/dev/null || echo 0'; }
dind_tx() { docker exec "$1" sh -c 'cat /sys/class/net/eth0/statistics/tx_bytes 2>/dev/null || echo 0'; }

start_dind() { # <name>
  local name="$1"
  docker rm -f "$name" >/dev/null 2>&1 || true
  docker run -d --privileged --name "$name" -v "$(hostp "$FIXTURES/oci"):/fixtures:ro" "$DIND_IMAGE" >/dev/null
  for i in $(seq 1 60); do
    if docker exec "$name" docker info >/dev/null 2>&1; then return 0; fi
    sleep 2
  done
  log "ERROR: $name did not become ready"; return 1
}
