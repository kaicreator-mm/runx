# verify/v0.6.3/agent-image — A01 official ZCode agent image (deterministic gate evidence)

| field | value |
|---|---|
| Task | [#650](https://github.com/kaicreator-mm/runx/issues/650) A01 `official-zcode-agent-image` (root; parent #631/#633; resolves #634 mechanism) |
| Dispatch / Claim | `runx-v063-A01-local-builder-r1`; Inbox pickup `6548375109` → formal `DISPATCH_CLAIMED` `6548383583` (read back unique; attempt `zcode-local-v063a01-20261031T195600Z-k8q2`, notification `6547691667`) |
| Baseline | `version/v0.6.3` @ `100dcf44a126669f92ba744a8e90a7cec92165cb`; JIT branch `task/v0.6.3-a01-official-agent-image-r1` @ pack pin `c9663d8e716d22b37a294cfd9c6d70581c053caa` (single-file MANIFEST on top of the baseline) |
| Frozen refs | TASK-PACKS blob `add2117e1b5279bac9449b4e472bdf292a9ee120`, TASK-DAG blob `fa82c06c1617b6ab79c567d347732597aec8eaca`, pack `runx-v063-A01-local-builder-r1` (`claim_status=NOT_CLAIMED` at admission, native `blocked_by=[]` re-read empty) |
| Role | builder (LOCAL_BUILDER / LOCAL); review policy `required` — independent Reviewer + exact PR SHA is the next routed step |
| Write set | `scripts/image/agent-zcode-build.mjs`, `scripts/image/agent-zcode-provenance.mjs`, `packages/cli/src/agent-image-recipe.ts`, `verify/v0.6.3/agent-image/README.md` (all new files; no other path touched) |

## What was built

The #634 mechanism, stated precisely: an instance `CreateImage` snapshot covers the
**whole source system disk** (floored by the instance type), so a ~1.1 GiB rootfs
inside a requested-5GiB builder became a **40 GiB** long-term image/snapshot. The
A01 chain avoids that layer entirely and proves size attribution with provider-level
evidence:

1. **Recipe contract** (`packages/cli/src/agent-image-recipe.ts`) — zod schemas for the
   pinned recipe (publisher-verified Alpine cloud base per the I001 trust model, official
   Node 24 musl tarball, official ZCode artifact from `https://zcode.z.ai/en#all-downloads`),
   the three-layer `ImageSizeEvidence` record, the fail-closed
   `classifyImageSizeDiscrepancy` attribution core (verdicts `consistent_small`,
   `disk_size_bound`, `snapshot_full_disk`, `unexpected_expansion`,
   `insufficient_evidence`), the `assertConsistentSmall` registration gate and
   `buildAgentImageRevision` emitting a `NodeImageRevision` (§12.2,
   `system_disk_gib` pinned to the §7.5 target of 5).
2. **Build recipe driver** (`scripts/image/agent-zcode-build.mjs`, dependency-free) —
   `plan` emits the exact 8-step E3 command list with every pin (fetch+gpg-verify base
   before mutation, sha256-gated Node/AppImage, chroot install, secret-hygiene scrub,
   `qemu-img convert -c`, ImportImage at `DiskImageSize=5`, fresh boot + attribution);
   `verify-artifact` is the fail-closed sha256 gate over downloaded bytes; `selftest`
   is the deterministic fixture gate (Node ≥ 24 required).
3. **Provider provenance driver** (`scripts/image/agent-zcode-provenance.mjs`,
   dependency-free) — `collect` gathers the three layers from live Aliyun APIs
   (DescribeImages size GiB, DescribeSnapshots bytes→GiB, DescribeDisks source system
   disk; credentials never recorded), `parse-df` turns an in-guest `df -BG /` transcript
   into `guest-report.json`, `attribute` classifies OFFLINE and **exit 2 fails closed**
   when any layer is missing; `selftest` replays the exact #634 shape (requested 5 /
   guest fs 3 used 1 / image 40 / snapshot 40 → `snapshot_full_disk` +
   `disk_floor_override`, snapshot cost 40 GiB × unit price) and the A01 import shape
   (image 5 == import floor 5 → `consistent_small`, used bytes irrelevant).
4. This README binds the evidence and the NOT_RUN disclosures.

## Deterministic gates — executed locally (Windows, Node v24.21.0, 2026-10-31)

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

## NOT_RUN (no unexecuted gate counts as PASS)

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

Evidence dir contract: `image.json`, `snapshot.json`, `disk.json` (optional), `meta.json`
from `collect`; `guest-report.json` from `parse-df`; `attribution.json` written by
`attribute`. No credentials are ever written or printed.
