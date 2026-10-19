#!/usr/bin/env bash
# Q07: copy evidence logs from WSL into the evidence dir + final hygiene checks
set -u
EV=/mnt/c/xDev/kAiCreator/runx/runx-i362-relbase/verify/v0.6-release-regression
TS() { date -u +%FT%TZ; }

mkdir -p "$EV/logs"
cp /home/q07rel/install.log "$EV/logs/install.log" 2>/dev/null
cp /home/q07rel/regression-nonroot.log "$EV/logs/regression-nonroot.log" 2>/dev/null
cp /root/regression-root-t08.log "$EV/logs/regression-root-t08.log" 2>/dev/null
cp /root/q07r-inject-alpine-local.log "$EV/logs/inject-alpine-local.log" 2>/dev/null
cp /root/q07r-i001-static.log "$EV/logs/i001-static.log" 2>/dev/null
cp /root/q07r-bridge.log "$EV/logs/bridge.log" 2>/dev/null
cp /root/q07r-pack.log "$EV/logs/pack.log" 2>/dev/null
echo "logs copied:"; ls -la "$EV/logs/"

echo "== hygiene: q07r residue =="
pkill -f "q07r-npmmirror-bridg[e]" 2>/dev/null && echo bridge-killed || echo bridge-none
grep -c "q07r-bridge" /etc/hosts || echo "hosts clean"
ls -d /build 2>/dev/null || echo "/build absent"
rm -rf /root/q07r-bridge
rm -f /root/q07r-pnpm-via-bridge.tgz /root/q07r-gate.tgz
rm -rf /home/q07rel/pack-out
echo "bridge key material + pack-out removed"
ls /root/ | grep -E "q07r|regression" || true
echo "== docker state both engines =="
docker ps --format '{{.Names}} {{.Status}}' 2>/dev/null | head -5
echo "[$(TS)] evidence copy + hygiene done"
