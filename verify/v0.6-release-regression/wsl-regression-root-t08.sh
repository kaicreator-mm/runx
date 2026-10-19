#!/usr/bin/env bash
# Q07 release-regression: ROOT posture reproduction of store-single-active T08 READONLY
# Runs the exact test file as uid 0 in the same clean clone, full output captured.
set -u
TS() { date -u +%FT%TZ; }
echo "[$(TS)] root T08 reproduction start (user $(id -un) uid $(id -u))"
cd /home/q07rel/runx-q07rel
node -v
node node_modules/vitest/vitest.mjs run packages/control-plane/test/store-single-active.test.ts 2>&1 | tee /root/regression-root-t08.log
echo "VITEST_EXIT=${PIPESTATUS[0]}"
# who owns the clone after a root run (contamination check)
ls -ld node_modules/.vite node_modules/.vitest 2>/dev/null | head -4
echo "[$(TS)] root T08 reproduction end"
