# verify/v0.6-release-regression — Q07 (#362) release baseline full regression + packaging evidence

## Binding

| field | value |
|---|---|
| Task | #362 Q07 Version Closure / Release Qualification — RELEASE-BASELINE-REGRESSION (RELEASE-HOLD remediation #5, locally executable part) |
| Claim | `REL7-20261013T072535Z-A3DA876` role=LOCAL_Q07_FULL_REGRESSION_AND_PACKAGING_EVIDENCE (posted before any test: [#362 comment](https://github.com/kaicreator-mm/runx/issues/362#issuecomment-6140517238)) |
| Source baseline | `task/runx-i362-relbase` worktree @ `a3da87687ceb7cde2ccbe88b2c3515e0c3b86825`, tree `542c20ccdc9f5f153fb1ada003a33d79ebb2eb31` (worktree `git rev-parse` == cold WSL clone `CLONE_HEAD`/`CLONE_TREE`) |
| Source writes | none — read-only validation; evidence only under `verify/v0.6-release-regression/` |
| Host | Windows 10.0.26300 x64 / WSL2 Ubuntu (mirrored networking), Node v24.21.0, pnpm 10.15.1 (packageManager pin), vitest 5.0.1 |
| Date | 2026-10-13T07:25–08:25Z |

## VERDICT

`FULL_REGRESSION_NONROOT_PASS_ROOT_T08_DEFECT_PACKAGING_I001_LOCAL_BUILT` — see Result table; precise
dispositions below. This is **local-real evidence only**; it does not by itself close RELEASE-HOLD
remediation #5 (hidden validation, independent release review, real two-host NFS fence, real
ingress provider and release CI remain open per `verify/v0.6-release-qualification/RELEASE-HOLD.md`).

## Result table

| # | Item | Command (real) | Result |
|---|---|---|---|
| 1 | Clean install | WSL cold clone of `runx/main` + `git checkout a3da876…`; `pnpm install --frozen-lockfile` (npmmirror) as uid-1001 `q07rel` | PASS — exit 0, 31s, 245 pkgs; `CLONE_HEAD=a3da876…` `CLONE_TREE=542c20cc…`; warning: pnpm ignored `@alicloud/openapi-core` build scripts (default policy) |
| 2 | Full regression, **non-root** supported posture | `node node_modules/vitest/vitest.mjs run` (uid 1001) | **PASS** — `Test Files 168 passed / 6 skipped (174)`; `Tests 2208 passed / 0 failed / 75 skipped (2284)`; exit 0; 31.6s. T08 passed. Skips are env-gated real-tuple/linux-only/browser oracles (e.g. `oci-gated-runtime.real-tuple` 15, `checkpoint-restore-linux` 10, `build-adapter-real` 7) |
| 3 | Root posture T08 reproduction | same vitest command, single file `store-single-active.test.ts`, uid 0 | **REPRODUCED** — `Tests 1 failed / 10 passed`, exit 1; `AssertionError: expected NaN to be 8` at test line 280; exit code preserved via `${PIPESTATUS[0]}` |
| 4 | T08 root cause | probe `q07r-t08probe.mjs` (uid 0): seed store, `chmod 0o444`, construct `SqliteStore` | **NO_THROW as root** — uid 0 (CAP_DAC_OVERRIDE) bypasses the file mode; the store's real main-DB write-admission probe legitimately succeeds, so READONLY(8) can never fire; the test's own `expect.unreachable("must throw")` AssertionError is swallowed by its catch and `Number(undefined.errcode)` → `NaN ≠ 8` |
| 5 | I001 static provenance suite | `bash scripts/image/test-i001-static.sh` | PASS — exit 0 |
| 6 | I001 alpine image build (local-real) | `bash scripts/inject-alpine-local.sh` with mirror/proxy transport (see Disclosures) | **BUILT** — exit 0, 277s, clean tree (`PORCELAIN_LINES=0`, `SOURCE_REPO_SHA=a3da876…`), build script sha256 `4cbe270d…`; publisher signature + all 6 pinned input digests verified by the script itself (base gpgv GOOD, FPR `F26AD…DF22`; pnpm `8c53af02…` via bridge) |
| 7 | cli npm-pack form | `pnpm pack` in `packages/cli` | PRODUCED but NOT an installable distribution form — `ecf-cli-0.1.0.tgz` sha256 `b79ab1e4…` (117570 bytes) contains raw TS sources + tests, `private: true`, no `bin`, exports `./src/index.ts`; install/`--help` smoke NOT_RUN_UNSUPPORTED (no CLI entry exists outside the workspace) |
| 8 | I001 artifact digests | `sha256sum` after build | qcow2 `d498bac01ed73c47ea1ec2c38ca6ff69de9b7c77513dd9f5c8f62205d9258318` (484M compressed, 3G virtual); build manifest `da35205a3a36222e56e05dc4f96dacd4e751b4727c4c7ca35d284a5f1b2a9f32` — `manifest: PASS (mode=build)` via `validate-worker-manifest.mjs`; manifest copied to this dir |
| 9 | Rollback / cleanup | driver teardown: bridge stop, hosts restore, `losetup -D`, `rm -rf /build`, verify gone | PASS — `ROLLBACK_OK /build removed (qcow2 was: present)`; bridge keys/CA deleted; hosts q07r lines = 0; pack tarball removed |
| 10 | `tools/task-check.sh` (workstation gate) | correct single-arg invocation on this worktree | **FAILED (exit 1)** — typecheck green; test step 2195P/2F/86S, both failures in `store-single-active.test.ts` (T02, T08) under **Windows-local** posture (SQLite byte-range locking does not reproduce POSIX-advisory busy; chmod readonly not enforced identically) — the same known-issue test file that passes 11/11 in the WSL non-root clean-room run. Pre-existing posture sensitivity, routed to K01/store owner with T08. Per 未绿不推送: nothing pushed, task-done NOT performed. A vitest side-effect (auto-updated `gateway-config` snapshot) was restored; worktree left clean. An earlier two-arg invocation hit a stale script usage (single path arg) and printed a false pass — disregarded |

## T08 disposition (known defect, routed — NO source change)

- T08's READONLY(8) leg asserts a **Unix permission-mediated** SQLite failure mode. Under uid 0 the
  precondition (a mode-444 file is unwritable) does not hold, so the failure is posture-dependent,
  matching RELEASE-HOLD's "known issue". The product behavior is correct in BOTH postures: the
  admission probe proves real write capability — root really can write, so refusing would be wrong.
- Route: owning concern = K01 / SQLite single-active store owner (`packages/control-plane`), as a
  test-design item (skip-or-adapt under uid 0, or assert on a root-unbypassable mechanism). Q07 is
  source read-only; no fix applied here.

## Packaging chain — what ran and what could not

Executed (item evidence above + `events.ndjson`):
1. `test-i001-static.sh` static provenance suite (syntax, trust gates, SSH-key structure, fail-closed
   user-data, sealed-manifest chain checks) — PASS.
2. `inject-alpine-local.sh` real build in WSL: Alpine base publisher-signature verified (gpgv, FPR
   `F26AD…DF22`) + pinned SHA512, all external tool inputs SHA256-verified against pinned constants,
   chroot injection, build-mode manifest validated (`validate-worker-manifest.mjs --mode build`),
   qcow2 + digest recorded, artifacts deleted with verification (rollback).
3. `pnpm pack` form inspection (item 7).

NOT_RUN_LOCAL (with reasons, per the no-simulation rule):
- `inject-alpine-cloud.sh`, `bake-builder-image.sh`, `prepare-woodpecker-image.sh` — designed to run
  on/in a fresh **cloud instance** (they mutate the host OS / require Aliyun import); no local run attempted.
- Sealed (`BOUND`) worker manifest — requires provider import/NodeImage registration; build-time
  manifest is intentionally `pending` per the script's own contract.
- Image boot smoke — requires qemu-system boot; out of scope for this task (I001 boot evidence lives
  with Q01's real-environment tuple).

## Truthful disclosures

- **Transport substitutions (reachability only; no trust gate weakened):** `dl-cdn.alpinelinux.org`
  and `registry.npmjs.org` are unreachable from this network on every transport (probe log in
  `events.ndjson`). Alpine base + apk repos used the TUNA mirror via the script's **first-party**
  `BASE_SOURCE_URL`/`APK_REPOSITORIES` overrides (publisher signature and pinned SHA512 still gate).
  node/go/plugin-git/woodpecker-agent used direct upstreams via the local proxy. pnpm tgz was served
  to the script by an **ephemeral local TLS bridge** (`q07r-npmmirror-bridge.mjs`, hosts entry +
  `CURL_CA_BUNDLE`, torn down at end) backed by `registry.npmmirror.com` — the exact source the
  script itself cites in `PNPM_CHECKSUM_SOURCE` as cross-confirmation; the script's unconditional
  pinned-SHA256 gate verified every byte. Bridge keys/CA deleted at teardown.
- **First attempt aborted:** attempt 1 died at the pnpm input (bridge v1 bug: web-stream `.pipe` +
  IPv6-first DNS race). All verified gates it passed (publisher signature, 4 tool digests) were
  re-executed in attempt 2, which completed. Full history in `events.ndjson`.
- **Pre-existing `/build` leftovers:** a 2026-09-30 `ecf-alpine-local.qcow2` + sealed manifest +
  `i001-r1-*` from a prior task were in `/build`; per the script's own design the new build replaces
  them. Digests + copies snapshotted to `leftovers-snapshot/` before overwrite.
- pnpm install warning: `@alicloud/openapi-core` build scripts ignored (pnpm default policy) —
  identical behavior to any frozen-lockfile CI install; recorded, not worked around.
- Shared services untouched: Windows `verdaccio-npm-cache`/`woodpecker-agent-local`/`postgres-18` up,
  `seaweedfs` Exited (pre-existing state, left as-is); WSL docker untouched.

## Files

- `events.ndjson` — incrementally appended event log (authoritative for commands/outputs)
- `logs/` — install, non-root regression (full), root T08 (full), I001 static, packaging driver
  stdouts (attempt 1 aborted + attempt 2 complete), bridge and pack logs
- `wsl-install.sh`, `wsl-regression-nonroot.sh`, `wsl-regression-root-t08.sh` — install + regression drivers
- `q07r-t08probe.mjs` — root READONLY-leg probe (root-cause evidence)
- `wsl-transport-probe.sh`, `wsl-packaging-preflight.sh`, `wsl-bridge-pack-check.sh`, `wsl-packaging-build.sh`, `wsl-evidence-copy.sh` — packaging drivers
- `q07r-npmmirror-bridge.mjs` — ephemeral TLS bridge (kept as evidence of the transport used)
- `ecf-alpine-local.qcow2.manifest.json` — build-time manifest produced by the real build
- `leftovers-snapshot/` — digests+copies of pre-existing `/build` artifacts before replacement
- `e3-result.json` — machine-readable summary

Note: the detailed in-build log inside `/build` was consumed by the mandatory rollback step; the
driver stdout plus the pinned build-script sha256 (`4cbe270d…`) allow exact reproduction.
