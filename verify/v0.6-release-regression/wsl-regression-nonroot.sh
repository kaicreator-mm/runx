#!/usr/bin/env bash
# Q07 release-regression: full vitest run as dedicated NON-ROOT user q07rel (uid 1001)
set -u
TS() { date -u +%FT%TZ; }
echo "[$(TS)] nonroot full regression start (user q07rel uid 1001)"
su - q07rel -c 'export npm_config_registry=https://registry.npmmirror.com; cd ~/runx-q07rel && node -v && node node_modules/vitest/vitest.mjs run 2>&1 | tee /home/q07rel/regression-nonroot.log; echo VITEST_EXIT=${PIPESTATUS[0]}'
echo "[$(TS)] nonroot full regression end"
