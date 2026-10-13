#!/usr/bin/env bash
# Q07: bridge standalone validation + canary hosts check + cli pack (root)
set -u
TS() { date -u +%FT%TZ; }
EV=/mnt/c/xDev/kAiCreator/runx/runx-i362-relbase/verify/v0.6-release-regression
BR=/root/q07r-bridge

echo "== canary hosts lookup check =="
grep -q "q07r-canary" /etc/hosts || printf "127.0.0.1 q07r-canary.test\n" >> /etc/hosts
getent ahostsv4 q07r-canary.test | head -2
echo "canary_rc=$?"
sed -i "/q07r-canary/d" /etc/hosts
echo "canary removed"

echo "== existing npmjs entry resolution =="
getent ahostsv4 registry.npmjs.org | head -3

echo "== bridge v2 standalone =="
pkill -f "q07r-npmmirror-bridg[e]" 2>/dev/null || true
sleep 1
nohup node "$EV/q07r-npmmirror-bridge.mjs" > /root/q07r-bridge.log 2>&1 &
sleep 1.5
for i in 1 2 3; do
  unset http_proxy https_proxy HTTP_PROXY HTTPS_PROXY
  code=$(curl -s --cacert $BR/ca.crt -m 90 -o /root/q07r-pnpm-try$i.tgz -w '%{http_code}' https://registry.npmjs.org/pnpm/-/pnpm-10.15.1.tgz)
  echo "try$i http=$code sha=$(sha256sum /root/q07r-pnpm-try$i.tgz 2>/dev/null | cut -d' ' -f1)"
  rm -f /root/q07r-pnpm-try$i.tgz
done
pgrep -f "q07r-npmmirror-bridg[e]" >/dev/null && echo "bridge alive after 3 requests" || echo "bridge DIED"
echo "bridge log:"; cat /root/q07r-bridge.log
pkill -f "q07r-npmmirror-bridg[e]" 2>/dev/null || true

echo "== cli pack as q07rel (via root su) =="
rm -rf /home/q07rel/pack-out
su - q07rel -c 'cd ~/runx-q07rel/packages/cli && export npm_config_registry=https://registry.npmmirror.com && mkdir -p /home/q07rel/pack-out && pnpm pack --pack-destination /home/q07rel/pack-out' > /root/q07r-pack.log 2>&1
echo "PACK_EXIT=$?"
tail -12 /root/q07r-pack.log
ls -la /home/q07rel/pack-out/ 2>/dev/null
for t in /home/q07rel/pack-out/*.tgz; do
  [ -f "$t" ] && echo "== contents: $t ==" && tar -tzf "$t" && sha256sum "$t"
done
echo "[$(TS)] bridge+pack diagnostic end"
