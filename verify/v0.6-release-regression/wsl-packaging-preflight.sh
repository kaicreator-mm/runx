#!/usr/bin/env bash
# Q07 packaging preflight (WSL root): proxy transport + apt deps + clone cleanliness
set -u
P=http://127.0.0.1:10808
export https_proxy=$P http_proxy=$P HTTPS_PROXY=$P HTTP_PROXY=$P
export DEBIAN_FRONTEND=noninteractive
TS() { date -u +%FT%TZ; }
echo "[$(TS)] preflight start"

for u in \
  https://dl-cdn.alpinelinux.org/alpine/v3.21/releases/cloud/nocloud_alpine-3.21.0-x86_64-uefi-cloudinit-r0.qcow2.asc \
  https://nodejs.org/dist/v24.21.0/node-v24.21.0-linux-x64-musl.tar.xz \
  https://go.dev/dl/go1.26.8.linux-amd64.tar.gz \
  https://github.com/woodpecker-ci/woodpecker/releases/download/v3.18.1/woodpecker-agent_linux_amd64.tar.gz \
  https://registry.npmjs.org/pnpm/-/pnpm-10.15.1.tgz ; do
  code=$(curl -sIL -m 25 -o /dev/null -w '%{http_code}' "$u" || echo curl_err_$?)
  echo "PROBE $code $u"
done

echo "== apt deps =="
apt-get update -qq 2>&1 | tail -2
apt-get install -y -qq qemu-utils gdisk parted e2fsprogs rsync gnupg curl python3 2>&1 | tail -3
echo APT_EXIT=$?
qemu-img --version | head -1
sgdisk --version | head -1
parted --version | head -1 | cut -c1-40

echo "== clone state =="
cd /home/q07rel/runx-q07rel
git status --porcelain | head -5
echo "PORCELAIN_LINES=$(git status --porcelain | wc -l)"
git rev-parse HEAD
echo "[$(TS)] preflight end"
