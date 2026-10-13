#!/usr/bin/env bash
# Q03 (#358) WSL Ubuntu preparation — real Linux host with native dockerd, nft,
# squid. Run as: wsl.exe -d Ubuntu -u root -- bash /mnt/c/xDev/kAiCreator/runx/runx-i358-q03val/verify/v0.6-buildkit-egress/wsl-setup.sh
set -euo pipefail
MIRROR=/mnt/c/xDev/kAiCreator/_mirror/runx.git
HOME_DIR="$HOME/runx-q03"
COMMIT=676fbc1bf8c38c13c0e96ef8582e0c9a267eb4d6

echo "== identity =="
uname -a
docker version --format 'docker {{.Server.Version}}'
nft --version
id -u

echo "== clone at exact commit =="
if [ ! -d "$HOME_DIR" ]; then
  git -c safe.directory="$MIRROR" clone --quiet "$MIRROR" "$HOME_DIR"
fi
git -C "$HOME_DIR" -c safe.directory="$MIRROR" fetch --quiet "$MIRROR" "$COMMIT"
git -C "$HOME_DIR" checkout --quiet --detach "$COMMIT"
git -C "$HOME_DIR" rev-parse HEAD
git -C "$HOME_DIR" rev-parse HEAD^{tree}

echo "== deps =="
cd "$HOME_DIR"
pnpm install --frozen-lockfile --registry=https://registry.npmmirror.com 2>&1 | tail -1

echo "== tools =="
dpkg -s squid squidclient >/dev/null 2>&1 || apt-get update -qq && apt-get install -y -qq squid squidclient curl >/dev/null 2>&1 || true
command -v squid squidclient curl

echo "== images =="
docker pull -q busybox@sha256:bdf57e528e45e4433820e045b29b4597825a1c9e38353532d90a01445013f82e >/dev/null && echo busybox_digest_ok
echo SETUP_DONE
