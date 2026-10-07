#!/usr/bin/env bash
# VAL001 (v0.4-VAL001-V1) rows 3a/5/6/8 — the env-gated real-tuple suites on
# the WSL Ubuntu root host, at the exact candidate checkout.
#
#   ROW 3a the COMPLETE N001 OCI gate suite (oci-gated-runtime.real-tuple)
#          REPEATED: TWO consecutive full runs (ECF_NET001_REAL_TUPLE=1).
#   ROW 5  the API002 suites focused rerun (application-gateway family +
#          the admin cross-tenant audit suite).
#   ROW 6  workspace fidelity/exclusion: CHK002 capture real-Linux +
#          root-only device/foreign-mount/special-file fixtures, CHK003
#          restore real-Linux, ENV003 environment-runner real tuple.
#   ROW 8  inherited v0.3 regression: the whole network project + the
#          lease/allocation/scheduler suites + the node-agent delivery
#          regression/retry suites.
#
# Independent validator harness (K3: no product-source writes). Runs INSIDE
# WSL Ubuntu as root against the candidate clone.
set -u
PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
export PATH
RUNX="${VAL_WSL_RUNX:-/root/val001-run/runx}"
EV="${1:?evidence dir required}"
mkdir -p "$EV"
cd "$RUNX"
echo "== suites host: $(uname -sr) node $(node --version) =="
echo "== commit under test: $(git rev-parse HEAD) ($(git log --oneline -1 | head -c 60)) =="
echo "== git status --porcelain (must be empty): [$(git status --porcelain | head -3)] =="
VITEST="/usr/local/bin/node ./node_modules/vitest/vitest.mjs"
HOLDER="busybox@sha256:bdf57e528e45e4433820e045b29b4597825a1c9e38353532d90a01445013f82e"
REALTMP="/root/val001-real-tmp"
mkdir -p "$REALTMP"
FAIL=0

run_suite() { # $1 outfile  $2 timeout_s  rest: command
  local out="$1"; local tmo="$2"; shift 2
  echo "== exact command: $* (timeout ${tmo}s) ==" > "$out"
  timeout "$tmo" "$@" >> "$out" 2>&1
  local rc=$?
  echo "EXIT=$rc" >> "$out"
  sed -e "s/\x1b\[[0-9;]*m//g" "$out" | grep -E "Test Files|Tests  |EXIT=" | tail -3
  [ "$rc" -ne 0 ] && FAIL=1
  return 0
}

echo "--- ROW 3a: NET001 real-tuple suite, run 1 of 2 ---"
ECF_NET001_REAL_TUPLE=1 TMPDIR="$REALTMP" run_suite "$EV/row3a-net001-run1.txt" 1140 \
  env ECF_NET001_REAL_TUPLE=1 TMPDIR="$REALTMP" $VITEST run --project @ecf/node-agent test/oci-gated-runtime.real-tuple.test.ts

echo "--- ROW 3a: NET001 real-tuple suite, run 2 of 2 (consecutive) ---"
ECF_NET001_REAL_TUPLE=1 TMPDIR="$REALTMP" run_suite "$EV/row3a-net001-run2.txt" 1140 \
  env ECF_NET001_REAL_TUPLE=1 TMPDIR="$REALTMP" $VITEST run --project @ecf/node-agent test/oci-gated-runtime.real-tuple.test.ts

echo "--- ROW 5: API002 application-gateway family (focused rerun at the candidate) ---"
run_suite "$EV/row5-api002-gateway.txt" 600 \
  env $VITEST run --project @ecf/control-plane test/application-gateway.test.ts test/application-gateway-subject-binding.test.ts test/application-gateway-context-upload.test.ts

echo "--- ROW 5: API002 admin cross-tenant audit suite (focused rerun) ---"
run_suite "$EV/row5-api002-admin.txt" 600 \
  env $VITEST run --project @ecf/admin test/application-api.test.ts

echo "--- ROW 6: CHK002 capture real-Linux + root-only fixtures (symlink opacity, special files, foreign device) ---"
run_suite "$EV/row6-chk002-capture.txt" 900 \
  env RUNX_CHK002_REAL_LINUX=1 RUNX_CHK002_WSL_ROOT=1 RUNX_CHK002_EXT4=1 TMPDIR="$REALTMP" $VITEST run --project @ecf/node-agent test/checkpoint-capture.test.ts

echo "--- ROW 6: CHK003 restore real-Linux (fidelity + stale-proof + symlink absolutes) ---"
run_suite "$EV/row6-chk003-restore.txt" 900 \
  env RUNX_CHK003_REAL_LINUX=1 TMPDIR="$REALTMP" $VITEST run --project @ecf/node-agent test/checkpoint-restore-linux.test.ts

echo "--- ROW 6: ENV003 environment-runner real tuple (gated netns run, fencing, no-replay) ---"
run_suite "$EV/row6-env003-runner.txt" 600 \
  env RUNX_ENV003_WSL_ROOT=1 RUNX_ENV003_DOCKER=1 RUNX_ENV003_NFT=1 ECF_GATED_OCI_HOLDER_IMAGE="$HOLDER" TMPDIR="$REALTMP" $VITEST run --project @ecf/node-agent test/environment-runner.real-tuple.test.ts

echo "--- ROW 7 (storage leg): the storage package focused (fs dev backend durability suites) ---"
run_suite "$EV/row7-storage-project.txt" 900   env $VITEST run --project @ecf/storage

echo "--- ROW 8: inherited v0.3 regression — the network project (whole) ---"
run_suite "$EV/row8-network-project.txt" 900 \
  env $VITEST run --project @ecf/network

echo "--- ROW 8: inherited v0.3 regression — lease/allocation/scheduler suites ---"
run_suite "$EV/row8-lease-alloc.txt" 900 \
  env $VITEST run --project @ecf/control-plane test/leases.test.ts test/allocation.test.ts test/allocation-restart.test.ts test/scheduler.test.ts

echo "--- ROW 8: inherited v0.3 regression — node-agent delivery/retry regression suites ---"
run_suite "$EV/row8-agent-retry.txt" 900 \
  env $VITEST run --project @ecf/node-agent test/assignment-redelivery.regression.test.ts test/client.test.ts test/assignment-delivery-dedupe.test.ts

rm -rf "$REALTMP"
if [ "$FAIL" -eq 0 ]; then echo "SUITES VAL001 ROWS-3a/5/6/8 PASS"; else echo "SUITES VAL001 ROWS-3a/5/6/8 FAIL"; fi
exit $FAIL
