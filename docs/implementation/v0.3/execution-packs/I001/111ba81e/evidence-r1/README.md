# I001 R1 evidence packet — same-PR repair of #60 CHANGES_REQUESTED

> **SUPERSEDED by `../evidence-r2/`** (review #74 R1, 2026-09-30): this packet's
> formal cloud binding was internally inconsistent — sealed_at predates the CP
> revision created_at, the guest-validation date predates the recorded instance
> creation, the CP registry response contains a duplicate revision_id, and the
> OSS object digest was never GET-verified; the Alpine base checksum was
> authenticated only by cross-mirror agreement, not by the publisher. The files
> below are retained UNMODIFIED as the historical record of the R1 run; the
> authoritative packet for PR #49 is `evidence-r2`.

Sanitized, digest-bound evidence for the I001 R1 validation executed on
2026-09-30, repairing the four P1 and two P2 findings of review #60 on PR #49.

## Exact chain

```text
candidate image-code HEAD = 3419fce6e0b03d07c0f652107474c289a79b0b41
  (image build/provenance write set; commits da5a232 + 3419fce)
validation tooling commits after the build (de6c88e, 9879b89, 792b16d, a030c25,
  f1e3d0b) touch ONLY scripts/image/aliyun-nodeimage-smoke.mjs — the committed
  cloud driver — and add this evidence packet; they do not touch the build
  script or any image byte/input. R0 precedent: validation-driver-side changes
  are not candidate changes.

clean trusted build at 3419fce (build host: WSL2 Ubuntu, root, clean checkout)
  -> OUTPUT /build/ecf-alpine-local.qcow2
     SHA256  1c4dc32a50d9677d8eccc469c115863fff71eb8090499865ff5420a5f7708326
     qcow2, 488 MiB compressed, 3 GiB virtual
  -> build manifest (PENDING)      build-manifest.json  d6631af0008ae1e855d9a8d0f274ed27352591fe69c2ecdb9a23758a42203dcb
  -> OSS spotpick-ecf-img@ap-southeast-1
     ecf-i001/3419fce6e0b03d07c0f652107474c289a79b0b41/ecf-alpine-local.qcow2
     (512447488 bytes, uploaded in 687 s by the committed driver)
  -> Aliyun ImportImage (UEFI)  m-t4n1fbf8ukxfjsovcm6a  Available 100%
     (provider-side DiskDeviceMappings records the OSS bucket/object source)
  -> formal CP NodeImage revision ni-aliyun-i001r1-3419fce6 registered through
     the real Control Plane admin API (POST /v1/node-images/register, bearer
     auth, D002 SQLite-backed registry; activate=false: validation revision)
     with digest = 1c4dc32a… (the output SHA256) and
     build_source = i001:3419fce6e0b03d07c0f652107474c289a79b0b41
  -> real instance i-t4n8yfj888sbgkzwobqv (ecs.e-c1m2.large, ap-southeast-1c,
     PostPaid, RunInstances public IP 8.219.145.104, SG SSH ingress restricted
     to 45.192.138.169/32, Aliyun user-data marker delivered via metadata)
  -> guest validated over break-glass SSH (throwaway ed25519 key, baked for
     validation only): guest-validation.txt
  -> SEALED manifest    sealed-manifest.json  2737402e4eddae11bd37d3e6f592df030c24252c617570fcb1081a0fa024f332
     strict bound-mode validation PASS
```

## Files (sha256)

| file | digest |
|---|---|
| build-log.txt | 0f8bc2bc2e789a5369a973778acef4ed0862d4349d7489f245b548ac808472cd |
| build-manifest.json | d6631af0008ae1e855d9a8d0f274ed27352591fe69c2ecdb9a23758a42203dcb |
| build-tuple.txt | 86b4c8b60aa7d1e29fa5f5cfd75b108b33ae4912238df6dd51a0694a4c974ed6 |
| cloud-state.json | f261a369fd7fa903928eefe8e68638f4c11c74ae1da02e6f5faaef477a9a2983 |
| cp-nodeimage-registry.json | 05f0efdfa799f2c8f07673b4204fd3f0e817fd0c3eda49a5003b97dbf3856269 |
| guest-validation.txt | dfa7dfbe4a96ae92b7090d5965ed216015ef98ffb17f65363f09b51aa966907d |
| node-image-revision.json | 0fee27c644b3cd54929f412b790b45540265a8ecd3d6f1ddd53351aade7aac46 |
| retained-image.json | a74307b27dfa3fc36dbd78918ea93b015c894c804efba889e8f4545a0d08b3cf |
| sealed-manifest.json | 2737402e4eddae11bd37d3e6f592df030c24252c617570fcb1081a0fa024f332 |
| checksum-authentication.md | 1214b72ff66b0aac6f38b551eb3fd9fb8ee1e4cc16c27af993d675cc420f2048 |
| provider-tuple.txt | d4f7a4071d22fff0a276aef713865b2c4932acd2beedf24b4f31a49cc24d1b29 |

`sealed-manifest.json.build_manifest_sha256` equals the digest of
`build-manifest.json` above; the sealer (`scripts/image/seal-worker-manifest.mjs`)
enforced revision.digest == output SHA256, build_source ⊇ candidate SHA and
images[] ∋ {aliyun, ap-southeast-1, m-t4n1fbf8ukxfjsovcm6a} before writing.

## Sanitization

No credentials, tokens, private keys or signed URLs appear in any file.
The break-glass throwaway public key fingerprint material (prefixes only),
the validation client IP and cloud resource ids are validation facts, not
secrets. The throwaway private key never left the build host root account and
was deleted after evidence capture.

## Retained for independent inspection

- Aliyun image `m-t4n1fbf8ukxfjsovcm6a` (ap-southeast-1) — provider-side
  import source metadata included in retained-image.json.
- OSS object `spotpick-ecf-img/ecf-i001/3419fce6e0b03d07c0f652107474c289a79b0b41/ecf-alpine-local.qcow2`
  — its bytes hash to the OUTPUT SHA256 above (recomputable by any authorized
  reviewer with OSS read access to the bucket).
- The CP registration was executed against a real Control Plane instance
  (in-process dev composition of the production server/api code, SQLite db
  sha256 f5b6ac5167178a4e2c2d4dba6bad2618b96b3ebd552b84c5321ea839f31ca936 at
  seal time); the registry response is captured verbatim in
  cp-nodeimage-registry.json.

Evidence files are checked in with `** -text` (see `.gitattributes`) so the
committed bytes are byte-stable across checkouts and the digests above remain
recomputable.
