#!/bin/sh
# VAL002 bundle builder — assembles the EXACT bundle shipped to the instance.
# Sources are extracted from GIT BLOBS of the candidate commit (canonical LF
# bytes) so delivered bytes == committed bytes by construction; the manifest
# sha256 is recorded for on-instance verification. zod is copied (dereferenced)
# from the candidate's own frozen pnpm install. Harness .mjs files are copied
# from this evidence directory.
# Run from the VAL002 worktree root:  sh build-bundle.sh <worktree-root> <evidence-dir> <staging-dir>
set -eu
WT="$1"; EV="$2"; ST="$3"
cd "$WT"
echo "# candidate: $(git rev-parse HEAD) tree $(git rev-parse HEAD^{tree})"
echo "# worktree dirty files (must be evidence-only):"
git status --porcelain
rm -rf "$ST"
mkdir -p "$ST/packages/network/src" "$ST/packages/contracts/src" "$ST/packages/node-agent/src" "$ST/node_modules/@ecf"

# --- sources from git blobs (canonical LF) ------------------------------------
for spec in \
  "packages/network/src" \
  "packages/contracts/src" \
  ; do
  for f in $(git ls-tree -r --name-only HEAD "$spec" | grep '\.ts$'); do
    mkdir -p "$ST/$(dirname "$f")"
    git cat-file blob "HEAD:$f" > "$ST/$f"
  done
done
for f in packages/node-agent/src/host-provision.ts packages/node-agent/src/gate.ts \
         packages/contracts/package.json packages/network/package.json; do
  git cat-file blob "HEAD:$f" > "$ST/$f"
done

# --- the only external runtime dependency of the bundle: zod -------------------
# pnpm layout: resolve the frozen store the candidate lockfile pinned (zod@4.6.5).
ZOD_STORE="$(cd "$WT" && ls -d node_modules/.pnpm/zod@*/node_modules/zod | sort | tail -1)"
echo "# zod store: $ZOD_STORE"
rm -rf "$ST/node_modules/zod"
cp -rL "$WT/$ZOD_STORE" "$ST/node_modules/zod"

# --- harness -------------------------------------------------------------------
cp "$EV/val002-smoke.mjs" "$EV/val002-preflight.mjs" "$ST/"

# --- manifest ------------------------------------------------------------------
cd "$ST"
find . -type f | sort | xargs sha256sum > "$EV/raw/bundle-manifest.sha256"
echo "# bundle files: $(find . -type f | wc -l)"
echo "# bundle sha256 manifest written to raw/bundle-manifest.sha256"
