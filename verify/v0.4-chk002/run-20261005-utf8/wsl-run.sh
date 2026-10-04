#!/usr/bin/env bash
# CHK002 UTF-8 WSL regression runner (dispatch v0.4-CHK002-UTF8, #199).
# Executed as root in WSL. The encoding algorithm itself is proven host-safe on
# Windows (01-05); this is the standard node-agent capture-suite regression on
# the real Linux tuple (all four RUNX_CHK002 gates) on final candidate C.
# Reads: /home/cc/runx-chk002-utf8 (detached C), TMPDIR=/home/cc/chk002-utf8-tmp.
# Writes evidence to the Windows evidence dir via /mnt/c. No host networking;
# no shared service is touched; fixtures are describe-owned.
# Mirrors run-20261004-r2p1/wsl-run.sh with the utf8 paths and candidate C.
set -u
EV=/mnt/c/xDev/kAiCreator/runx/chk002-utf8/verify/v0.4-chk002/run-20261005-utf8
REPO=/home/cc/runx-chk002-utf8
TMP=/home/cc/chk002-utf8-tmp
CAND=c159e0fb91b868191db5cde0428bd16c080a6863
GATES="RUNX_CHK002_REAL_LINUX=1 RUNX_CHK002_FS_STORAGE=1 RUNX_CHK002_EXT4=1 RUNX_CHK002_WSL_ROOT=1"

header() {
  echo "== exact command (dispatch v0.4-CHK002-UTF8; node-agent capture suite regression; commit C) =="
  echo "cd $REPO (detached checkout of $CAND = C, fetched from /mnt/c/xDev/kAiCreator/runx/main/.git — the common gitdir of the chk002-utf8 worktree, whose .git pointer is a Windows path unreadable in WSL — ref task/v0.4-CHK002-utf8-codec, local fetch, no GitHub fetch in WSL)"
  echo "env: $GATES TMPDIR=$TMP timeout 540 /usr/bin/node ./node_modules/vitest/vitest.mjs run --project @ecf/node-agent test/checkpoint-capture.test.ts"
  echo "== identity =="
  id -u; id -un; node --version; pnpm --version; git --version
  echo "== host =="
  uname -a; grep PRETTY_NAME /etc/os-release
  echo "== checkout =="
  echo "HEAD: $(runuser -u cc -- git -C $REPO rev-parse HEAD)"
  echo "expected C: $CAND"
  echo "dirty: $(runuser -u cc -- git -C $REPO status --porcelain | wc -l) entries"
  echo "== tmpdir =="
  echo "TMPDIR=$TMP fstype(stat -f): $(stat -f -c %T $TMP) fstype(findmnt): $(findmnt -T $TMP -no FSTYPE)"
  echo "/tmp fstype: $(stat -f -c %T /tmp) ($(findmnt -T /tmp -no FSTYPE) — NOT used)"
}

cd $REPO || exit 90

header > "$EV/06-wsl-capture.txt" 2>&1
echo "== install: pnpm install --frozen-lockfile ==" >> "$EV/06-wsl-capture.txt"
runuser -u cc -- bash -lc "cd $REPO && pnpm install --frozen-lockfile" >> "$EV/06-wsl-capture.txt" 2>&1
I=$?
echo "INSTALL_EXIT=$I" >> "$EV/06-wsl-capture.txt"
echo "== run: node-agent checkpoint-capture (real-Linux codec fidelity + R1 capture-scope + R2 scope-bound/root fixtures + CHK002-UTF8) ==" >> "$EV/06-wsl-capture.txt"
RUNX_CHK002_REAL_LINUX=1 RUNX_CHK002_FS_STORAGE=1 RUNX_CHK002_EXT4=1 RUNX_CHK002_WSL_ROOT=1 TMPDIR=$TMP timeout 540 /usr/bin/node ./node_modules/vitest/vitest.mjs run --project @ecf/node-agent test/checkpoint-capture.test.ts >> "$EV/06-wsl-capture.txt" 2>&1
E=$?
echo "" >> "$EV/06-wsl-capture.txt"; echo "VITEST_EXIT=$E" >> "$EV/06-wsl-capture.txt"
echo "EXITS: install=$I vitest=$E"
