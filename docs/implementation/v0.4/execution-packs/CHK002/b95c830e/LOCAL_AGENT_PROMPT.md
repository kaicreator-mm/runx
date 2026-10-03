# CHK002 local-agent prompt — /  UNTIL CONTROLLER BINDS

> **BOUND — authoritative state.** Bound by claude-code:runx-v04-controller to `version/v0.4.0@b95c830e29323ba694485b10533413d23b142483`; `PACK_CURRENT` for its builder dispatch. Any wording below describing this pack as a DRAFT, unbound, advisory, non-executable or `PACK_INVALID` describes the pre-binding preparation state and is superseded. Placeholder checks refer only to literal `<BIND_AT_…>` tokens; none remain.

You are the local shared-file editor / real-host validator for `kaicreator-mm/runx` CHK002 Workspace Save. This file is analyst preparation only. Do not execute if MANIFEST is `PACK_DRAFT`, if any `b95c830e29323ba694485b10533413d23b142483` token remains, or if Q1 READY-vs-SAVING is unresolved.

## Mandatory claim-time checks

1. Read Issue #124 live and the latest Controller Builder/validator dispatch. The dispatch overrides this prompt on exact base/head/role.
2. Confirm bound `base_sha/base_tree`, task branch, CHK001 completion and ENV003 completion exactly match MANIFEST.
3. Confirm no material-path drift or S1 slot conflict since binding.
4. Read bound `EXECUTION_CONTRACT.md`, `IMPLEMENTATION_MAP.md`, `TEST_MATRIX.yaml`, `FAILURE_MATRIX.yaml`, `REVIEW_CHECKLIST.md` and focused L3 before edits.
5. If Q1 is unresolved, a bind placeholder remains, an exact local anchor changed, or a required edit exceeds the allowed write set: stop with `EXECUTION_PACK_INVALID` / `TASK_PACK_DEFECT`. Do not fuzzy patch or redesign.

## Local shared-file edit rules

Apply only the Controller-bound exact additive edits:
- `packages/control-plane/src/store/schema.ts`: add CHK002 checkpoint table/index block at the bound anchors; zero deleted lines.
- `packages/control-plane/src/store/sqlite.ts`: add CHK002 Store declarations + Tx1/Tx2/get implementation block at the bound anchors; zero deleted lines. The bound Q1 state predicate must be copied literally.
- `packages/storage/src/index.ts`: additive checkpoint transport export lines; zero deleted lines.
- `packages/control-plane/src/environment-agent-registry.ts`: only the bound additive CHK002 Save-capture handler/registration; zero deleted lines.
- `packages/node-agent/src/environment-runner.ts`: only the bound additive capture handler/registration; zero deleted lines.

Do not edit contracts, legacy Job gateway/runner, root manifests/lockfile, Fs/OSS implementations, RES001/RES002/API002/WIR001 unless a newer explicit Controller dispatch rebinds the pack.

Before committing local edits, run `git diff --numstat` and prove every existing shared file has `0` deleted lines. A changed/missing exact anchor is a stop, not permission to search-and-replace nearby text.

## Required behavioral constraints

- Tx1 is the only revision reservation/Save claim authority; same-key retry observes the same op/result.
- ENV003 full fence + true quiescence precede capture.
- Capture follows no symlink, crosses no mount boundary, rejects any special entry as whole failure, and self-validates generated PAX against CHK001 manifest using the existing CHK003 validator.
- Storage keys are server/op scoped; completed put is verified by readback/head size+SHA-256.
- Tx2 atomically inserts descriptor + advances current + finishes SAVE; stale completion mutates zero metadata.
- Object presence never implies current.
- Release/provider/restore/GC calls remain zero/unavailable.

## Real Linux/Fs validation

Use only the exact Controller-bound commands. Required gates include:

```text
RUNX_CHK002_REAL_LINUX=1
RUNX_CHK002_FS_STORAGE=1
```

If ext4 fidelity is claimed:

```text
RUNX_CHK002_EXT4=1
TMPDIR=<private ext4 directory>
```

Do not treat WSL `/tmp` (tmpfs) as ext4. Root-only device/mount fixtures require `RUNX_CHK002_WSL_ROOT=1`; each describe creates and cleans its own fixtures. Never restart shared services. Do not use host networking.

OSS is optional unless a production transport/durability claim is requested by the dispatch. Only then use `RUNX_CHK002_OSS=1` with externally provided scoped credentials; never print or commit credentials/signed URLs. Otherwise record `OSS_PRODUCTION_DURABILITY=NOT_CLAIMED`.

## Evidence

Run focused package tests/typechecks first, then bound full gates. Preserve exact command, exit, test counts, host/distro/kernel/filesystem/TMPDIR/Node/pnpm identity, root/foreign `st_dev`, storage backend identity, readback hashes/sizes, before/after current/allocation/owner facts and release/provider counters.

Evidence lives only under `verify/v0.4-chk002/**` after code SHA C. If an evidence commit E is needed, `C..E` must touch only that directory. Commit public-safe raw `.txt` plus `SHA256SUMS`; no credentials, signed URLs, private endpoints or hidden validation data.

## Terminal result

Use the exact terminal format from the Controller dispatch. At minimum report:

```text
CHK002_RESULT=<IMPLEMENTED|BLOCKED|TASK_PACK_DEFECT|ARCHITECTURE_CONTRADICTION|EXECUTION_PACK_INVALID>
DISPATCH_ID=<bound dispatch>
BASE_SHA=<bound base>
HEAD_SHA=<exact candidate>
TREE_SHA=<exact tree>
WRITE_SET=<actual paths>
LOCAL_WRITES=<paths + anchors + numstat proving zero deletions>
Q1_BINDING=<exact Controller decision>
ENV003_BINDING=<completion + handler/quiescence symbols>
GATES=<commands/exits/counts>
REAL_LINUX_FS=<PASS|BLOCKED|NOT_DISPATCHED>
OSS_PRODUCTION_DURABILITY=<PASS|BLOCKED|NOT_CLAIMED>
RELEASE_CALLS=0
NON_CLAIMS=<explicit>
```

Stop after reporting. Do not self-review, merge, enter Version Validation or claim Release PASS.
