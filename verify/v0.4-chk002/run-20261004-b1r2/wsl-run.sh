#!/usr/bin/env bash
# CHK002 B1-R1 real-tuple runner (dispatch v0.4-CHK002-B1-R1). Executed as root in WSL.
# Reads: /home/cc/runx-chk002-b1r2 (detached C'), TMPDIR=/home/cc/chk002-real-tmp-b1r2.
# Writes the evidence logs to the Windows evidence dir via /mnt/c. No host
# networking; no shared service is touched; fixtures are describe-owned.
# Mirrors run-20261004-b1r1/wsl-run.sh with the b1r2 paths, candidate C'
# (b8b7deadfe05cde8c9b19350d772f6accb085c37) and per-suite evidence files.
set -u
EV=/mnt/c/xDev/kAiCreator/runx/chk002-b1-builder/verify/v0.4-chk002/run-20261004-b1r2
REPO=/home/cc/runx-chk002-b1r2
TMP=/home/cc/chk002-real-tmp-b1r2
GATES="RUNX_CHK002_REAL_LINUX=1 RUNX_CHK002_FS_STORAGE=1 RUNX_CHK002_EXT4=1 RUNX_CHK002_WSL_ROOT=1"

header() {
  echo "== exact command (dispatch v0.4-CHK002-B1-R1, TEST_MATRIX real_environment; commit C') =="
  echo "cd $REPO (detached checkout of b8b7deadfe05cde8c9b19350d772f6accb085c37 = C', fetched from /mnt/c/xDev/kAiCreator/runx/main/.git ref task/v0.4-CHK002-workspace-save, no GitHub fetch in WSL)"
  echo "env: $GATES TMPDIR=$TMP timeout 540 /usr/bin/node ./node_modules/vitest/vitest.mjs run <project> <file>"
  echo "== identity =="
  id -u; id -un; node --version; pnpm --version; git --version
  echo "== host =="
  uname -a; grep PRETTY_NAME /etc/os-release
  echo "== checkout =="
  echo "HEAD: $(runuser -u cc -- git -C $REPO rev-parse HEAD)"
  echo "dirty: $(runuser -u cc -- git -C $REPO status --porcelain | wc -l) entries"
  echo "== tmpdir =="
  echo "TMPDIR=$TMP fstype(stat -f): $(stat -f -c %T $TMP) fstype(findmnt): $(findmnt -T $TMP -no FSTYPE)"
  echo "/tmp fstype: $(stat -f -c %T /tmp) ($(findmnt -T /tmp -no FSTYPE) — NOT used)"
}

cd $REPO || exit 90

header > "$EV/06-wsl-nodeagent-capture.txt" 2>&1
echo "== run 1/3: node-agent checkpoint-capture (real Linux codec + R1 capture-scope + root fixtures) ==" >> "$EV/06-wsl-nodeagent-capture.txt"
RUNX_CHK002_REAL_LINUX=1 RUNX_CHK002_FS_STORAGE=1 RUNX_CHK002_EXT4=1 RUNX_CHK002_WSL_ROOT=1 TMPDIR=$TMP timeout 540 /usr/bin/node ./node_modules/vitest/vitest.mjs run --project @ecf/node-agent test/checkpoint-capture.test.ts >> "$EV/06-wsl-nodeagent-capture.txt" 2>&1
E1=$?
echo "" >> "$EV/06-wsl-nodeagent-capture.txt"; echo "VITEST_EXIT_1=$E1" >> "$EV/06-wsl-nodeagent-capture.txt"

header > "$EV/07-wsl-controlplane-checkpoint-save.txt" 2>&1
echo "== run 2/3: control-plane checkpoint-save (SQLite Tx1/Tx2/F2 on Linux) ==" >> "$EV/07-wsl-controlplane-checkpoint-save.txt"
RUNX_CHK002_REAL_LINUX=1 RUNX_CHK002_FS_STORAGE=1 RUNX_CHK002_EXT4=1 RUNX_CHK002_WSL_ROOT=1 TMPDIR=$TMP timeout 540 /usr/bin/node ./node_modules/vitest/vitest.mjs run --project @ecf/control-plane test/checkpoint-save.test.ts >> "$EV/07-wsl-controlplane-checkpoint-save.txt" 2>&1
E2=$?
echo "" >> "$EV/07-wsl-controlplane-checkpoint-save.txt"; echo "VITEST_EXIT_2=$E2" >> "$EV/07-wsl-controlplane-checkpoint-save.txt"

header > "$EV/08-wsl-storage-checkpoints.txt" 2>&1
echo "== run 3/3: storage checkpoints (FsBackend transport on Linux ext4) ==" >> "$EV/08-wsl-storage-checkpoints.txt"
RUNX_CHK002_REAL_LINUX=1 RUNX_CHK002_FS_STORAGE=1 RUNX_CHK002_EXT4=1 RUNX_CHK002_WSL_ROOT=1 TMPDIR=$TMP timeout 540 /usr/bin/node ./node_modules/vitest/vitest.mjs run --project @ecf/storage test/checkpoints.test.ts >> "$EV/08-wsl-storage-checkpoints.txt" 2>&1
E3=$?
echo "" >> "$EV/08-wsl-storage-checkpoints.txt"; echo "VITEST_EXIT_3=$E3" >> "$EV/08-wsl-storage-checkpoints.txt"

echo "EXITS: $E1 $E2 $E3"
