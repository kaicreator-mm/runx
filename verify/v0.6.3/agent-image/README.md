# verify/v0.6.3/agent-image — A01 official ZCode agent image (deterministic gate evidence)

| field | value |
|---|---|
| Task | [#650](https://github.com/kaicreator-mm/runx/issues/650) A01 `official-zcode-agent-image` (root; parent #631/#633; resolves #634 mechanism) |
| Execution authorization | Owner directive in #650 comment `6572589904` authorizes Web to repair within the unchanged frozen four-file write set despite the v4.18 profile gap; this is not a fabricated or retroactively accepted WEB Dispatch |
| Baseline | `version/v0.6.3` @ `5b451d0b162b58548b37f034f6fcede7a7a5e20a`; Web repair branch `web/v0.6.3-a01-provenance-hardening-r2` |
| Frozen refs | TASK-PACKS blob `add2117e1b5279bac9449b4e472bdf292a9ee120`, TASK-DAG blob `fa82c06c1617b6ab79c567d347732597aec8eaca`, pack `runx-v063-A01-local-builder-r1` (`claim_status=NOT_CLAIMED` at admission, native `blocked_by=[]` re-read empty) |
| Role | Web Builder is primary; per Owner instruction #725 comment `6587095478`, Local Agent may act as Builder/Repairer/Verifier/Reviewer after a task-specific GitHub ADS claim/handoff and within the frozen write set; independent Review must use a distinct operator/session |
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

## A01 source hardening — implementation complete; environment E3 pending

Current source candidate:

- PR: [#763](https://github.com/kaicreator-mm/runx/pull/763) (Draft; base `version/v0.6.3`)
- Branch: `web/v0.6.3-a01-provenance-hardening-r2`
- Base: `version/v0.6.3@5b451d0b162b58548b37f034f6fcede7a7a5e20a`
- The code-validation anchor is exact SHA `9eada46bf7d3d9718383bdfeab7af95a82214765` / Tree `46b34ac2c14b8269c44b398fad988aacc3a8ed0d`.
- A documentation-only follow-up reconciles this README with the completed validation/provenance receipts. That follow-up is not yet locally revalidated; the live PR #763 HEAD/Tree is authoritative and must be read back for the next validation/review handoff.
- The complete PR diff remains limited to the four frozen #650 paths; no deletions or out-of-scope paths.

### Implemented source safeguards

- **P1 snapshot attribution:** image metadata cannot produce `consistent_small` alone. The complete `DiskDeviceMappings` set must match the complete snapshot evidence one-to-one. System mapping capacity and snapshot `SourceDiskSize` are GiB; `FullSnapshotSizeInBytes` is the separate data-size/cost evidence.
- **P1 command provenance/injection:** Node is an exact stable 24.x.y pin; Alpine and ZCode publisher hosts and exact version/architecture paths are validated; recipe-controlled shell arguments are quoted; the recipe rejects embedded key/password/secret material.
- **P1 guest-only secret hygiene:** the scrub is executed through `virt-customize --format qcow2 -a root.qcow2 --run-command ...` against the guest image only. The target must be a regular non-symlink qcow2 file, the guest must be shut down, and guestfish/loop/NBD mounts and competing writers must be absent. Builder-host machine identity, keys, logs and temporary files are outside the mutation target.
- **P2 source disk:** CreateImage collection requires the exact source instance and its actual DescribeDisks system-disk record; guest filesystem size is not a substitute.
- **P2 complete snapshots/evidence integrity:** collection uses bounded ID batches and pagination, verifies every requested snapshot exactly once, binds evidence files to provider/region/image/build path/snapshot IDs/source instance, rejects stale or mixed evidence and refuses a non-empty output directory.
- A01 currently supports **x86_64 only** because the pinned official Node 24 musl distribution does not provide the required Linux arm64 musl artifact; arm64 fails closed.

### Exact-SHA local validation — PASS

Local Validation result is recorded at [#650 comment 6583803034](https://github.com/kaicreator-mm/runx/issues/650#issuecomment-6583803034):

- Exact HEAD `9eada46bf7d3d9718383bdfeab7af95a82214765`, Tree `46b34ac2c14b8269c44b398fad988aacc3a8ed0d`, base and four-path diff all matched.
- Windows x64, Node `v24.21.0`, pnpm `10.15.1`; clean worktree and unchanged lockfile.
- Both Node syntax checks PASS; build selftest PASS; provenance selftest PASS; CLI typecheck PASS; complete CLI suite PASS.
- **6/6 commands PASS**; 35 test files passed / 2 skipped; 242 tests passed / 21 skipped.
- Exact-SHA Woodpecker was not run: the installed release workflow has a manual event but its in-job branch guard only permits `main`, `version/v0.6.2` and `version/v0.6.3`. The A01 feature branch cannot pass that guard without changing workflow policy, which is outside this Task's write set.

### Official Linux AppImage provenance — PASS, transport pin only

Read-only provenance receipt: [#650 comment 6585623778](https://github.com/kaicreator-mm/runx/issues/650#issuecomment-6585623778).

- Official Install page href: `https://cdn-zcode.z.ai/zcode/electron/releases/3.16.3/linux-x64/ZCode-3.16.3-linux-x64.AppImage` (ZCode 3.16.3, x86_64).
- HTTPS 200, zero redirects, TLS verification passed; size `219401023` bytes.
- Measured SHA256: `49d007647b831ee5220ee34d097e038fb89a2df2c686b97aa3b6b02e7d0a0ba2`.
- ELF64 little-endian, AppImage type 2, x86-64 identity verified by byte inspection only.
- The publisher's v3.17.1 `SHA256SUMS` covers macOS/Windows assets only and contains no Linux filename. The measured digest is a **transport/build pin, not a publisher signature**. It has not been represented as publisher-authenticated.
- The measured digest is evidence available for a separately authorized E3 recipe input; it is not silently written into a committed recipe or treated as a signed release checksum.

### Current review and remaining E3 gates

- Independent exact-SHA R2 review remains required for the live PR #763 HEAD after the documentation-only follow-up has passed its exact-SHA preflight/validation. Reviewer must be distinct from Builder and Validator; prior review requests on older SHAs are superseded.
- Linux qcow2 build, real ImportImage, fresh boot, guest secret scan, live provider `collect` + `attribute`, and real cloud E3 remain **NOT_RUN**.
- No NodeImageRevision registration is permitted until live provider evidence returns `consistent_small`.
- Existing image `runx-agent-zcode-min-3.14.3-r1` must be preserved until replacement acceptance and separate cleanup authorization.
- No cloud/provider/production/Host effect, AppImage execution, CI trigger, merge or release has been performed or authorized by this source work.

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

The fixture recipe used for the historical `plan` check (real committed pins from the I001 chain:
Alpine 3.21.0 nocloud UEFI sha512 `260cce52…`, publisher key `F26ADFAD…`, Node 24.21.0
sha256 `34ab095a…`; ZCode AppImage 3.16.3 URL pinned, sha256 zeroed placeholder) is a
**local test input, not committed evidence**. The zeroed fixture digest is deliberately not the
real artifact pin. The official AppImage has since been downloaded and measured read-only;
the exact digest and its non-publisher-signature semantics are recorded in the current
"Official Linux AppImage provenance" section above. A future authorized E3 must re-download
the artifact and verify it against that measured digest before building.

## Historical NOT_RUN disclosures and current E3 requirements (no unexecuted gate counts as PASS)

| item | why | route |
|---|---|---|
| official ZCode AppImage re-fetch + digest verification | official URL, size and measured digest are already recorded above; no publisher sidecar checksum covers this Linux artifact | authorized E3 re-downloads the exact official URL, requires SHA256 `49d007647b831ee5220ee34d097e038fb89a2df2c686b97aa3b6b02e7d0a0ba2`, records byte size and supplies the value as `zcode.sha256`; mismatch stops the build. This is a transport pin, not a publisher signature |
| qcow2 build (chroot install, compress, size ceiling) | requires a Linux build host with qemu-img/guestfish | separately authorized E3; `plan` output is the frozen command list |
| ImportImage / fresh boot / secret-scan on real cloud | real cloud/provider mutation is not authorized by the source or provenance work | separately authorized E3; boot must be a distinct instance, `SECRET_ABSENT` scan per Q04 shape |
| live `collect` + `attribute` on the real image | requires the above | evidence dir → `attribute` must return `consistent_small` **before** any `NodeImageRevision` registration (`assertConsistentSmall` gate) |
| old image cleanup | #634 forbids deleting `runx-agent-zcode-min-3.14.3-r1` until the replacement passes acceptance | separate authorization only |

## E3 runbook (when authorized)

```sh
# 1. re-fetch and verify the official artifact against the previously measured transport pin
curl -fsSLo ZCode.AppImage 'https://cdn-zcode.z.ai/zcode/electron/releases/3.16.3/linux-x64/ZCode-3.16.3-linux-x64.AppImage'
printf '%s  %s\n' '49d007647b831ee5220ee34d097e038fb89a2df2c686b97aa3b6b02e7d0a0ba2' ZCode.AppImage | sha256sum -c -
# Supply that exact measured digest as recipe.zcode.sha256; a mismatch is a hard stop.
node scripts/image/agent-zcode-build.mjs plan --recipe <recipe.json>
node scripts/image/agent-zcode-build.mjs verify-artifact --recipe <recipe.json> --file ZCode.AppImage
# 2. execute plan.steps (fetch → build-rootfs → secret-hygiene → compress) on the Linux build host
# 3. import + boot + collect + attribute (plan.steps[6..7]); attribution verdict MUST be consistent_small
node scripts/image/agent-zcode-provenance.mjs attribute --evidence <dir> [--unit-price-per-gib-month <p>]
```

Evidence dir contract: pass a new empty directory to `collect`; it writes `image.json`, `snapshots.json`, `disk.json` (optional for ImportImage, required for CreateImage), and a `meta.json` collection binding. `parse-df` writes `guest-report.json`; `attribute` verifies the collection binding before writing `attribution.json`. No credentials are ever written or printed.


## Cell bootstrap entry (#825) — manifest-driven, star topology, no vendor boot channel

The A01 E3 proved the Alpine nocloud cloud-init ships ZERO datasource classes (serial-console
evidence, #650@6725407632): vendor user-data/key-injection can never bootstrap this image.
The replacement (Owner-decided, #659@6728136914/#659@6728183680) is baked into the image:

- Recipe field `agent_entry` (`AgentImageEntrySchema`, agent-image-recipe.ts):
  `{ entry_version, cell_nfs_endpoint: "host:/export/path", boot_timeout_seconds }`.
  Absent = legacy A01 image shape (backward compatible).
- Plan gains `agent-entry-packages` (build-time `apk add nfs-utils`) and `agent-entry-install`
  steps; `node scripts/image/agent-zcode-build.mjs emit-entry --recipe <r> --out <dir>` writes
  the four guest files (`agent-entry.sh`, `manifest-check.mjs`, `manifest-kind.mjs`,
  `ecf-agent-entry.initd`) with per-file sha256 in its JSON output; the install step
  `virt-customize --upload`s them and enables the openrc service (`rc-update ... default`).

### Entry contract (fail-closed at every hop)

1. **identity** — read the Aliyun metadata service (`100.100.100.200`, the ONE read-only
   vendor primitive); no id → FATAL.
2. **mount** — `mount -t nfs4` the baked `cell_nfs_endpoint` (the Cell's CENTRAL runx
   instance — the worker's only network + storage peer); timeout → FATAL.
3. **manifest** — `/cell/agent-boot/<instance_id>.json` must exist and validate
   (`manifest-check.mjs`): `instance_id` MUST equal this instance, `kind` ∈
   {woodpecker-agent, zcode-llm-agent, cell-runtime}, `lease_id` + `node_image_revision_id`
   required. Any failure → FATAL (a lost/foreign manifest never executes).
4. **dispatch** — `exec /cell/agent-boot/handlers/<kind>.sh "$MANIFEST"`; handlers are staged
   on the Cell NFS by the runx control side. **Task kinds live in manifests and NFS-staged
   handlers, never in image variants.**

The central runx instance WRITES the manifest BEFORE creating the worker (it knows the
instance id from the provider response), so the chain needs no inbound port, no public IP,
no SSH and no vendor injection channel. `entry_script_sha256` in the `plan` summary binds
the generated entry bytes for the build manifest.
