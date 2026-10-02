#!/usr/bin/env bash
# RT003-P5 run-20261003-lv01 — step 01: WSL clone from the Windows checkout + pnpm install.
# No GitHub fetch from WSL (would hang as root); the branch arrives via /mnt/c/Dev/xCode/runx.
set -euo pipefail
BUNDLE=/mnt/c/Users/15549/AppData/Local/Temp/rt003-p5
LOGDIR=/root/rt003-p5-logs
mkdir -p "$LOGDIR"
RUN=""
{
  echo "=== RT003-P5 run-20261003-lv01 — clone + install ($(date -u +%FT%TZ)) ==="
  uname -a
  echo "node=$(node -v) pnpm=$(pnpm -v) git=$(git --version)"
  echo "--- source ref in the Windows checkout (origin tracking ref) ---"
  git -C /mnt/c/Dev/xCode/runx rev-parse refs/remotes/origin/task/v0.4-RT003-revision-binding
  echo "--- clone into WSL ext4 ---"
  rm -rf /root/runx-rt003-p5
  git init -q /root/runx-rt003-p5
  cd /root/runx-rt003-p5
  git config user.name kaicreator-mm
  git config user.email bba287191@gmail.com
  git remote add win /mnt/c/Dev/xCode/runx
  git fetch -q win refs/remotes/origin/task/v0.4-RT003-revision-binding
  git checkout -q -b task/v0.4-RT003-revision-binding FETCH_HEAD
  echo "HEAD=$(git rev-parse HEAD)"
  echo "HEAD tree=$(git rev-parse HEAD^{tree})"
  echo "--- tested code commit C ---"
  echo "C=$(git rev-parse 9e46c0435b776d59775cb6816991e6047339ccf8)"
  echo "C tree=$(git rev-parse 9e46c0435b776d59775cb6816991e6047339ccf8^{tree})"
  echo "--- diff C..HEAD (evidence binding; expect only verify/v0.4-rt003/run-20261003-lb01/**) ---"
  git diff --name-only 9e46c0435b776d59775cb6816991e6047339ccf8..HEAD
  echo "--- copy script/harness bundle into the run dir ---"
  RUN=/root/runx-rt003-p5/verify/v0.4-rt003/run-20261003-lv01
  mkdir -p "$RUN"
  cp "$BUNDLE"/* "$RUN"/
  sed -i 's/\r$//' "$RUN"/*.sh "$RUN"/*.ts
  chmod u+x "$RUN"/*.sh
  ls -la "$RUN"
  echo "--- pnpm install --frozen-lockfile ---"
  pnpm install --frozen-lockfile
  echo "exit=0"
} 2>&1 | tee "$LOGDIR/01-clone-install.txt"
cp "$LOGDIR/01-clone-install.txt" "$RUN/01-clone-install.txt"
