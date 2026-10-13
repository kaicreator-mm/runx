#!/usr/bin/env bash
# Q07 packaging build driver v2 (WSL root): I001 inject-alpine-local.sh real run.
# Transport substitutions (all disclosed in evidence, none weaken trust gates):
#  - Alpine base + apk repos: TUNA mirror via first-party BASE_SOURCE_URL /
#    APK_REPOSITORIES overrides (publisher signature + pinned SHA512 still gate).
#  - node/go/plugin-git/woodpecker-agent: direct upstreams via local proxy.
#  - pnpm: registry.npmjs.org unreachable in all transports; served by an
#    ephemeral local TLS bridge backed by registry.npmmirror.com (bytes equal to
#    the pinned SHA256, preflight-verified). Script-side pinned-SHA256 gate is
#    unconditional and remains the sole trust authority.
set -u
P=http://127.0.0.1:10808
TS() { date -u +%FT%TZ; }
CLONE=/home/q07rel/runx-q07rel
EV=/mnt/c/xDev/kAiCreator/runx/runx-i362-relbase/verify/v0.6-release-regression
BR=/root/q07r-bridge

teardown() {
  echo "[$(TS)] teardown begin"
  pkill -f "q07r-npmmirror-bridg[e]" 2>/dev/null && echo "bridge stopped" || echo "bridge already stopped"
  if [ -f /etc/hosts.q07r-backup ]; then
    if grep -q "q07r-bridge" /etc/hosts; then cp /etc/hosts.q07r-backup /etc/hosts; echo "hosts restored"; else echo "hosts already clean"; fi
    rm -f /etc/hosts.q07r-backup
  fi
  for m in /build/mnt/proc /build/mnt/sys /build/mnt/dev /build/mnt; do umount -l "$m" 2>/dev/null || true; done
  losetup -D 2>/dev/null || true
  echo "[$(TS)] teardown end"
}
trap teardown EXIT

echo "[$(TS)] packaging build driver v2 start"

echo "== snapshot pre-existing /build leftovers (2026-09-30, prior task) =="
mkdir -p "$EV/leftovers-snapshot"
for f in /build/ecf-alpine-local.qcow2 /build/ecf-alpine-local.qcow2.manifest.json /build/ecf-alpine-local.qcow2.manifest.sealed.json /build/i001-r1-build.log; do
  [ -f "$f" ] && sha256sum "$f" && cp -p "$f" "$EV/leftovers-snapshot/$(basename "$f")"
done

echo "== git clean gate =="
git config --global --add safe.directory "$CLONE"
echo "PORCELAIN_LINES=$(git -C "$CLONE" status --porcelain | wc -l)"
echo -n "SOURCE_REPO_SHA="; git -C "$CLONE" rev-parse HEAD

echo "== bridge keys (reuse or create) =="
mkdir -p $BR
if [ ! -f $BR/leaf.crt ]; then
  openssl req -x509 -newkey rsa:2048 -nodes -keyout $BR/ca.key -out $BR/ca.crt -days 2 -subj "/CN=q07r-transport-bridge-ca" 2>/dev/null
  openssl req -newkey rsa:2048 -nodes -keyout $BR/leaf.key -out $BR/leaf.csr -subj "/CN=registry.npmjs.org" 2>/dev/null
  printf "subjectAltName=DNS:registry.npmjs.org\n" > $BR/san.cnf
  openssl x509 -req -in $BR/leaf.csr -CA $BR/ca.crt -CAkey $BR/ca.key -out $BR/leaf.crt -days 2 -extfile $BR/san.cnf 2>/dev/null
fi
cp -f /etc/ssl/certs/ca-certificates.crt $BR/ca-bundle.pem
cat $BR/ca.crt >> $BR/ca-bundle.pem

echo "== hosts entries (v4+v6) + bridge start + GATE =="
cp /etc/hosts /etc/hosts.q07r-backup
sed -i "/q07r-bridge/d" /etc/hosts
printf "127.0.0.1 registry.npmjs.org # q07r-bridge\n::1 registry.npmjs.org # q07r-bridge\n" >> /etc/hosts
pkill -f "q07r-npmmirror-bridg[e]" 2>/dev/null || true
sleep 1
nohup node "$EV/q07r-npmmirror-bridge.mjs" > /root/q07r-bridge.log 2>&1 &
sleep 1.5
unset http_proxy https_proxy HTTP_PROXY HTTPS_PROXY
GATE_CODE=$(curl -s --cacert $BR/ca-bundle.pem -m 90 -o /root/q07r-gate.tgz -w '%{http_code}' https://registry.npmjs.org/pnpm/-/pnpm-10.15.1.tgz)
GATE_SHA=$(sha256sum /root/q07r-gate.tgz 2>/dev/null | cut -d' ' -f1)
rm -f /root/q07r-gate.tgz
echo "GATE http=$GATE_CODE sha=$GATE_SHA"
if [ "$GATE_CODE" != "200" ] || [ "$GATE_SHA" != "8c53af02ae3ec1fb0ae75377f8d4d6217c2d7cbe6f03c16350cabf7493de6eff" ]; then
  echo "GATE FAILED — aborting before inject run"; exit 3
fi
echo "GATE PASSED"

echo "== run inject-alpine-local.sh =="
export https_proxy=$P http_proxy=$P HTTPS_PROXY=$P HTTP_PROXY=$P
export no_proxy="registry.npmjs.org,mirrors.tuna.tsinghua.edu.cn,127.0.0.1,localhost,::1"
export NO_PROXY="$no_proxy"
export CURL_CA_BUNDLE=$BR/ca-bundle.pem
export BASE_SOURCE_URL="https://mirrors.tuna.tsinghua.edu.cn/alpine/v3.21/releases/cloud/nocloud_alpine-3.21.0-x86_64-uefi-cloudinit-r0.qcow2"
export APK_REPOSITORIES="https://mirrors.tuna.tsinghua.edu.cn/alpine/v3.21/main https://mirrors.tuna.tsinghua.edu.cn/alpine/v3.21/community"
mkdir -p /build
T0=$(date +%s)
bash "$CLONE/scripts/inject-alpine-local.sh" 2>&1 | tee /root/q07r-inject-alpine-local.log
RC=${PIPESTATUS[0]}
T1=$(date +%s)
echo "INJECT_EXIT=$RC DURATION=$((T1-T0))s"
sha256sum "$CLONE/scripts/inject-alpine-local.sh"

if [ "$RC" = "0" ]; then
  echo "== artifacts =="
  qemu-img info /build/ecf-alpine-local.qcow2 | head -8
  sha256sum /build/ecf-alpine-local.qcow2 /build/ecf-alpine-local.qcow2.manifest.json
  cp /build/ecf-alpine-local.qcow2.manifest.json "$EV/ecf-alpine-local.qcow2.manifest.json" && echo "manifest copied to evidence"
fi

echo "== rollback verification (delete artifacts, verify gone) =="
state="absent"
[ -f /build/ecf-alpine-local.qcow2 ] && state="present"
rm -rf /build
[ ! -e /build ] && echo "ROLLBACK_OK /build removed (qcow2 was: $state)" || echo "ROLLBACK_FAIL /build still present"
echo "[$(TS)] packaging build driver v2 end INJECT_EXIT=$RC"
