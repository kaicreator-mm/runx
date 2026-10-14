# runx v0.6 — Minimum source-pinned Linux delivery candidate

**Status:** Q07 source-deployment contract **candidate only**; NOT installed, independently reviewed, release qualified or tagged. Parent #452 / #362. Product and frozen L2 unchanged. The version controller must explicitly accept the **source-only operator-managed delivery posture** before this runbook can close the packaging gate.

## Scope: the high-ROI delivery lane

- **Deliverable:** one verified Git commit SHA plus a source-only Git archive, `pnpm-lock.yaml` and an SHA-256 artifact digest. No binary, DEB/RPM/MSI, runtime OCI product image or automatic updater is promised by v0.6.
- **Host:** supported Linux with Node >=24 (native TS stripping; the currently **validated** host uses Node **24.21.0**, but the install gate below only enforces major >=24 and does not claim all later minors independently tested), Corepack/pnpm **10.15.1**, existing Docker/netns/nftables and bounded registry/proxy when those capabilities are opted into; CP always retains one configured effective tenant.
- **Installation:** operator-controlled **versioned immutable directory**. Persistent SQLite files, artifacts, credentials and privileged builder/gate configuration MUST be outside this directory. Set `ECF_DB_PATH` to an **absolute path outside** `$PREFIX/releases` (the default `.ecf/ecf.sqlite` is relative to cwd); configure the storage root explicitly outside releases, using the supported operator config. Boot/run the CP only after verifying the resolved DB and storage paths. No auto public Service/Exposure, provider or NFS enablement.
- **Rollback:** stop effects and restore the previous exact source pointer **only if** Store schema/runtime compatibility is verified; otherwise restore a consistent pre-upgrade **offline backup**. No SQL downgrade, delete or external infrastructure changes are implicit.

Native/cloud/Ingress/NFS opt-in tuples not qualified at the selected source stay **NOT_QUALIFIED_DISABLED**. This source-delivery route is deliberately not a turnkey cloud installation.

## 1. Build the candidate artifact from a clean, exact source

On an authorized build machine with an already audited checkout and a clean worktree:

```bash
set -euo pipefail
REV="<40-hex-reviewed-integration-sha>"  # set to the future exact release candidate
test "$(git rev-parse HEAD)" = "$REV"
test -z "$(git status --porcelain)"
git cat-file -e "$REV^{commit}"
mkdir -p out
# Allowlist the Node24 source runtime/workspace, not private test reports,
# .git, user files, node_modules, host-side env/credentials or verify/ logs.
git archive --format=tar --prefix="runx/" "$REV" -- \
  package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json \
  vitest.config.ts vitest.shared.ts packages README.md |
  gzip -n > "out/runx-source-$REV.tar.gz"
(cd out && sha256sum "runx-source-$REV.tar.gz" > "runx-source-$REV.tar.gz.sha256")
tar -tzf "out/runx-source-$REV.tar.gz" | head -30
```

The allowlist is intentionally small. The bundle **MUST** be checked for leaked secrets and complete runtime imports before qualifying it. If root test/config assets change later, update this list and review the scope; do not silently fall back to `git archive HEAD` (which might ship private evidence). Record full 40-character commit/tree, archive SHA-256, lockfile SHA-256, compiler/runtime versions and immutable Git source URI in a release manifest. Untracked and ignored files are not included.

## 2. Stage an isolated installation — never switch a live service implicitly

Run on a permitted Linux host, initially using a disposable prefix rather than production `/srv/runx`:

```bash
set -euo pipefail
REV="<same-reviewed-sha>"
PREFIX="<isolated-linux-test-root>"  # e.g. a new mktemp -d directory
ARCHIVE="<absolute-path>/runx-source-$REV.tar.gz"
test -d "$PREFIX"
(cd "$(dirname "$ARCHIVE")" && sha256sum -c "$(basename "$ARCHIVE").sha256")
mkdir -p "$PREFIX/releases/$REV"
tar -xzf "$ARCHIVE" -C "$PREFIX/releases/$REV" --strip-components=1
cd "$PREFIX/releases/$REV"
test "$(node --version | sed 's/^v//' | cut -d. -f1)" -ge 24
corepack pnpm --version  # must print 10.15.1
corepack pnpm install --frozen-lockfile
corepack pnpm -r typecheck
node packages/cli/src/main.ts --help
```

Use artifact hash and a reviewed manifest as the admission proof: the archive is not a signed binary. If checkout/install/typecheck/CLI smoke fails, leave `current` untouched and report **PACKAGE_NOT_QUALIFIED**, not PASS. Do not import `.env` from a build workstation.

### Runtime preflight before production switch

Operator must independently verify exact deployment config, tenant, Node24, Docker daemon, nft/netns permissions, restricted persistent volumes, lease recovery, credentials by reference and disabled optional provider state. Stop the old CP/Agent/BuildKit effects safely, verify no active unbounded work and fenced stale owners, and back up external SQLite with WAL consistency. An online file copy of a live SQLite database **is not** a valid rollback backup.

## 3. Explicit switch and rollback — non-destructive pointer only

After rehearsal and while the relevant services are **stopped**, record the previous resolved current target and atomically switch the symlink. The following is an operator runbook, **not an automatically executed installer**:

```bash
# PREFIX and REV refer to the already validated/staged installation.
test -d "$PREFIX/releases/$REV"
if test -L "$PREFIX/current"; then
  readlink -f "$PREFIX/current" > "$PREFIX/previous-target.txt"
fi
# -nT prevents GNU ln following a stale current.next directory symlink.
# Replace the *link itself*, never write inside an old immutable release.
ln -sfnT "releases/$REV" "$PREFIX/current.next"
test "$(readlink -f "$PREFIX/current.next")" = "$PREFIX/releases/$REV"
mv -Tf "$PREFIX/current.next" "$PREFIX/current"
test "$(readlink -f "$PREFIX/current")" = "$PREFIX/releases/$REV"
# Run the existing product start/health/readback sequence from current;
# DO NOT enable optional exposure/Native/NFS/Ingress by default.
```

If that **version-scoped** health check fails, stop the new processes, fence workloads and restore the old symlink to the recorded full path, **but only if old source and the persisted Store schema are compatible**. Otherwise restore the operator's consistent offline DB backup and the previous source together, then re-observe Job/Lease/network truth before restarting. A source symlink change does not roll back provider effects, jobs, OCI images, object storage or irreversible database migrations.

Do not delete any release directory, persistent DB, external object data, Docker holder, credentials, cache, namespace or nft policy as a side effect of switching the symlink. Actual cleanup is a separately authorized, reviewed operational task.

## 4. Real qualification matrix (must execute, not infer)

| Gate | Minimum positive and negative evidence |
|---|---|
| Package reproducibility | Two artifact creations from the **same exact Git SHA** have the same SHA-256 and allowlisted entries; no secrets / extra reports / untracked files |
| Fresh staged install | New empty prefix, verified digest, frozen pnpm install, Node24 CLI `--help` and typecheck, no writes to persistent production state |
| Version switch | Existing Job/Environment continues on its supported baseline after operator stop/switch/restart; new active symlink resolves to the expected exact SHA |
| Rollback | Simulated failed successor health, old source path restored or schema-incompatible case correctly **refuses** downgrade pending offline backup |
| Data/capability boundary | External SQLite/volumes not overwritten; no changed deployment tenant; optional NFS/Native/Service/Ingress stay disabled unless separately qualified |
| Repeatability & truth | Idempotent staging of the same version doesn't reset data or silently run migrations; preserved command exits and cleanup proofs |

If a mandatory condition cannot be exercised on a disposable real Linux host, record **NOT_RUN** and keep Q07 HOLD. Passing `pnpm test` or `tsc --noEmit` by itself never qualifies this matrix.

## 5. Release qualification handoff

A scoped successful source-deploy rehearsal may allow a controller decision `DELIVERY=SOURCE_ONLY_QUALIFIED` at an **exact final source SHA**. It does **not** imply binary/package-manager support, cloud image reproducibility, supported data downgrade, or CI/release PASS. Mandatory remaining release gates include supported-capability CJ1–CJ8, applicable Hidden Validation, current-source regression, independent exact-SHA release security review, verified external host cleanup, and final baseline/tag. The upstream #448 cancellation orphan is held on #421 until real post-fix E3.

**Status at document creation:** `SOURCE_DEPLOY_REHEARSAL=NOT_RUN`, `PACKAGING_QUALIFIED=NO`, `RELEASE=HOLD`. Operator uses a separate real-host rehearsal task after document review.
