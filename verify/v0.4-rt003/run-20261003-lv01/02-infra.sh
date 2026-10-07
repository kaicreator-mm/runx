#!/usr/bin/env bash
# RT003-P5 run-20261003-lv01 — step 02: throwaway loopback registry:2 + docker-container buildx builder.
# Pattern reused from verify/v0.4-rt002/run-20261002-01/06b-real-tuple-infra.txt.
# Run with cwd=/root/runx-rt003-p5.  arg1 = run dir (absolute).
set -euo pipefail
RUN="${1:?run dir required}"
LOG="$RUN/02-infra.txt"
{
  echo "=== RT003-P5 infra — registry + builder ($(date -u +%FT%TZ)) ==="
  echo "--- pre-existing containers (for the record; woodpecker/gitea are unrelated local services) ---"
  docker ps -a --format '{{.Names}} {{.Ports}} {{.Status}}'
  echo "--- throwaway registry:2 on loopback 5000, no TLS, no auth ---"
  docker pull registry:2
  docker run -d --name runx-rt003-p5-registry -p 127.0.0.1:5000:5000 registry:2
  sleep 3
  node -e 'fetch("http://127.0.0.1:5000/v2/").then(async r=>{console.log(await r.text(), "<- registry API OK, HTTP", r.status); if(!r.ok) process.exit(1)}).catch(e=>{console.error(e.message);process.exit(1)})'
  docker inspect --format 'registry image={{.Config.Image}} id={{.Image}}' runx-rt003-p5-registry
  echo "--- buildx builder (docker-container, network=host, insecure loopback registry) ---"
  cat > /tmp/buildkitd-rt003-p5.toml <<'EOF2'
[registry."127.0.0.1:5000"]
  http = true
EOF2
  cat /tmp/buildkitd-rt003-p5.toml
  docker buildx create --name runx-rt003-p5-builder --driver docker-container --driver-opt network=host --buildkitd-config /tmp/buildkitd-rt003-p5.toml
  docker buildx inspect --bootstrap runx-rt003-p5-builder
  echo "--- harness module resolution: @ecf/contracts symlink (runtime-only, removed before the evidence commit) ---"
  mkdir -p "$RUN/node_modules/@ecf"
  ln -sfn "$PWD/packages/contracts" "$RUN/node_modules/@ecf/contracts"
  ls -l "$RUN/node_modules/@ecf/"
  echo "exit=0"
} 2>&1 | tee "$LOG"
