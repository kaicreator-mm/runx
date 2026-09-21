#!/usr/bin/env bash
# prepare-woodpecker-image.sh — run ONCE inside a fresh cloud instance (via the
# console VNC/WebShell, or as a first-boot job) BEFORE baking it into a Node
# Image from the admin UI (镜像 → 从运行实例构建镜像).
#
# Result: an image where elastic woodpecker-agent VMs start in seconds —
# docker pre-installed, the digest-pinned agent image and common pipeline
# images pre-pulled. The per-instance bootstrap (user-data) still applies the
# lease SSH port and starts the agent; everything here is version-stable prep.
#
# Usage:  WOODPECKER_AGENT_IMAGE=<pinned-ref> ./prepare-woodpecker-image.sh
#         (default matches Woodpecker 3.18.1, live-verified digest)
set -euo pipefail

WOODPECKER_AGENT_IMAGE="${WOODPECKER_AGENT_IMAGE:-woodpeckerci/woodpecker-agent:v3.18.1@sha256:73ee7cc63161b40bfefa4a26eae45c518a09124ab34f7e3c5e781df85e1ba4ac}"

export DEBIAN_FRONTEND=noninteractive
echo "== docker =="
if ! command -v docker >/dev/null 2>&1; then
  apt-get update -qq
  apt-get install -y -qq ca-certificates curl gnupg >/dev/null
  install -m 0755 -d /etc/apt/keyrings
  curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
  chmod a+r /etc/apt/keyrings/docker.asc
  echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu $(. /etc/os-release && echo $VERSION_CODENAME) stable" > /etc/apt/sources.list.d/docker.list
  apt-get update -qq && apt-get install -y -qq docker-ce docker-ce-cli containerd.io >/dev/null
fi
docker version --format 'docker {{.Server.Version}} ready'

echo "== pre-pull agent image (digest-pinned) =="
docker pull -q "$WOODPECKER_AGENT_IMAGE"

echo "== pre-pull common pipeline images (best-effort) =="
for img in woodpeckerci/plugin-git:2.6.1 alpine:3.21; do
  docker pull -q "$img" 2>/dev/null || echo "skip $img (pull failed, non-fatal)"
done

echo "== cleanup for imaging =="
docker image prune -f >/dev/null 2>&1 || true
apt-get clean || true

echo "OK: image prepared (docker + agent ${WOODPECKER_AGENT_IMAGE%%@*})."
echo "Now bake it: 管理端 → 镜像 → 从运行实例构建镜像."
