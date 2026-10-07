#!/usr/bin/env bash
# #234 (v0.4-VAL1FIX-B1) WSL real-tuple rerun of the repaired ENV003 fixture —
# the suite's own four pack gates (RUNX_ENV003_WSL_ROOT=1 && RUNX_ENV003_DOCKER=1
# && RUNX_ENV003_NFT=1 && ECF_GATED_OCI_HOLDER_IMAGE) on the Controller-
# authorized WSL Ubuntu root host (docker 29.1.3 / nft 1.1.6), the recorded
# NET001 tuple host, with a PRIVATE ext4 TMPDIR (WSL /tmp is tmpfs).
# Mirrors the VAL001 row-6 suite command (verify/v0.4-val001/run-20261007-v1
# harness/row3-row5-row6-row8-suites.sh) and the CHK002/CHK003 WSL procedures.
# Expected after the fixture repair: 4/4 PASS (pre-repair it was a
# deterministic 4/4 FAIL — every command refused with 'requires an
# unadvertised capability tuple' while the fixture pinned
# workspace_contract_version "1").
set -u
PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
export PATH
RUNX="${ENV003FX_WSL_RUNX:-/root/env003fx-run/runx}"
OUT="${1:?output file required}"
mkdir -p "$(dirname "$OUT")"
cd "$RUNX"
{
  echo "== ENV003 real-tuple suite (WSL Ubuntu root, docker+nft) — #234 v0.4-VAL1FIX-B1 =="
  echo "host: $(uname -a)"
  echo "node: $(node --version)  docker: $(docker --version)  nft: $(nft --version | head -1)"
  echo "uid: $(id -u)"
  echo "commit under test: $(git rev-parse HEAD) ($(git log --oneline -1 | head -c 70))"
  echo "git status --porcelain (must be empty): [$(git status --porcelain | head -3)]"
  REALTMP=/root/env003fx-real-tmp
  mkdir -p "$REALTMP"
  echo "TMPDIR=$REALTMP FSTYPE=$(findmnt -T "$REALTMP" -no FSTYPE)"
  HOLDER="busybox@sha256:bdf57e528e45e4433820e045b29b4597825a1c9e38353532d90a01445013f82e"
  echo "== exact command: env RUNX_ENV003_WSL_ROOT=1 RUNX_ENV003_DOCKER=1 RUNX_ENV003_NFT=1 ECF_GATED_OCI_HOLDER_IMAGE=\$HOLDER TMPDIR=\$REALTMP node ./node_modules/vitest/vitest.mjs run --project @ecf/node-agent test/environment-runner.real-tuple.test.ts (timeout 900s) =="
  timeout 900 env RUNX_ENV003_WSL_ROOT=1 RUNX_ENV003_DOCKER=1 RUNX_ENV003_NFT=1 \
    ECF_GATED_OCI_HOLDER_IMAGE="$HOLDER" TMPDIR="$REALTMP" \
    /usr/local/bin/node ./node_modules/vitest/vitest.mjs run --project @ecf/node-agent test/environment-runner.real-tuple.test.ts
  RC=$?
  echo "EXIT=$RC"
  rm -rf "$REALTMP"
  # tuple host must be back at true idle after the suite's own teardown
  echo "== post-run tuple idle count (docker containers ecf.net001.managed / ecf links / ecf netns / ecf nft) =="
  echo "containers: $(docker ps -aq --filter 'label=ecf.net001.managed=true' | wc -l)"
  echo "ecf links: $(ip -o link show | grep -ci ecf || true)"
  echo "ecf netns: $(ip netns list | grep -ci ecf || true)"
  echo "ecf nft tables: $(nft list tables | grep -ci ecf || true)"
  if [ "$RC" -eq 0 ]; then echo "ENV003FX REAL-TUPLE SUITE PASS"; else echo "ENV003FX REAL-TUPLE SUITE FAIL"; fi
  exit "$RC"
} > "$OUT" 2>&1
