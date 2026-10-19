#!/usr/bin/env bash
# Q07 release-regression: clean install driver (run as root in WSL Ubuntu)
# Baseline: a3da87687ceb7cde2ccbe88b2c3515e0c3b86825 / tree 542c20ccdc9f5f153fb1ada003a33d79ebb2eb31
set -u
TS() { date -u +%FT%TZ; }
echo "[$(TS)] install-driver start"

# 0. node identity
node -v
pnpm -v

# 1. dedicated non-root test user
if ! id q07rel >/dev/null 2>&1; then
  useradd -m -s /bin/bash q07rel
  echo "[$(TS)] useradd q07rel done"
fi
id q07rel

# 2. clean cold clone of the resident runx/main repo (shared object store holds
#    the worktree baseline commit), then detach to the exact baseline SHA.
CLONE=/home/q07rel/runx-q07rel
rm -rf "$CLONE"
git clone --no-hardlinks /mnt/c/xDev/kAiCreator/runx/main "$CLONE" 2>&1
echo CLONE_EXIT=$?
git -C "$CLONE" checkout --detach a3da87687ceb7cde2ccbe88b2c3515e0c3b86825 2>&1
echo CHECKOUT_EXIT=$?
echo -n "CLONE_HEAD="; git -C "$CLONE" rev-parse HEAD
echo -n "CLONE_TREE="; git -C "$CLONE" rev-parse 'HEAD^{tree}'
git -C "$CLONE" status --short | head -5
chown -R q07rel:q07rel "$CLONE"

# 3. frozen-lockfile install as the test user, npmmirror registry (npmjs unreachable)
T0=$(date +%s)
su - q07rel -c 'export npm_config_registry=https://registry.npmmirror.com; cd ~/runx-q07rel && node -v && pnpm install --frozen-lockfile' > /home/q07rel/install.log 2>&1
RC=$?
T1=$(date +%s)
echo "INSTALL_EXIT=$RC DURATION=$((T1-T0))s"
tail -40 /home/q07rel/install.log
echo "[$(TS)] install-driver end INSTALL_EXIT=$RC"
