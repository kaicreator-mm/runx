# Publisher-authenticated trust-anchor record (I001 R2, repairs #74 P1-1)

How every committed pinned constant used by the R2 build was authenticated.
Recorded 2026-09-30. This file replaces the R1 cross-mirror-consensus basis,
which review #74 rejected as insufficient publisher authentication.

## Alpine base image — publisher OpenPGP signature chain (the fix)

Artifact: `nocloud_alpine-3.21.0-x86_64-uefi-cloudinit-r0.qcow2`
(alpine/v3.21/releases/cloud). Enforced pinned values in
`scripts/inject-alpine-local.sh`:

```text
BASE_TRUSTED_SHA512=260cce52be3b9b190685f8445e390f1f30f45ed8ad5b6a49af07894807c2206947e0f8526c65f5d6abe3411adf5968b0b5bb1eef4fb52749f71b675bb5fd0c37
BASE_RELEASE_KEY_FPR=F26ADFADBAE702EF7AF637459DA7EF23BFFCDF22
```

Authentication chain (each step verified on the authorized build host):

1. **Publisher key bytes** were fetched from the publisher's own website,
   `https://www.alpinelinux.org/keys/tomalok.asc` — a TLS/WebPKI-authenticated
   channel controlled by the Alpine project (dl-cdn itself is unreachable from
   this network; the website is reachable and is the publisher's authoritative
   key distribution page referenced from the official cloud-images page).
   Committed verbatim at `scripts/image/trust/alpine-cloud-release-key.asc`.
   ```text
   key file sha256 = 1c326476c40944a5e55e1bf824f6e7cf7b3dbcb83f6b147d5104e53523aa7947
   ```
2. **Fingerprint cross-confirmation** — the official cloud-images page
   `https://www.alpinelinux.org/cloud/` prints
   `F26A DFAD BAE7 02EF 7AF6 3745 9DA7 EF23 BFFC DF22` as the key that signs
   cloud images ("Images are signed with this GPG public key …"); the same
   page text was independently confirmed off-network (search-engine snapshot
   of the official page). The committed key's primary fingerprint equals this
   value (verified by `gpg --show-keys` during the static suite AND at build
   time by `scripts/image/verify-publisher-signature.sh`).
3. **Detached signature over the artifact bytes** — the release sidecar
   `…qcow2.asc` (mirror-transported; trust is not derived from the mirror) is
   an OpenPGP v4 RSA signature made 2024-12-08 by key id `9DA7EF23BFFCDF22`
   (the pinned key's long id). At build time, BEFORE any mutation of the
   base bytes, `verify-publisher-signature.sh` builds an isolated keyring
   from the committed key, refuses any fingerprint mismatch, and runs:
   ```text
   gpgv: Signature made Sun Dec  8 12:14:06 2024 CST
   gpgv:                using RSA key 9DA7EF23BFFCDF22
   gpgv: Good signature from "Jake Buchholz <jake@jakesys.net>"
   ```
   (build-log.txt, R2 run at 055689cd). A tampered-bytes control run returns
   `BAD signature` and fails the build (negative path also covered hermetically
   in `scripts/image/test-i001-static.sh` with a throwaway key).
4. **Digest binding** — the publisher-signed base bytes hash to the pinned
   SHA512 above (verified pre-mutation, unconditionally, regardless of
   transport/staging). The release `.sha512` sidecar fetched this run contains
   the identical value (`sidecar_status=publisher_signature_verified_sidecar_agrees`).

The publisher key is an RSA-4096 key owned by Jake Buchholz (tomalok), the
Alpine cloud-images maintainer; UIDs: `jake@jakesys.net`,
`jake@buchholz-cellars.org`, `tomalok@gmail.com`, `jake@vib.org`,
`jake@buchholz-cellars.com`. Public keyservers (keys.openpgp.org,
keyserver.ubuntu.com) do not carry this key — the publisher's website is its
distribution channel.

**Trust conclusion:** mirrors are transport only. The build accepts the base
bytes only if the publisher's own key (pinned by fingerprint in committed
code, bytes committed in-repo) verifies a signature over those exact bytes,
and the bytes hash to the pinned SHA512. This satisfies the "trusted
authoritative publisher/public-key/signature chain" requirement and removes
the cross-mirror-consensus basis.

## Tool inputs (unchanged from R1, re-verified in-run this build)

Node 24.21.0 musl, Go 1.26.8, plugin-git 2.10.1, Woodpecker Agent v3.18.1
keep their pinned SHA256 constants; official endpoints (nodejs.org, go.dev,
github.com releases) are reachable from the build host and were verified
in-run (build-log.txt "I001: verified …" lines).

## pnpm 10.15.1 (unchanged from R1)

SHA-1 of the downloaded tarball equals the official registry metadata
`dist.shasum` `8e9a3dab77f9a4336289d2488d2d31f69e88ebea` (cross-confirmed by
registry.npmmirror.com); the pinned SHA256 is enforced before the tarball
enters the chroot and the in-guest `pnpm --version` must report 10.15.1.
No unverified network fallback exists.
