#!/usr/bin/env bash
# CHK003 SEC1 real-tuple runner (dispatch v0.4-CHK003-SEC1, issue #200). Executed as root in WSL.
# Reads: /home/cc/runx-chk003-sec1 (detached C e02e6a8b4381f195ed71474d2d32448c574abf30),
# TMPDIR=/home/cc/chk003-real-tmp-sec1 (private ext4 dir).
# Writes the evidence log to the Windows evidence dir via /mnt/c. No host
# networking; no shared service is touched; fixtures are describe-owned.
# Mirrors run-20261004-r2p1/wsl-run.sh with the SEC1 paths and candidate C
# (e02e6a8b4381f195ed71474d2d32448c574abf30): one evidence file, three suites.
set -u
EV=/mnt/c/xDev/kAiCreator/runx/chk003-sec-repair/verify/v0.4-chk003/run-20261004-sec1
REPO=/home/cc/runx-chk003-sec1
TMP=/home/cc/chk003-real-tmp-sec1
CAND=e02e6a8b4381f195ed71474d2d32448c574abf30
CHK003_GATES="RUNX_CHK003_REAL_LINUX=1 RUNX_CHK003_WSL_ROOT=1 RUNX_CHK003_FS_STORAGE=1 RUNX_CHK003_EXT4=1"
CHK002_GATES="RUNX_CHK002_REAL_LINUX=1 RUNX_CHK002_WSL_ROOT=1 RUNX_CHK002_FS_STORAGE=1 RUNX_CHK002_EXT4=1"

header() {
  echo "== exact command (dispatch v0.4-CHK003-SEC1, TEST_MATRIX linux_tuple; commit C) =="
  echo "cd $REPO (detached checkout of $CAND = C, fetched from /mnt/c/xDev/kAiCreator/runx/main/.git — the common gitdir of the chk003-sec-repair worktree, whose .git pointer is a Windows path unreadable in WSL — ref task/v0.4-CHK003-staged-restore-security, local fetch, no GitHub fetch in WSL)"
  echo "env: \$GATES TMPDIR=$TMP timeout 540 /usr/bin/node ./node_modules/vitest/vitest.mjs run --project @ecf/node-agent <file>"
  echo "== identity =="
  id -u; id -un; node --version; pnpm --version; git --version
  echo "== host =="
  uname -a; grep PRETTY_NAME /etc/os-release
  echo "== checkout =="
  echo "HEAD: $(runuser -u cc -- git -C $REPO rev-parse HEAD)"
  echo "dirty: $(runuser -u cc -- git -C $REPO status --porcelain | wc -l) entries"
  echo "install: pnpm install --frozen-lockfile EXIT=0 (logged at setup)"
  echo "== tmpdir =="
  echo "TMPDIR=$TMP fstype(stat -f): $(stat -f -c %T $TMP) fstype(findmnt): $(findmnt -T $TMP -no FSTYPE)"
  echo "/tmp fstype: $(stat -f -c %T /tmp) ($(findmnt -T /tmp -no FSTYPE) — NOT used)"
}

cd $REPO || exit 90

{
  header
  echo ""
  echo "== run 1/3: node-agent checkpoint-restore.test.ts (portable suite incl. 5 new CHK003 SEC1 direct-construction staged-verify cases; real symlinks on Linux) =="
  echo "env: $CHK003_GATES"
  env $CHK003_GATES TMPDIR=$TMP timeout 540 /usr/bin/node ./node_modules/vitest/vitest.mjs run --project @ecf/node-agent test/checkpoint-restore.test.ts 2>&1
  E1=$?
  echo ""
  echo "VITEST_EXIT_1=$E1"
  echo ""
  echo "== run 2/3: node-agent checkpoint-restore-linux.test.ts (real Linux tuple: P1/P2 + DC-K2 stale-proof family + new CHK003-SEC1 absolute-retarget stale case) =="
  echo "env: $CHK003_GATES"
  env $CHK003_GATES TMPDIR=$TMP timeout 540 /usr/bin/node ./node_modules/vitest/vitest.mjs run --project @ecf/node-agent test/checkpoint-restore-linux.test.ts 2>&1
  E2=$?
  echo ""
  echo "VITEST_EXIT_2=$E2"
  echo ""
  echo "== run 3/3: node-agent checkpoint-capture.test.ts (CHK002 capture suite incl. symlink Q7 opacity + R2 scope-bound proof cases; AC-SEC-3 non-weakening) =="
  echo "env: $CHK002_GATES"
  env $CHK002_GATES TMPDIR=$TMP timeout 540 /usr/bin/node ./node_modules/vitest/vitest.mjs run --project @ecf/node-agent test/checkpoint-capture.test.ts 2>&1
  E3=$?
  echo ""
  echo "VITEST_EXIT_3=$E3"
  echo ""
  echo "EXITS: $E1 $E2 $E3"
} > "$EV/06-wsl-restore.txt" 2>&1
echo "wrote $EV/06-wsl-restore.txt; EXITS: see file tail"
