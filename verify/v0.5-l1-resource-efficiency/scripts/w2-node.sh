#!/usr/bin/env bash
# W2 — Node workload: lockfile-pinned npm ci, native npm cache counterfactual.
# Worker A = volume runx-l1-npm-cache-a; replacement worker B = fresh volume
# runx-l1-npm-cache-b. Measures origin bytes (container eth0 rx), native cache
# bytes (du), cold/warm duration, eviction re-fetch, upstream-unavailability.
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

SETUP="cp -r /src /work && cd /work"
NPM_CI="npm ci --no-audit --no-fund --loglevel=info"

log "W2: node workload start"

# ---- cold, worker A (empty npm cache) ----
docker volume rm -f runx-l1-npm-cache-a >/dev/null 2>&1 || true
run_measured node-cold-a "$NODE_IMAGE" \
  "vol=runx-l1-npm-cache-a@/root/.npm,host=$FIXTURES/node@/src" \
  bridge "$SETUP && $NPM_CI"

# ---- warm, same worker A, x3 (npm ci recreates node_modules each run) ----
for i in 1 2 3; do
  run_measured "node-warm-a-$i" "$NODE_IMAGE" \
    "vol=runx-l1-npm-cache-a@/root/.npm,host=$FIXTURES/node@/src" \
    bridge "$SETUP && $NPM_CI"
done

# ---- replacement worker B (fresh cache volume) ----
docker volume rm -f runx-l1-npm-cache-b >/dev/null 2>&1 || true
run_measured node-cold-b-replacement "$NODE_IMAGE" \
  "vol=runx-l1-npm-cache-b@/root/.npm,host=$FIXTURES/node@/src" \
  bridge "$SETUP && $NPM_CI"

# ---- controlled eviction on worker A, then re-fetch ----
docker volume rm -f runx-l1-npm-cache-a >/dev/null 2>&1
run_measured node-evicted-refetch-a "$NODE_IMAGE" \
  "vol=runx-l1-npm-cache-a@/root/.npm,host=$FIXTURES/node@/src" \
  bridge "$SETUP && $NPM_CI"

# ---- upstream unavailability (network none) ----
# cold + no network: must fail
run_measured node-offline-cold "$NODE_IMAGE" \
  "host=$FIXTURES/node@/src" \
  none "$SETUP && $NPM_CI"
# warm cache + explicit offline mode: should succeed from native cache alone
run_measured node-offline-warm "$NODE_IMAGE" \
  "vol=runx-l1-npm-cache-a@/root/.npm,host=$FIXTURES/node@/src" \
  none "$SETUP && npm ci --no-audit --no-fund --offline"
# warm cache + default mode + no network: truthful behavior of npm defaults
run_measured node-offline-warm-default "$NODE_IMAGE" \
  "vol=runx-l1-npm-cache-a@/root/.npm,host=$FIXTURES/node@/src" \
  none "$SETUP && $NPM_CI"

# ---- npm cache composition: content-v2 = exact downloaded tarball bodies
# (cacache keys content by the same sha512 integrity as the lockfile), so
# content-v2 bytes are the origin artifact-body bytes; the cold-run rx delta
# minus body bytes bounds metadata/control+TLS overhead. ----
docker run --rm -v runx-l1-npm-cache-a:/c node:22-bookworm-slim sh -c \
  'echo "{\"total\":$(du -sb /c|cut -f1),\"content_v2\":$(du -sb /c/_cacache/content-v2|cut -f1),\"index_v5\":$(du -sb /c/_cacache/index-v5|cut -f1),\"logs\":$(du -sb /c/_logs 2>/dev/null|cut -f1||echo 0)}"' \
  > "$RESULTS/npm-cache-composition.json"
log "W2: npm cache composition $(cat "$RESULTS/npm-cache-composition.json")"

log "W2: node workload done"
