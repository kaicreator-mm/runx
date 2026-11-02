# verify/v0.6.3/agent-image — A01 official ZCode agent image (deterministic gate evidence)

| field | value |
|---|---|
| Task | [#650](https://github.com/kaicreator-mm/runx/issues/650) A01 `official-zcode-agent-image` (root; parent #631/#633; resolves #634 mechanism) |
| Execution authorization | Owner directive in #650 comment `6572589904` authorizes Web to repair within the unchanged frozen four-file write set despite the v4.18 profile gap; this is not a fabricated or retroactively accepted WEB Dispatch |
| Baseline | `version/v0.6.3` @ `5b451d0b162b58548b37f034f6fcede7a7a5e20a`; Web repair branch `web/v0.6.3-a01-provenance-hardening-r2` |
| Frozen refs | TASK-PACKS blob `add2117e1b5279bac9449b4e472bdf292a9ee120`, TASK-DAG blob `fa82c06c1617b6ab79c567d347732597aec8eaca`, pack `runx-v063-A01-local-builder-r1` (`claim_status=NOT_CLAIMED` at admission, native `blocked_by=[]` re-read empty) |
| Role | WEB_BUILDER owns source and deterministic fixtures; LOCAL_VALIDATION only for genuine environment-specific validation after stable Exact SHA; independent Review remains required |
| Write set | `scripts/image/agent-zcode-build.mjs`, `scripts/image/agent-zcode-provenance.mjs`, `packages/cli/src/agent-image-recipe.ts`, `verify/v0.6.3/agent-image/README.md` (exactly the four frozen paths; no other path touched) |

## What was built

The #634 mechanism, stated precisely: an instance `CreateImage` snapshot covers the
**whole source system disk** (floored by the instance type), so a ~1.1 GiB rootfs
inside a requested-5GiB builder became a **40 GiB** long-term image/snapshot. The
A01 chain avoids that layer entirely and proves size attribution with provider-level
evidence:

1. **Recipe contract** (`packages/cli/src/agent-image-recipe.ts`) — zod schemas for the
   pinned recipe and a complete image/snapshot evidence contract. Every
   `DiskDeviceMapping` must map one-to-one to a `DescribeSnapshots` record;
   A01 accepts exactly one system disk and no data disks. Import-path
   `consistent_small` requires the image, mapping and snapshot source-disk
   capacity to agree with the requested 5 GiB floor, and the full snapshot data
   size to remain within that bound. `assertConsistentSmall` remains the
   fail-closed `NodeImageRevision` registration gate (§12.2 / §7.5).
2. **Build recipe driver** (`scripts/image/agent-zcode-build.mjs`, dependency-free) —
   `plan` emits the exact 8-step E3 command list with every pin (fetch+gpg-verify base
   before mutation, sha256-gated Node/AppImage, chroot install, guest-image-only secret-hygiene scrub (virt-customize against root.qcow2; builder host is never scrubbed),
   `qemu-img convert -c`, ImportImage at `DiskImageSize=5`, fresh boot + attribution);
   `verify-artifact` is the fail-closed sha256 gate over downloaded bytes; `selftest`
   is the deterministic fixture gate (Node ≥ 24 required).
3. **Provider provenance driver** (`scripts/image/agent-zcode-provenance.mjs`,
   dependency-free) — `collect` records every image disk mapping and every matching
   snapshot, verifies the returned ID set is complete, and reads the documented
   Aliyun fields: `SourceDiskSize` (GiB) and `FullSnapshotSizeInBytes` (bytes).
   It never reads a nonexistent `Snapshot.Size` field or silently chooses
   `Snapshot[0]`. CreateImage attribution requires `DescribeDisks` system-disk
   evidence; guest filesystem size is not a substitute. Credentials are never
   recorded. `parse-df` records guest filesystem context; `attribute` is offline
   and fail-closed.
4. This README binds the evidence and the NOT_RUN disclosures.

## P1 guest-only secret-hygiene boundary — Web repair

The generated `secret-hygiene` step must never run guest absolute paths against the Linux builder host. It verifies that `root.qcow2` is a regular non-symlink qcow2 file, pins the guest format as `qcow2`, requires `virt-customize`, and applies every scrub command only through repeated `virt-customize --run-command` arguments against that guest image. All guestfish/loop/NBD mounts must be closed and the guest must be shut down; no other process may edit or hold the image concurrently. If the target image, exclusive access or tool is not available, stop before mutation. The builder host's machine ID, SSH host keys, user keys, logs and temporary files are outside the write target and must remain untouched. This is a source-level command-plan correction only; no E3 command has been executed.

## A01 source hardening — Web implementation in progress

R4 staging candidate branch: `web/v0.6.3-a01-host-safe-secret-scrub-r4`.
Implementation source HEAD before this README synchronization: `77f13bb715268659590e48c693e74b639b16c52a` (tree `0ea16035450fc3437164fbaff1eba711f5f5ea77`), based on
`version/v0.6.3@5b451d0b162b58548b37f034f6fcede7a7a5e20a`.

- **P1 snapshot attribution:** image metadata alone can no longer produce
  `consistent_small`. The full `DiskDeviceMappings` set must match the
  complete snapshot evidence one-to-one. The system mapping's `Size` and
  snapshot `SourceDiskSize` are logical capacities in GiB; the snapshot's
  `FullSnapshotSizeInBytes` is the data-size/cost evidence in bytes.
- **P1 command injection and build provenance:** Node must be an exact stable 24.x.y pin; ZCode
  version, official publisher host and exact version/architecture path are
  validated; Alpine must use the official host/path. All recipe-controlled
  command arguments are shell-quoted before a plan is emitted. A01 currently
  pins **x86_64 only**: the [official Node v24.21.0 archive](https://nodejs.org/en/download/archive/v24.21.0)
  publishes a Linux x64 musl binary but lists only the glibc Linux ARM64 binary;
  arm64 therefore fails closed until a separately verified musl build path exists.
- **P2 source disk:** CreateImage collection requires `--instance-id` and
  attribution requires the actual `DescribeDisks` system-disk record.
- **P2 all snapshots:** collector uses bounded ID batches plus `NextToken`,
  verifies every requested ID is returned exactly once, and writes the complete
  set to `snapshots.json`. The A01 recipe fails closed on extra data-disk
  mappings instead of silently ignoring them.
- **Evidence integrity:** collector refuses to reuse a non-empty evidence directory;
  `meta.json` binds provider, region, requested image ID, build path, snapshot ID order and
  optional source instance ID. The image projection includes the required region and
  creation time; DescribeImages must return the exact requested image ID and an Available
  image. DescribeDisks must return the exact source instance, region and system-disk type.
  `attribute` rejects mixed/stale files before classification. The offline JS validator
  checks the required TypeScript Zod evidence shape, including guest provenance, image
  identity, exact `accomplished` status and source-disk identity.

Regression fixtures now include image=5 GiB / requested=5 GiB /
full-snapshot-data=40 GiB, missing CreateImage source-disk evidence, wrong source
instance/region identity, wrong requested image ID, non-Available image metadata,
invalid TypeScript-contract metadata, mixed evidence collections, non-empty
output-directory refusal, incomplete snapshot mapping, extra data-disk mapping,
unsupported arm64 musl plans, mismatched Alpine/Node provenance pins, non-publisher
URLs and shell-shaped recipe values.

**Current-candidate gates:** the earlier Local Validation PASS at #650 comment
`6573421636` applies only to superseded HEAD `6956dafc8706336c5a6db43ef3256ec1017f9b57`.
R3 Local Validation at HEAD `556daabc81fdd78d0a9af11c4ebf633463fd0e51` passed syntax, build selftest, CLI typecheck and all 242 CLI tests, but failed the provenance selftest because one negative assertion expected `meta.image_id` while the validator correctly emitted `meta.image_id/image.image_id`. R4 corrects that assertion and scopes secret scrubbing to the qcow2 guest only. R4 has not yet been locally validated; Node 24 AST/syntax,
typecheck, deterministic selftests, full tests/build and Woodpecker are **NOT_RUN**
for this exact SHA. Required order: Local Validation syntax/preflight → focused/full
tests/build → exact-SHA Woodpecker. No prior SHA result is inherited.

## Aliyun evidence field units

- [DescribeImages](https://help.aliyun.com/en/ecs/developer-reference/api-ecs-2014-05-26-describeimages):
  `Image.Size` and `DiskDeviceMapping.Size` are GiB; when data disks exist,
  `Image.Size` describes only the system-disk snapshot.
- [DescribeSnapshots](https://help.aliyun.com/en/ecs/developer-reference/api-ecs-2014-05-26-describesnapshots):
  `SourceDiskSize` is GiB and `FullSnapshotSizeInBytes` is bytes.
  `SnapshotIds` accepts up to 100 IDs and the API supports `NextToken`.

The evidence directory must be fresh/empty before `collect`; the collector refuses
non-empty paths to prevent stale cross-run files. It now contains `image.json`,
`snapshots.json`, `disk.json` (optional for ImportImage, required for CreateImage),
`meta.json` (binds provider/region/image/snapshot/source-instance identity),
`guest-report.json`, and the generated `attribution.json`.
The old single-object `snapshot.json` format is not accepted because it cannot
prove that every mapped snapshot was collected.

## Historical deterministic gates — pre-hardening source SHA (Windows, Node v24.21.0, 2026-10-31)

| gate | command | result |
|---|---|---|
| syntax | `node --check scripts/image/agent-zcode-build.mjs` and `.../agent-zcode-provenance.mjs` | OK |
| Node24 build recipe gate | `node scripts/image/agent-zcode-build.mjs selftest` | PASS (asserts Node major ≥ 24, full-pin plan positives, missing-digest / non-24 node / key-material negatives, artifact digest gate) |
| fake cloud size attribution | `node scripts/image/agent-zcode-provenance.mjs selftest` | PASS (#634 shape → `snapshot_full_disk` + floor override + cost; import shape → `consistent_small`; missing snapshot → fail-closed; df parse determinism) |
| recipe typecheck | `pnpm --filter @ecf/cli typecheck` (`tsc --noEmit`) | EXIT=0 |
| CLI regression (touch surface + adjacency) | `pnpm --filter @ecf/cli test` (vitest) | 219 passed / 0 failed / 21 skipped, EXIT=0 |
| plan command over the real-pins fixture | `node scripts/image/agent-zcode-build.mjs plan --recipe <fixture>` | 8 steps, `import_disk_gib=5`, zcode appimage 3.16.3 |

The fixture recipe used for the `plan` check (real committed pins from the I001 chain:
Alpine 3.21.0 nocloud UEFI sha512 `260cce52…`, publisher key `F26ADFAD…`, Node 24.21.0
sha256 `34ab095a…`; ZCode AppImage 3.16.3 URL pinned, sha256 zeroed placeholder) is a
**local test input, not committed evidence** — the committed recipe state intentionally
fail-closes `plan` until the real digest is measured (see NOT_RUN).

## Historical NOT_RUN disclosures and current E3 requirements (no unexecuted gate counts as PASS)

| item | why | route |
|---|---|---|
| official ZCode AppImage download + digest pin | requires network fetch of the real artifact (publisher publishes **no sidecar checksum**; the digest is a measured transport fact recorded into the recipe at download time) | authorized E3 records `zcode.sha256` + byte size into the recipe JSON and re-runs `plan`/`verify-artifact` |
| qcow2 build (chroot install, compress, size ceiling) | requires a Linux build host with qemu-img/guestfish | same authorized E3; `plan` output is the frozen command list |
| ImportImage / fresh boot / secret-scan on real cloud | paid cloud effects are outside LOCAL_BUILDER authority | separately authorized E3; boot must be a distinct instance, `SECRET_ABSENT` scan per Q04 shape |
| live `collect` + `attribute` on the real image | requires the above | evidence dir → `attribute` must return `consistent_small` **before** any `NodeImageRevision` registration (`assertConsistentSmall` gate) |
| old image cleanup | #634 forbids deleting `runx-agent-zcode-min-3.14.3-r1` until the replacement passes acceptance | separate authorization only |

## E3 runbook (when authorized)

```sh
# 1. pin the artifact digest (replace the zeroed placeholder in the recipe JSON)
curl -fsSLo ZCode.AppImage 'https://cdn-zcode.z.ai/zcode/electron/releases/3.16.3/linux-x64/ZCode-3.16.3-linux-x64.AppImage'
sha256sum ZCode.AppImage   # → recipe .zcode.sha256, then: node scripts/image/agent-zcode-build.mjs plan --recipe <recipe.json>
node scripts/image/agent-zcode-build.mjs verify-artifact --recipe <recipe.json> --file ZCode.AppImage
# 2. execute plan.steps (fetch → build-rootfs → secret-hygiene → compress) on the Linux build host
# 3. import + boot + collect + attribute (plan.steps[6..7]); attribution verdict MUST be consistent_small
node scripts/image/agent-zcode-provenance.mjs attribute --evidence <dir> [--unit-price-per-gib-month <p>]
```

Evidence dir contract: pass a new empty directory to `collect`; it writes `image.json`, `snapshots.json`, `disk.json` (optional for ImportImage, required for CreateImage), and a `meta.json` collection binding. `parse-df` writes `guest-report.json`; `attribute` verifies the collection binding before writing `attribution.json`. No credentials are ever written or printed.
