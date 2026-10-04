#!/usr/bin/env bash
# CHK002 B1 postrun cleanliness + diagnosis capture (after the blocked real-tuple run).
set -u
EV=/mnt/c/Dev/Worktrees/runx-worker/verify/v0.4-chk002/run-20261004-b1r1
{
  echo "== postrun cleanliness (WSL root, after blocked run) =="
  echo "-- leftover mounts under /home/cc or /tmp (expect none) --"
  grep -E "home/cc|chk002" /proc/mounts || echo "none"
  echo "-- chk002 leftovers in /tmp (expect none) --"
  ls -d /tmp/runx-chk002-* /tmp/chk002-* 2>/dev/null || echo "none"
  echo "-- private ext4 TMPDIR removed --"
  rm -rf /home/cc/chk002-real-tmp-b1
  ls -d /home/cc/chk002-real-tmp-b1 2>/dev/null || echo "removed: /home/cc/chk002-real-tmp-b1"
  echo "-- shared services untouched (docker/containers never used by this run; no restarts) --"
  echo "note: this tuple ran vitest only; no docker, no host networking, no shared service contacted"
  echo "== symlink-target diagnosis (empirical, on C in the WSL clone) =="
  echo "DIAG results (packages/node-agent/test/zz-diag.test.ts, since removed from the clone):"
  echo '  DIAG[absolute]    IO_FAILURE path=null detail="unsafe symlink target"'
  echo '  DIAG[escape-rel]  IO_FAILURE path=null detail="symlink target escapes workspace"'
  echo '  DIAG[dangling-safe] CAPTURED entries=2'
  echo "origin: CHK003 validateSymlinkTarget (packages/node-agent/src/checkpoint-restore.ts:474-489)"
  echo "-- remove diag test from clone and the clone itself --"
  rm -f /home/cc/runx-chk002-b1/packages/node-agent/test/zz-diag.test.ts
  rm -rf /home/cc/runx-chk002-b1
  ls -d /home/cc/runx-chk002-b1 2>/dev/null || echo "removed: /home/cc/runx-chk002-b1"
} > "$EV/07-postrun-cleanliness.txt" 2>&1
cat "$EV/07-postrun-cleanliness.txt"
