# verify/v0.6-cloud-image — Q04 (#359) real Cloud image + Native evidence

## Binding

| field | value |
|---|---|
| Task | #359 Q04 real Cloud image + Native qualification |
| Claim | `Q04VAL-20261012T164052Z-676FBC1` (posted before any test) |
| Source baseline | `planning/v0.6-task-dag` @ `676fbc1bf8c38c13c0e96ef8582e0c9a267eb4d6`, tree `bccda136fe16f56e284929e3ae0a9d683aad9bd1` |
| Source writes | none — read-only validation |
| Provider | Aliyun ECS `cn-wulanchabu` / zone `cn-wulanchabu-d`, credentials exclusively from `ALIBABA_CLOUD_ACCESS_KEY_ID/SECRET` env (never recorded) |
| Date | 2026-10-12T23:11–23:26Z |

## Chain executed (D-07 / CJ4 / Issue #359) — `ALL_ORACLES_PASS` (exit 0)

1. **O1 prepare** — postpaid spot builder `ecs.e-c1m2.large` (cloud_essd_entry
   20GB→image 40GB after resize note below) from public
   `ubuntu_24_04_x64_20G_alibase_20260916.vhd`; bounded prepare script via
   ECS Cloud Assistant (the provider agent channel): Node v24.21.0 tarball
   transported over OSS **intranet** (`oss-cn-wulanchabu-internal`, I001
   chain shape — the RAM policy denies EIP allocation on this key and the
   spot instance has no public egress, so the artifact rode OSS with a
   presigned GET) and **sha256-verified on the VM**
   (`fd8e59d5…cb2d6`, `DIGEST_OK`); runx agent probe + deps marker
   installed; exit 0 recorded.
2. **O2 secret hygiene** — a temporary credential planted (`/root/.q04-temp-cred`,
   mode 600), scrubbed (`shred -u`), absence verified before imaging.
3. **O3 quiesce + CreateImage** — StopInstance(force) → CreateImage →
   polled to `Available` (`m-0jlj276ytf6lwl0duvk1`, 40GB, recorded as
   provider-AVAILABLE, explicitly NOT yet qualified).
4. **O4/O5 distinct fresh boot + verification** — a NEW instance
   (`i-0jlghkhb71guzve390jz`) booted from the image; Cloud Assistant verify:
   `agent=runx-node-probe`, `node v24.21.0`, `abi=x86_64` (matches builder),
   network egress OK (intranet mirror), deps marker present
   (`deps=2026-10-12T23:20:31Z`), **`SECRET_ABSENT`** — the scrubbed
   credential is not in the image — and root fs 39943M ≥ provider disk
   minimum for the type.
5. **Cleanup** — both instances force-deleted (verified gone), image deleted,
   snapshots deleted, SG/VSwitch/VPC deleted, OSS object deleted (204) and
   bucket delete attempted (403 — RAM-restricted bucket deletion on this
   key; bucket `q04-e3-assets` left empty; disclosed). Final account sweep
   removed every `q04e3-*` VPC leftover from the iteration cycles; zero
   instances/images/snapshots remain.

## Cost (bounded)

Two spot `e-c1m2.large` instances for ≈13 and ≈3 minutes (spot ≈¥0.019/h →
<¥0.01), one 40GB custom image for ≈3 minutes, ~32MB OSS intranet traffic
(free), Cloud Assistant invocations (free). Total well under ¥0.1.

## Named suites (exact tree, local)

| command | result |
|---|---|
| `vitest run test/v06-image-qualification.test.ts` (cli) | 6P/0F |
| `vitest run test/v06-execution-gate.test.ts` (node-agent) | 3P/0F |

Docker baseline (R01 path) remains separately qualified and was NOT re-run
here — no parity claim is inferred from this cloud evidence (D-08 keeps the
comparison matrix with Q05).

## Truthful disclosures

- Committed command output redacts ephemeral OSS presigned query credentials (`OSSAccessKeyId` value and `Signature`); the digest/transport/result facts remain intact.
- The key's RAM policy denies `AllocateEipAddress`, and this spot instance
  type has no public egress; the node artifact therefore rode OSS intranet
  with a presigned URL (digest-verified on the VM) instead of a public
  download. This is the same OSS transport the I001/B01 chain pins.
- `DeleteBucket` is RAM-denied; the bucket is left empty (objects deleted).
- Iteration cycles (12 aborted attempts before the green run) each cleaned
  up or were swept; the account now shows zero q04 instances/images/
  snapshots/VPCs. All attempts are logged in `events.ndjson`.
- Native admission: this evidence qualifies the Aliyun
  prepare→CreateImage→fresh-boot→verify chain for THIS pinned tuple
  (region/type/image/disk). It does not by itself admit Native execution —
  R01's Native stage stays gated on B01 review + this positive Q04 evidence,
  and P0 Service remains Docker-only per D-08b.

## Disposition

`QUALIFIED` — the frozen image-qualification contract (D-07/CJ4) held
end-to-end on the real provider: bounded prepare with digest-verified deps,
secret scrub proven absent from the image, provider AVAILABLE never treated
as QUALIFIED until the distinct fresh boot verified agent/ABI/network/deps/
disk. Provider minimum disk fact recorded (40GB image / ~39.9GB root fs for
`ecs.e-c1m2.large`).
