#!/usr/bin/env bash
# CHK002 UTF-8 R2 WSL regression runner (dispatch v0.4-CHK002-UTF8-R2, #199).
# Executed as root in WSL. The encoding algorithm itself is proven host-safe on
# Windows (01-05); this is the standard node-agent capture-suite regression on
# the real Linux tuple (all four RUNX_CHK002 gates) on final candidate C2.
# Builds: fresh --shared clone /home/cc/runx-chk002-utf8 (detached C2),
# TMPDIR=/home/cc/chk002-utf8-r2-tmp (private ext4).
# Writes evidence to the Windows evidence dir via /mnt/c. No host networking;
# no shared service is touched; fixtures are describe-owned.
# Mirrors run-20261005-utf8/wsl-run.sh with the R2 paths and candidate C2.
set -u
EV=/mnt/c/xDev/kAiCreator/runx/chk002-utf8/verify/v0.4-chk002/run-20261005-utf8-r2
REPO=/home/cc/runx-chk002-utf8
TMP=/home/cc/chk002-utf8-r2-tmp
CAND=65a9edaed295761a970dfe5142506a095061a9a2
COMMON=/mnt/c/xDev/kAiCreator/runx/main/.git
GATES="RUNX_CHK002_REAL_LINUX=1 RUNX_CHK002_FS_STORAGE=1 RUNX_CHK002_EXT4=1 RUNX_CHK002_WSL_ROOT=1"

header() {
  echo "== exact command (dispatch v0.4-CHK002-UTF8-R2; node-agent capture suite regression; commit C2) =="
  echo "fresh checkout: runuser -u cc -- git clone --shared $COMMON $REPO && runuser -u cc -- git -C $REPO fetch origin task/v0.4-CHK002-utf8-codec && runuser -u cc -- git -C $REPO checkout --detach $CAND"
  echo "(fetched from $COMMON — the common gitdir of the chk002-utf8 worktree, whose .git pointer is a Windows path unreadable in WSL — ref task/v0.4-CHK002-utf8-codec, local fetch, no GitHub fetch in WSL)"
  echo "env: $GATES TMPDIR=$TMP timeout 540 /usr/bin/node ./node_modules/vitest/vitest.mjs run --project @ecf/node-agent test/checkpoint-capture.test.ts"
  echo "== identity =="
  id -u; id -un; node --version; pnpm --version; git --version
  echo "== host =="
  uname -a; grep PRETTY_NAME /etc/os-release
}

cd /home/cc || exit 90
rm -rf "$REPO" "$TMP"
mkdir -p "$TMP"
chown cc:cc "$TMP"

header > "$EV/06-wsl-capture.txt" 2>&1
echo "== checkout ==" >> "$EV/06-wsl-capture.txt"
runuser -u cc -- git clone --shared --no-checkout "$COMMON" "$REPO" >> "$EV/06-wsl-capture.txt" 2>&1
CLONE=$?
runuser -u cc -- git -C "$REPO" fetch origin task/v0.4-CHK002-utf8-codec >> "$EV/06-wsl-capture.txt" 2>&1
FETCH=$?
runuser -u cc -- git -C "$REPO" checkout --detach "$CAND" >> "$EV/06-wsl-capture.txt" 2>&1
DETACH=$?
echo "HEAD: $(runuser -u cc -- git -C $REPO rev-parse HEAD)" >> "$EV/06-wsl-capture.txt"
echo "expected C2: $CAND" >> "$EV/06-wsl-capture.txt"
echo "dirty: $(runuser -u cc -- git -C $REPO status --porcelain | wc -l) entries" >> "$EV/06-wsl-capture.txt"
echo "== tmpdir ==" >> "$EV/06-wsl-capture.txt"
echo "TMPDIR=$TMP fstype(stat -f): $(stat -f -c %T $TMP) fstype(findmnt): $(findmnt -T $TMP -no FSTYPE)" >> "$EV/06-wsl-capture.txt"
echo "/tmp fstype: $(stat -f -c %T /tmp) ($(findmnt -T /tmp -no FSTYPE) — NOT used)" >> "$EV/06-wsl-capture.txt"
echo "== install: pnpm install --frozen-lockfile ==" >> "$EV/06-wsl-capture.txt"
runuser -u cc -- bash -lc "cd $REPO && pnpm install --frozen-lockfile" >> "$EV/06-wsl-capture.txt" 2>&1
I=$?
echo "INSTALL_EXIT=$I" >> "$EV/06-wsl-capture.txt"
echo "== run: node-agent checkpoint-capture (real-Linux codec fidelity + R1 capture-scope + R2 scope-bound/root fixtures + CHK002-UTF8 incl. R2 dir boundaries) ==" >> "$EV/06-wsl-capture.txt"
cd "$REPO" || exit 91
RUNX_CHK002_REAL_LINUX=1 RUNX_CHK002_FS_STORAGE=1 RUNX_CHK002_EXT4=1 RUNX_CHK002_WSL_ROOT=1 TMPDIR=$TMP timeout 540 /usr/bin/node ./node_modules/vitest/vitest.mjs run --project @ecf/node-agent test/checkpoint-capture.test.ts >> "$EV/06-wsl-capture.txt" 2>&1
E=$?
echo "" >> "$EV/06-wsl-capture.txt"; echo "VITEST_EXIT=$E" >> "$EV/06-wsl-capture.txt"
echo "== postrun ==" >> "$EV/06-wsl-capture.txt"
echo "chk002 mounts in /proc/mounts after run: $(grep -c chk002 /proc/mounts || true)" >> "$EV/06-wsl-capture.txt"
cd /home/cc || true
rm -rf "$REPO" "$TMP"
echo "post-run cleanup: $REPO removed=$([ -e $REPO ] && echo NO || echo yes); $TMP removed=$([ -e $TMP ] && echo NO || echo yes)" >> "$EV/06-wsl-capture.txt"
echo "EXITS: clone=$CLONE fetch=$FETCH detach=$DETACH install=$I vitest=$E"
