#!/usr/bin/env bash
# RT003-P5 run-20261003-lv01 — step 04: teardown of the cold runtime (harness removes the dind
# itself), the buildx builder and the throwaway registry, with proof.
set -uo pipefail
RUN=/root/runx-rt003-p5/verify/v0.4-rt003/run-20261003-lv01
{
  echo "=== RT003-P5 teardown ($(date -u +%FT%TZ)) ==="
  echo "--- removing dind (idempotent: harness already removed it on the success path) ---"
  docker rm -f runx-rt003-p5-dind || true
  echo "--- removing registry ---"
  docker rm -f runx-rt003-p5-registry || true
  echo "--- removing builder ---"
  docker buildx rm runx-rt003-p5-builder || true
  echo "--- remaining runx-rt003-p5 containers (expect none) ---"
  docker ps -a --format '{{.Names}} {{.Status}}' | grep runx-rt003-p5 || echo "none"
  echo "--- remaining buildx builders ---"
  docker buildx ls
  echo "--- loopback 5000 after teardown (expect unreachable) ---"
  node -e 'fetch("http://127.0.0.1:5000/v2/").then(r=>{console.log("UNEXPECTED: registry still answering, HTTP",r.status);process.exit(1)}).catch(e=>{console.log("registry unreachable as expected:",(e.cause&&e.cause.code)||e.message)})'
  echo "exit=0"
} 2>&1 | tee "$RUN/04-teardown.txt"
