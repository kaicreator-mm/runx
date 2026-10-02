#!/usr/bin/env bash
# W3 — Python workload: pinned pip install, native pip HTTP/wheel cache
# counterfactual. Worker A = volume runx-l1-pip-cache-a; replacement worker B =
# fresh volume runx-l1-pip-cache-b.
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

PIP_INSTALL="pip install --root-user-action=ignore --disable-pip-version-check --no-input -r /src/requirements.txt"

log "W3: python workload start"

# ---- cold, worker A (empty pip cache) ----
docker volume rm -f runx-l1-pip-cache-a >/dev/null 2>&1 || true
run_measured python-cold-a "$PYTHON_IMAGE" \
  "vol=runx-l1-pip-cache-a@/root/.cache/pip,host=$FIXTURES/python@/src" \
  bridge "$PIP_INSTALL"

# ---- warm, same worker A, x3 (fresh site-packages each run: new container) ----
for i in 1 2 3; do
  run_measured "python-warm-a-$i" "$PYTHON_IMAGE" \
    "vol=runx-l1-pip-cache-a@/root/.cache/pip,host=$FIXTURES/python@/src" \
    bridge "$PIP_INSTALL"
done

# ---- replacement worker B (fresh cache volume) ----
docker volume rm -f runx-l1-pip-cache-b >/dev/null 2>&1 || true
run_measured python-cold-b-replacement "$PYTHON_IMAGE" \
  "vol=runx-l1-pip-cache-b@/root/.cache/pip,host=$FIXTURES/python@/src" \
  bridge "$PIP_INSTALL"

# ---- controlled eviction on worker A, then re-fetch ----
docker volume rm -f runx-l1-pip-cache-a >/dev/null 2>&1
run_measured python-evicted-refetch-a "$PYTHON_IMAGE" \
  "vol=runx-l1-pip-cache-a@/root/.cache/pip,host=$FIXTURES/python@/src" \
  bridge "$PIP_INSTALL"

# ---- upstream unavailability (network none) ----
# cold + no network: must fail
run_measured python-offline-cold "$PYTHON_IMAGE" \
  "host=$FIXTURES/python@/src" \
  none "$PIP_INSTALL"
# warm cache + no network: pip still resolves against the index — measure truth
run_measured python-offline-warm "$PYTHON_IMAGE" \
  "vol=runx-l1-pip-cache-a@/root/.cache/pip,host=$FIXTURES/python@/src" \
  none "$PIP_INSTALL"

# ---- pip cache composition (http bodies vs built wheels) ----
docker run --rm -v runx-l1-pip-cache-a:/c "$PYTHON_IMAGE" sh -c \
  'echo "{\"/c\":$(du -sb /c|cut -f1),\"/c/http-v2\":$(du -sb /c/http-v2 2>/dev/null|cut -f1||echo 0),\"/c/wheels\":$(du -sb /c/wheels 2>/dev/null|cut -f1||echo 0)}"' \
  > "$RESULTS/python-cache-composition.json"
log "W3: cache composition $(cat "$RESULTS/python-cache-composition.json")"

log "W3: python workload done"
