#!/usr/bin/env bash
# CHK002 B1 real-tuple runner (dispatch v0.4-CHK002-B1). Executed as root in WSL.
# Reads: /home/cc/runx-chk002-b1 (detached C), TMPDIR=/home/cc/chk002-real-tmp-b1.
# Writes the evidence log to the Windows evidence dir via /mnt/c. No host
# networking; no shared service is touched; fixtures are describe-owned.
set -u
EV=/mnt/c/Dev/Worktrees/runx-worker/verify/v0.4-chk002/run-20261004-b1r1
LOG="$EV/06-wsl-realtuple.txt"
GATES="RUNX_CHK002_REAL_LINUX=1 RUNX_CHK002_FS_STORAGE=1 RUNX_CHK002_EXT4=1 RUNX_CHK002_WSL_ROOT=1"

{
  echo "== exact commands (dispatch v0.4-CHK002-B1, TEST_MATRIX real_environment; commit C) =="
  echo "cd /home/cc/runx-chk002-b1 (detached checkout of 10454916c0c01a893cceabba93aef53ce7edae3b = C, cloned from /mnt/c/Dev/xCode/runx, no GitHub fetch in WSL)"
  echo "env: $GATES TMPDIR=/home/cc/chk002-real-tmp-b1 timeout 540 /usr/bin/node ./node_modules/vitest/vitest.mjs run <project> <file>"
  echo "== identity =="
  id -u; id -un; node --version; pnpm --version; git --version
  echo "== host =="
  uname -a; grep PRETTY_NAME /etc/os-release
  echo "== checkout =="
  echo "HEAD: $(git -C /home/cc/runx-chk002-b1 rev-parse HEAD)"
  echo "dirty: $(git -C /home/cc/runx-chk002-b1 status --porcelain | wc -l) entries"
  echo "== tmpdir =="
  echo "TMPDIR=/home/cc/chk002-real-tmp-b1 fstype(stat -f): $(stat -f -c %T /home/cc/chk002-real-tmp-b1) fstype(findmnt): $(findmnt -T /home/cc/chk002-real-tmp-b1 -no FSTYPE)"
  echo "/tmp fstype: $(stat -f -c %T /tmp) (tmpfs — NOT used)"
  echo "== run 1/3: node-agent checkpoint-capture (real Linux codec + root fixtures) =="
} > "$LOG" 2>&1

cd /home/cc/runx-chk002-b1 || exit 90
RUNX_CHK002_REAL_LINUX=1 RUNX_CHK002_FS_STORAGE=1 RUNX_CHK002_EXT4=1 RUNX_CHK002_WSL_ROOT=1 TMPDIR=/home/cc/chk002-real-tmp-b1 timeout 540 /usr/bin/node ./node_modules/vitest/vitest.mjs run --project @ecf/node-agent test/checkpoint-capture.test.ts >> "$LOG" 2>&1
E1=$?
echo "" >> "$LOG"; echo "VITEST_EXIT_1=$E1" >> "$LOG"
echo "== run 2/3: control-plane checkpoint-save (SQLite Tx1/Tx2/F2 on Linux) ==" >> "$LOG"

RUNX_CHK002_REAL_LINUX=1 RUNX_CHK002_FS_STORAGE=1 RUNX_CHK002_EXT4=1 RUNX_CHK002_WSL_ROOT=1 TMPDIR=/home/cc/chk002-real-tmp-b1 timeout 540 /usr/bin/node ./node_modules/vitest/vitest.mjs run --project @ecf/control-plane test/checkpoint-save.test.ts >> "$LOG" 2>&1
E2=$?
echo "" >> "$LOG"; echo "VITEST_EXIT_2=$E2" >> "$LOG"
echo "== run 3/3: storage checkpoints (FsBackend transport on Linux ext4) ==" >> "$LOG"

RUNX_CHK002_REAL_LINUX=1 RUNX_CHK002_FS_STORAGE=1 RUNX_CHK002_EXT4=1 RUNX_CHK002_WSL_ROOT=1 TMPDIR=/home/cc/chk002-real-tmp-b1 timeout 540 /usr/bin/node ./node_modules/vitest/vitest.mjs run --project @ecf/storage test/checkpoints.test.ts >> "$LOG" 2>&1
E3=$?
echo "" >> "$LOG"; echo "VITEST_EXIT_3=$E3" >> "$LOG"
echo "EXITS: $E1 $E2 $E3"
