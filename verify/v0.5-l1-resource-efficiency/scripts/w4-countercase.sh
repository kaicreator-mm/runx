#!/usr/bin/env bash
# W4 — counter-cases: workloads where an additional runx-managed cache layer
# would add disk/network amplification or negligible value because native
# mechanisms already deduplicate.
#   CC1: pnpm content-addressed store with hardlinks — two projects sharing
#        one store: physical bytes stay flat while logical bytes double.
#   CC2: tiny single-package npm install — cache stores bytes whose re-fetch
#        cost is trivial (negative/negligible cache value).
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

log "W4: counter-case workload start"

# ---- pnpm setup (tooling download excluded from measured steps) ----
docker volume rm -f runx-l1-pnpm-store runx-l1-corepack-cache >/dev/null 2>&1 || true
docker run --rm --name runx-l1-m-pnpm-setup \
  -v runx-l1-corepack-cache:/root/.cache/node \
  "$NODE_IMAGE" sh -c 'corepack enable && corepack prepare pnpm@10.18.3 --activate && pnpm --version' \
  > "$RESULTS/pnpm-setup.log" 2>&1
log "pnpm setup: $(tail -1 "$RESULTS/pnpm-setup.log")"

# CC1 project 1 (cold store)
run_measured cc1-pnpm-project1 "$NODE_IMAGE" \
  "vol=runx-l1-pnpm-store@/pnpm-store,vol=runx-l1-corepack-cache@/root/.cache/node,host=$FIXTURES/node@/src" \
  bridge 'corepack enable && corepack prepare pnpm@10.18.3 --activate >/dev/null 2>&1; \
    cp -r /src /work1 && cd /work1 && rm -f package-lock.json && \
    pnpm config set store-dir /pnpm-store && \
    pnpm install --reporter=silent && \
    du -sb /pnpm-store > /out/cc1-p1-store-bytes.txt; \
    du -sb --apparent-size /work1/node_modules > /out/cc1-p1-nodemod-logical.txt'

# CC1 project 2: identical dependency set, fresh node_modules, same store
run_measured cc1-pnpm-project2 "$NODE_IMAGE" \
  "vol=runx-l1-pnpm-store@/pnpm-store,vol=runx-l1-corepack-cache@/root/.cache/node,host=$FIXTURES/node@/src" \
  bridge 'corepack enable && corepack prepare pnpm@10.18.3 --activate >/dev/null 2>&1; \
    cp -r /src /work2 && cd /work2 && rm -f package-lock.json && sed -i "s/runx-l1-node-fixture/runx-l1-node-fixture-p2/" package.json && \
    pnpm config set store-dir /pnpm-store && \
    pnpm install --reporter=silent && \
    du -sb /pnpm-store > /out/cc1-p2-store-bytes.txt; \
    du -sb --apparent-size /work2/node_modules > /out/cc1-p2-nodemod-logical.txt; \
    du -sb /pnpm-store /work1-does-not-exist 2>/dev/null || true'

log "CC1: store after p1=$(cat "$RESULTS/cc1-p1-store-bytes.txt" 2>/dev/null) after p2=$(cat "$RESULTS/cc1-p2-store-bytes.txt" 2>/dev/null)"

# CC2 tiny package: cold vs warm
docker volume rm -f runx-l1-npm-tiny >/dev/null 2>&1 || true
TINY='mkdir -p /work && cd /work && echo "{\"name\":\"tiny\",\"version\":\"1.0.0\",\"dependencies\":{\"is-odd\":\"3.0.1\"}}" > package.json && npm install --no-audit --no-fund --loglevel=error'
run_measured cc2-tiny-cold "$NODE_IMAGE" "vol=runx-l1-npm-tiny@/root/.npm" bridge "$TINY"
for i in 1 2; do
  run_measured "cc2-tiny-warm-$i" "$NODE_IMAGE" "vol=runx-l1-npm-tiny@/root/.npm" bridge "$TINY"
done

docker volume rm -f runx-l1-pnpm-store runx-l1-corepack-cache runx-l1-npm-tiny >/dev/null 2>&1 || true
log "W4: counter-case workload done"
