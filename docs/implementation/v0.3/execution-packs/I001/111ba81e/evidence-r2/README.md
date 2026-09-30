# I001 R2 evidence packet — same-PR repair of #74 CHANGES_REQUESTED

Sanitized, digest-bound evidence for the I001 R2 validation executed on
2026-09-30, repairing the two P1 and two P2 findings of review #74
(comment 5910733001) on PR #49. Supersedes `../evidence-r1/` (kept unmodified
as the historical record).

## Exact chain (single build HEAD; validation-driver/evidence-only commits
## after the build change none of the bytes below)

```text
candidate HEAD = 055689cd91a9c3fb8c8ace215e70583bf0d9ebab
  (branch task/v0.3-I001-worker-image-provenance; build ran from a clean
   checkout of exactly this SHA; clean-tree asserted by the build script)

clean trusted build at 055689cd (build host: WSL2 Ubuntu 26.04, root)
  -> publisher gate: gpgv Good signature over the Alpine base bytes under the
     committed publisher key F26ADFADBAE702EF7AF637459DA7EF23BFFCDF22
     (key bytes from alpinelinux.org/keys/tomalok.asc; checksum-authentication.md)
  -> five pinned tool SHA256 verified in-run (node, go, plugin-git,
     woodpecker-agent, pnpm)
  -> OUTPUT /build/ecf-alpine-local.qcow2
     SHA256  ff01f2a1cf17651a525ab11b394de2c8c08b8a11a6570eea4b8479b556f3587b
     qcow2, 394 MiB compressed, 3 GiB virtual
  -> build manifest (PENDING)      build-manifest.json
     sha256 0a81080b6f1fb6ff9abf906b3a8887309a2c87fdc725031d9ce43190ade0730a
  -> OSS spotpick-ecf-img@ap-southeast-1
     ecf-i001/055689cd…/ecf-alpine-local.qcow2 (413611008 bytes, 129 s)
  -> OSS GET streamed back and hashed: sha256 == output SHA256, 48 s
     (oss-digest.json, matches_expect=true, verified_at 2026-09-30T14:12:25Z)
  -> Aliyun ImportImage (UEFI)  m-t4ng42o9z10bduq9pptx  Available 100%
     (DescribeImages CreationTime 2026-09-30T14:14:37Z)
  -> formal CP NodeImage revision ni-aliyun-i001r2-055689cd registered through
     the real Control Plane (scripts/image/cp-dev-server.mjs boots the
     production server/api code, SQLite store, admin bearer auth;
     POST /v1/node-images/register HTTP 201, activate=false) with
     digest = ff01f2a1… and build_source = i001:055689cd…
     registry contains this revision_id EXACTLY ONCE (driver-enforced)
  -> real instance i-t4nj1bitmcz4khyr70uf (ecs.e-c1m2.large, ap-southeast-1c,
     PostPaid, public IP 43.98.81.180, DescribeInstanceAttribute CreationTime
     2026-09-30T15:03:39Z second precision, SG SSH ingress restricted to the
     validation egress /32s, Aliyun user-data marker via metadata)
  -> guest validated over break-glass SSH (throwaway ed25519 key):
     guest-validation.txt, guest clock 2026-09-30T15:04:35Z
  -> SEALED manifest (written LAST, sealer wall clock)
     sealed-manifest.json  sha256 166509b41849f78905f47be254bc083bbab3908945919ca92a645b78c5bd6c7b
     sealed_at 2026-09-30T15:07:09Z
     strict bound-mode validation PASS (validate-worker-manifest.mjs)
```

## Primary-record chronology (enforced at seal AND validation)

```text
built_at         14:04:16Z  [build host, manifest]
  <= oss.verified_at   14:12:25Z  [driver oss-digest record]
  <= image_created_at  14:14:37Z  [DescribeImages CreationTime]
  <= revision.created_at 14:26:17Z [CP registration wall clock]
  <= instance_created_at 15:03:39Z [DescribeInstanceAttribute CreationTime]
  <= guest_validated_at 15:04:35Z [guest clock over SSH]
  <= sealed_at         15:07:09Z  [sealer wall clock — written LAST]
```

The sealer and the strict validator both reject any inversion. The R1 defects
(sealed_at 10:13 predating revision created_at 10:35; guest date 10:12
predating instance creation; duplicate revision_id; unverified OSS digest)
are each structurally impossible in this chain: the seal happens last, the
driver refuses duplicate registration, and the OSS object digest is
GET-verified against the output bytes.

## What this packet repairs (vs review #74 findings)

- **P1-1 publisher authentication**: the base checksum is no longer
  cross-mirror-consensus-authenticated. The committed Alpine cloud-images
  publisher key (fingerprint-pinned, bytes committed in-repo, obtained from
  the publisher's TLS-authenticated website and cross-confirmed against the
  official cloud page) must gpgv-verify a detached signature over the exact
  base bytes before any mutation (checksum-authentication.md).
- **P1-2 formal binding**: unique CP revision (exactly one record),
  GET-verified OSS object byte digest == output digest, provider image and
  instance CreationTimes from provider primary records, monotonic UTC
  chronology with the seal written last.
- **P2-2 sanitized packet consistency**: every file below was captured
  verbatim from its primary source at run time; no timestamp was edited by
  hand. The measured ~10–20 s build-host↔provider clock skew and the
  first-instance relaunch it motivated are disclosed in provider-tuple.txt.

## Files (sha256; see packet-digests.txt for the complete table)

| file | digest |
|---|---|
| sealed-manifest.json | 166509b41849f78905f47be254bc083bbab3908945919ca92a645b78c5bd6c7b |
| build-manifest.json | 0a81080b6f1fb6ff9abf906b3a8887309a2c87fdc725031d9ce43190ade0730a |
| build-tuple.txt | 58c186bf147d8f9fb708bb4ee494243605b82af9c9f894c5dfcf1ce7a4001289 |
| build-log.txt | 37452efae1222f07f103d7276143254fa10b3f210cdb94bf899f3b5409aa433e |
| oss-digest.json | 7ec4b3da11d83830a6889833036b73f6071830c83193f8fab99ecfd7cf3ec260 |
| provider-image.json | c3c20655c06c0876b87943b87e1c62bb9bab9fbed193cafa5af8ab0fae0efd7a |
| provider-instance.json | b1b6f45269efb2e53d402f59103c9b6d0ae898c055f8fe0ed5fc259aedda557d |
| cp-nodeimage-registry.json | ee13ea2ff63b7a9979d5f46e2180a2f0a51872b12b2f532342b42f3b853dc259 |
| guest-validation.txt | 6fd5021a3d23f1d60e662e00b81584d5d01e2956794f40b3e12cad7cdeb7e721 |
| checksum-authentication.md | 4ba3d9714d22f3b9775a3d0ccf3a1cedc5e8ee14d3668950e790aa44d0db2834 |
| provider-tuple.txt | afdacbc116524595bd6496812db7ca70c131d08912ee4abde96072dbf091b146 |

`sealed-manifest.json.build_manifest_sha256` equals the digest of
`build-manifest.json`; `sealed.provider_import.oss.object_sha256` equals the
output SHA256 AND the GET-verified OSS digest (oss-digest.json).

## Sanitization

No credentials, tokens, private keys or signed URLs appear in any file.
Cloud resource ids, the validation client IPs and the throwaway public-key
PREFIXES are validation facts, not secrets. The throwaway private key never
left the build host root account and was retained only for the duration of
the validation.

## Retained for independent inspection

- Aliyun image `m-t4ng42o9z10bduq9pptx` (ap-southeast-1).
- OSS object `spotpick-ecf-img/ecf-i001/055689cd91a9c3fb8c8ace215e70583bf0d9ebab/ecf-alpine-local.qcow2`
  (its bytes hash to the output SHA256 above).
- CP sqlite primary store (sha256
  981a2f3f1d406223577e603a781bf6b0baf6925674948971335fe1dc32124f6c, on the
  authorized build host).

Evidence files are checked in with `-text` (`.gitattributes`) so the
committed bytes are byte-stable across checkouts and the digests above remain
recomputable.

## Scope note

This packet proves the I001 image provenance and its real Aliyun guest
validation at 055689cd. It does NOT qualify the final integrated v0.3 worker
runtime (E002/N002 integration) and is not a version Release PASS. Builder
does not merge; a fresh independent review (#74 R2) is required.
