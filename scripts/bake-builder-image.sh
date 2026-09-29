#!/usr/bin/env bash
# bake-builder-image.sh — run ONCE inside a fresh cloud instance, then bake the
# instance into an ECS custom image (CreateImage). Everything the elastic
# woodpecker workers need to boot FAST:
#
#  1. docker runtime — for PIPELINE STEPS ONLY (the agent itself runs as a
#     host systemd service; no agent container, no socket mount)
#  2. woodpecker-agent BINARY + pre-enabled systemd unit (v3.18.1, matching
#     the server; WOODPECKER_BACKEND=docker comes from the lease env file)
#  3. kaicreator/builder OCI image (node 24 + go + python3 + git) built
#     locally — workflows reference it in steps with pull: false
#  4. plugin-git:2.10.1 + common step base images pre-pulled
#
# Usage: WOODPECKER_AGENT_VERSION=v3.18.1 ./bake-builder-image.sh
set -euo pipefail

WOODPECKER_AGENT_VERSION="${WOODPECKER_AGENT_VERSION:-v3.18.1}"
BUILDER_TAG="${BUILDER_TAG:-kaicreator/builder:1.0}"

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

echo "== woodpecker-agent binary + host systemd unit =="
install -m 0755 -d /usr/local/bin
curl -fsSL "https://github.com/woodpecker-ci/woodpecker/releases/download/${WOODPECKER_AGENT_VERSION}/woodpecker-agent_linux_amd64.tar.gz" \
  | tar xz -C /usr/local/bin woodpecker-agent
/usr/local/bin/woodpecker-agent --version
cat > /etc/systemd/system/ecf-woodpecker-agent.service <<'EOF'
[Unit]
Description=ECF woodpecker agent (host) — pipeline steps via docker
Requires=docker.service
After=network-online.target docker.service

[Service]
Type=simple
EnvironmentFile=/etc/ecf-agent/env
ExecStart=/usr/local/bin/woodpecker-agent
Restart=on-failure
RestartSec=3s

[Install]
WantedBy=multi-user.target
EOF
systemctl daemon-reload
systemctl enable ecf-woodpecker-agent

echo "== pre-pull plugin + step bases (agent image NOT needed — host binary) =="
for img in woodpeckerci/plugin-git:2.10.1 alpine:3.21 node:24-alpine python:3.12-alpine; do
  docker pull -q "$img" || echo "skip $img (pull failed, non-fatal)"
done

echo "== build ${BUILDER_TAG} (node24 + go + python3 + git, alpine) =="
install -d /opt/builder
cat > /opt/builder/Dockerfile <<'EOF'
# kaicreator-mm unified CI builder — verified live on 2026-09-27:
#   node: domain-harness npm ci (real project) OK
#   go: dependency fetch + build OK
#   python: musllinux wheels (orjson/cryptography) OK
#   git: private repo clone OK
FROM node:24-alpine
RUN apk add --no-cache git go python3 py3-pip make g++ musl-dev bash curl \
    openssh-client tar xz
RUN corepack enable pnpm
WORKDIR /workspace
EOF
docker build -q -t "$BUILDER_TAG" /opt/builder
docker run --rm "$BUILDER_TAG" sh -c 'node -v && go version && python3 -V && git --version && echo BUILDER-SELFTEST-OK'

echo "== cleanup for imaging =="
docker builder prune -af >/dev/null 2>&1 || true
apt-get clean || true
# CRITICAL (live-observed 2026-09-27): snapshotting /var/lib/docker while the
# daemon runs loses every baked image layer on the next boot — the new VM's
# docker comes up empty. Stop docker (and its socket) and sync before the
# snapshot so the image store is quiescent on disk.
systemctl stop docker.socket docker 2>/dev/null || true
sync
echo "OK: instance prepared (host agent@systemd + builder ${BUILDER_TAG} + step bases)."
echo "Now bake it: CreateImage from this instance."
