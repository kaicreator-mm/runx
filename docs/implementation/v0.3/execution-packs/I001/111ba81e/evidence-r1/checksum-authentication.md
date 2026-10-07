# Trust-anchor independent authentication record (I001 R1, P1-2 / P1-3)

How each committed pinned constant was authenticated independently of the
transport actually used to fetch bytes. Recorded 2026-09-30.

## Alpine base SHA512 (BASE_TRUSTED_SHA512 in scripts/inject-alpine-local.sh)

```text
260cce52be3b9b190685f8445e390f1f30f45ed8ad5b6a49af07894807c2206947e0f8526c65f5d6abe3411adf5968b0b5bb1eef4fb52749f71b675bb5fd0c37
```

Artifact: `nocloud_alpine-3.21.0-x86_64-uefi-cloudinit-r0.qcow2`
(alpine/v3.21/releases/cloud, official CDN path).

dl-cdn.alpinelinux.org is unreachable from BOTH the build host and the
operator network (direct TCP blocked; the local proxy TLS-resets the SNI —
same condition #60 evaluated in R0). Authentication therefore used
multi-operator cross-confirmation of the official release checksum:

- the official sidecar for this exact artifact was fetched from SIX
  independent mirror operators and compared byte-for-byte; all six serve the
  identical checksum above:
  - mirrors.tuna.tsinghua.edu.cn (Tsinghua University)
  - mirrors.aliyun.com (Alibaba Cloud)
  - mirrors.ustc.edu.cn (USTC)
  - mirror.nju.edu.cn (Nanjing University)
  - mirrors.bfsu.edu.cn (Beijing Foreign Studies University)
  - mirrors.sjtug.sjtu.edu.cn (Shanghai Jiao Tong University)
- sidecar sha256 (both TUNA and Aliyun copies):
  f6607e2efa9855be343eacdb511fd0212a0e8e8e7c20c4901e2d3d5f0a723b16
- the published detached OpenPGP signature (.asc, signer key id
  9DA7EF23BFFCDF22) is also mirrored byte-identically; obtaining the official
  OpenPGP key itself was not possible from this network (dl-cdn, alpinelinux.org,
  gitlab.alpinelinux.org and public keyservers all unreachable/404), which is
  why the checksum cross-confirmation across six independent operators — not a
  single-mirror sidecar equality — is the recorded authentication basis.

Enforcement (committed code): the build verifies the downloaded/staged base
bytes against this pinned constant UNCONDITIONALLY before any mutation,
regardless of transport (official CDN default; TUNA mirror used this run and
recorded in `base_image.transport` of the manifest with
`sidecar_status=official_unreachable_pinned_root_enforced`). A mirror can
never redefine trust. The build also fails closed on a dirty git tree so no
uncommitted transport patch can masquerade as the exact HEAD build.

## pnpm 10.15.1 tarball SHA256 (PNPM_SHA256 in scripts/inject-alpine-local.sh)

```text
8c53af02ae3ec1fb0ae75377f8d4d6217c2d7cbe6f03c16350cabf7493de6eff
```

Artifact: `https://registry.npmjs.org/pnpm/-/pnpm-10.15.1.tgz`
(version matches the repo packageManager pin `pnpm@10.15.1`).

- downloaded from the official npm registry; its SHA-1 equals the registry's
  signed metadata `dist.shasum` for this version:
  `8e9a3dab77f9a4336289d2488d2d31f69e88ebea`
- registry.npmmirror.com (independent mirror) publishes the identical
  `dist.shasum`.
- at build time the tarball is verified against the pinned SHA256 before it
  may enter the guest chroot, and the in-guest `pnpm --version` must report
  10.15.1. The unverified `corepack`/`npm i -g pnpm` fallback is deleted.

## Other four tool inputs

Node 24.21.0 musl, Go 1.26.8, plugin-git 2.10.1, Woodpecker Agent v3.18.1
keep their R0 pinned SHA256 constants; official endpoints for all four are
reachable from the build host and were verified in-run this build
(see build-log.txt "I001: verified …" lines).
