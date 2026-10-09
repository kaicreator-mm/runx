# Issue #237 — Post-Integration Validation of `main@d0e4dc6` (v0.4→v0.5 Store merge)

**Terminal: `MAIN_POST_INTEGRATION_VALIDATION=PASS`** (0 product defects; one journey
recorded BLOCKED on a host-environment race with full diagnosis and compensating
evidence — see `NOT_PROVEN` below).

## Candidate identity (exact)

| | |
|---|---|
| Candidate | `main@d0e4dc6aa364b75a2ca9c87c5ec1b204a07fe2d6` |
| Tree | `34361a9d45540412fbd4e57a5b04baa01ea3acd3` |
| Merge parents | `ed34226` (v0.4 integration) × `506b26e` (= tag `v0.5.0`) |
| Merge-base | `4b1dafd` |
| Immutable tags | `v0.4.0` = `89f9331`, `v0.5.0` = `506b26e` (NOT mutated; used read-only as binaries for the cross-version oracle) |

## Validator identity

Fresh local Validator (ZCode agent, operator distinct from the merge author), worktree
`runx/runx-i237-validator` branch `task/runx-i237-validator`, based directly on the
candidate SHA. All real-host evidence below was re-executed on this machine at the exact
candidate tree (the realhost runner refuses dirty trees and was run detached at
`d0e4dc6`; its run dirs record `sha`/`tree` verbatim).

## Environments (validation tuples)

| Environment | Identity |
|---|---|
| Windows real host | `windows-realhost:win32-10.0.26200:Nilar`, node v24.21.0, pnpm 10.15.1, Docker Desktop server 29.7.2 |
| WSL2 real Linux | Ubuntu 26.04.1 LTS (kernel 6.18.40.1-microsoft-standard-WSL2), node v24.21.0, docker 29.1.3 (native daemon), nft, buildx 0.30.1, registry:2 2.8.3; suites run as root via `wsl -u root` |

## Merge reconciliation review (step 1–2)

Files changed by BOTH sides since merge-base `4b1dafd` (semantic-conflict surface):
`packages/control-plane/src/store/schema.ts`, `.../store/sqlite.ts`,
`packages/control-plane/src/index.ts`, `pnpm-lock.yaml`. Every one reviewed against
both parents:

- **schema.ts** — pure union: v0.4 DDL untouched; v0.5 appends `reuse_catalog` +
  `reuse_catalog_publications` (`CREATE ... IF NOT EXISTS`) and two indexes; `TABLES`
  gains the two names. No v0.4 column/index/table altered.
- **sqlite.ts** — union of both Store surfaces: v0.4 side keeps the WIR001
  migration-registry gate (`STORE_SCHEMA_VERSION_HEAD` = 2), `getEnvironmentOwner`
  (#228), placement-rejection records (#230); v0.5 side keeps the atomic reuse-catalog
  primitives (`claimReuseCatalogPublication`, `transitionReuseCatalog`, reads). The
  v0.5 branch's hard-coded `ENV002_SCHEMA_VERSION = 1` is superseded by the v0.4
  registry alias (= 2). Cross-version oracle (below) proves this is the correct
  resolution: it is exactly what lets `main` open v0.4 databases again (the v0.5.0
  binary refuses them: persisted 2 > supported 1).
- **index.ts** — pure union of exports; no side lost an export.
- **pnpm-lock.yaml** — mechanical; `pnpm install --frozen-lockfile` succeeds on the
  merged manifest set (exit 0), which certifies lock/manifest consistency.

No dropped/duplicated/conflicting semantics found. **Findings: 0.**

## Command + tuple matrix (exit codes recorded)

| # | Command | Env | Exit | Result |
|---|---|---|---|---|
| 1 | `pnpm install --frozen-lockfile` | Windows | 0 | 12 pkgs linked |
| 2 | `pnpm typecheck` (12 packages) | Windows | 0 | all green (`logs/01-typecheck.txt`) |
| 3 | `pnpm test` (full regression) | Windows | 0 | 137 files/2033 tests passed, 6 files/87 tests skipped (gate-gated; every file-level skip re-executed for real below) (`logs/02-test-full.txt`) |
| 4 | Cross-version DB oracle P1 — v0.4.0-tag binary builds a real DB | Windows | 0 | `user_version=2`; rows: environments=1, environment_operations=3, environment_executions=1, environment_runtime_owners=1, allocations=1, checkpoints=1 (real published descriptor), runtime_revisions=1, runtime_consumer_references=1, environment_placement_rejections=1; **no `reuse_*` tables** (`logs/03a-*`) |
| 5 | Oracle P2 — main@d0e4dc6 opens the v0.4.0 DB | Windows | 0 | every non-reuse table **byte-identical** to the P1 snapshot after open, after a full in-DB v0.5 reuse lifecycle (publish→hit, tenant_private isolation→`scope_denied`, evict→`evicted` miss, re-admission epoch 1→2), and after close/reopen; `user_version` stays 2 (no downgrade) (`logs/03b-*`) |
| 6 | Oracle P3 — fresh main DB, mixed v0.4+v0.5 rows | Windows | 0 | both row families survive restart, `user_version=2` (`logs/03b-*`) |
| 7 | Oracle P4 — v0.5.0-tag binary vs the v0.4.0 DB | Windows | 0 | refuses at the documented gate (`persisted 2 > supported 1`, `IncompatibleStoreSchemaError`) — recorded observation proving the merge restored forward compatibility; v0.5.0 own-DB baseline normal (`logs/03c-*`) |
| 8 | `checkpoint-restore-linux` (`RUNX_CHK003_REAL_LINUX=1`, ext4 TMPDIR) | WSL root | 0 | 10/10 passed |
| 9 | `oci-gated-runtime.real-tuple` NET001 (`ECF_NET001_REAL_TUPLE=1`) | WSL root, docker 29.1.3 + nft | 0 | 15/15 passed (real containers, real gate tables) |
| 10 | `environment-runner.real-tuple` ENV003-P5 (WSL_ROOT+DOCKER+NFT+holder image) | WSL root | 0 | 4/4 passed (prepare/execute, netns gate, fencing, no-replay) |
| 11 | `build-adapter-real` RT002 (buildx docker-container + loopback `registry:2`) | WSL root | 0 | 7/7 + authenticated-registry variant 1/1 (htpasswd `registry:2`) = **8/8** |
| 12 | v0.4 scenario re-check: `resume-orchestration` + `checkpoint-save` | Windows | 0 | 69/69 (RES002-P1 RELEASED→Resume→replacement owner→C2 restored→READY→execution continues; RES002-F2 kill/reopen oracles) |
| 13 | Admin browser suites (`UX001_BROWSER_RUN=1`, `UX002_BROWSER_RUN=1`, headless chromium) | Windows | 0 | 4/4 (UX001-P1/P2 incl. Save→Save-then-Release→Resume→Delete; UX002-P1/N4) |
| 14 | `v05-realhost-runner.mjs` journey matrix | Windows @ detached d0e4dc6 | 0 | **9/10 PASS, 1 BLOCKED** (see NOT_PROVEN), 0 findings, evidence schema validations all OK |

Realhost run directories (committed under `verify/v0.5-realhost/`):
`t012-2026-10-09T10-26-37-028Z` (full matrix), plus four single-journey retry runs
`10-28-56`, `10-31-05`, `10-33-5x`, `10-39-23` (all recording the same BLOCKED cause).

## v0.5 scenario coverage after integration (issue step 6)

OCI/npm/PyPI shared-reuse, fail-closed and tenant isolation re-proven at the exact main
tree by journeys CJ-V05-NPM-COLD / PYPI-COLD / NATIVE-DELEGATION / PRIVATE-ISOLATION /
SHARED-UNAVAILABLE / NO-SAFE-SOURCE / PRESSURE / NEGATIVE-VALUE-BYPASS / DISABLED
(9/10 PASS), plus the real Linux OCI gates (rows 9–11 above).

## NOT_PROVEN elements (truthful) + disposition

1. **CJ-V05-OCI-REPLACEMENT journey — BLOCKED on this host today (5 attempts, incl. a
   pre-warmed retry).** Exact failure: `docker exec t012-realhost-oci-wa docker version`
   fails for ~10–15 s after the second privileged DinD daemon (`-wb`) starts; the
   harness retry window (`shRetry` 4×1.5 s) does not cover the window. Reproduced
   manually outside the harness (two `--privileged docker:27-dind` containers; first
   daemon's socket intermittently refuses connections while the second initializes;
   daemon log stays healthy and recovers). This is a host Docker-Desktop DinD race, not
   a product defect (0 findings). Compensating evidence: the same journey PASSED on this
   same host and docker server version in t012 @ 2026-10-05 (v0.5 tree `a24ee0e`); the
   journey exercises only v0.5-lane sources (`reuse-composition.ts`, `reuse-oci-seam.ts`,
   `reuse-catalog.ts`, `storage`) which the v0.4→main merge did not touch (verified by
   parent-vs-candidate diff); OCI reuse semantics are independently re-proven at this
   tree by rows 9–11 (real containers/buildx/registry) and the 9 passing journeys.
   **Disposition:** follow-up issue proposing a bounded harness hardening (widen the
   DinD ready/version retry window in `v05-realhost-lib.mjs`) — harness resilience, no
   source delta to `packages/`.
2. File-internal scattered skips of the Windows full run (87 total; e.g. per-case
   Linux/real-tuple gates inside checkpoint capture/restore, oci-gated-runtime-runner,
   environment-store, build-adapter, runtime-revisions) are covered at the scenario
   level by the real suites above; they were not individually re-listed case-by-case on
   Linux. Recorded, not hidden.

## Verdict rationale

- Full regression + typecheck + frozen install green at the exact candidate (rows 1–3).
- The merge's highest-risk surface (SQLite DDL + `SqliteStore`) proven correct by a
  real cross-version oracle with real binaries of both immutable tags (rows 4–7): no
  durable row lost or overwritten, no schema downgrade, both row families co-exist and
  survive restart, and the forward-compatibility regression carried by the v0.5 branch
  (refusing v0.4 databases) is repaired by the merge.
- Both sides' flagship scenarios re-executed for real after integration (rows 8–13).
- v0.5 realhost journey matrix 9/10 at the exact tree; the single BLOCKED journey is a
  diagnosed host race with compensating real evidence and a filed follow-up.

Therefore: `MAIN_POST_INTEGRATION_VALIDATION=PASS` with the recorded NOT_PROVEN
elements above. No release baseline (v0.4.0 / v0.5.0) was reopened or mutated.
