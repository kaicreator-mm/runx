#!/usr/bin/env bash
# Q03-E3-SUCCESSOR (#362 RELEASE-HOLD remediation #2) WSL Ubuntu preparation.
# Real Linux host with native dockerd, nftables, squid — ALL resources for this
# run use the q03r_ prefix / 13138 port / 10.220.79.x + 172.31.79.0/24 space,
# fully independent from the #358 predecessor (13128 / 10.220.53.x) and from
# sibling agents (q02f_/q06p_/q07r_).
#
# Run as:
#   MSYS_NO_PATHCONV=1 wsl.exe -d Ubuntu -u root -- bash \
#     /mnt/c/xDev/kAiCreator/runx/runx-i362-q03route/verify/v0.6-nfs-host-route/wsl-setup.sh
set -euo pipefail
MIRROR=/mnt/c/xDev/kAiCreator/_mirror/runx.git
HOME_DIR="$HOME/runx-q03r"
COMMIT=a3da87687ceb7cde2ccbe88b2c3515e0c3b86825

echo "== identity =="
uname -a
docker version --format 'docker {{.Server.Version}}'
nft --version
id -u
node -v

echo "== clone at exact commit =="
if [ ! -d "$HOME_DIR" ]; then
  git -c safe.directory="$MIRROR" clone --quiet "$MIRROR" "$HOME_DIR"
fi
git -C "$HOME_DIR" -c safe.directory="$MIRROR" fetch --quiet "$MIRROR" "$COMMIT"
git -C "$HOME_DIR" checkout --quiet --detach "$COMMIT"
echo "HEAD=$(git -C "$HOME_DIR" rev-parse HEAD)"
echo "TREE=$(git -C "$HOME_DIR" rev-parse HEAD^{tree})"

echo "== deps =="
cd "$HOME_DIR"
pnpm install --frozen-lockfile --registry=https://registry.npmmirror.com 2>&1 | tail -1

echo "== tools =="
command -v squid nft node dig curl
/usr/sbin/squid -v 2>&1 | head -1

echo "== images (all pre-existing, no network pull needed) =="
docker image inspect busybox@sha256:bdf57e528e45e4433820e045b29b4597825a1c9e38353532d90a01445013f82e \
  --format 'busybox pinned digest OK {{.Id}}' 2>/dev/null || {
  echo "busybox pinned digest missing locally; pulling"
  docker pull -q busybox@sha256:bdf57e528e45e4433820e045b29b4597825a1c9e38353532d90a01445013f82e
}
docker image inspect q05-ganesha:latest --format 'q05-ganesha base image OK {{.Id}}'
# ganesha image recipe (from Q05 evidence, recorded here so this run is
# self-describing): ubuntu 24.04 + `apt-get install -y --no-install-recommends
# nfs-ganesha nfs-ganesha-vfs rpcbind` (nfs-ganesha-vfs is REQUIRED: without it
# ganesha logs INITIALIZED but exports nothing). The same image carries
# nfs-common (mount.nfs4) and is therefore also the NFS client probe base.
docker run --rm q05-ganesha:latest sh -c 'dpkg -l nfs-ganesha nfs-ganesha-vfs nfs-common rpcbind 2>/dev/null | grep ^ii | wc -l'

echo "== shared host state (before) =="
docker ps --format '{{.Names}}' | sort | head -20
echo SETUP_DONE
