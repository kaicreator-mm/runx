# I001 Implementation Map

Exact base: `111ba81e9a62cdf1347888fe8ce8ccab901350d7`  
Issue: #38

## Primary implementation path

`/scripts/inject-alpine-local.sh`

Current exact-base facts to preserve/repair:

- official Alpine 3.21.0 x86_64 UEFI no-cloud cloud-init qcow2 URL is hardcoded;
- base download currently has no checksum verification;
- tool versions are explicit but downloaded artifacts are not bound to one canonical manifest;
- default `SSH_PUBKEY` expression contains multiple key lines and must be validated/factored so each authorized key remains a complete line;
- root unlock `root:! -> root:*` is required for Alpine public-key SSH while password auth must remain disabled;
- `ecf-userdata` fetches Aliyun metadata user-data and Woodpecker Agent runs as OpenRC host service;
- final step emits qcow2 but no canonical manifest.

## Preferred bounded factoring

Builder may introduce image-owned helpers such as:

```text
scripts/image/
  verify-inputs.sh
  validate-rootfs.sh
  build-manifest.mjs|py|sh
  manifest.schema.json
```

Names are flexible; do not create a new platform subsystem.

## Trusted base verification

Selected upstream path:

`https://dl-cdn.alpinelinux.org/alpine/v3.21/releases/cloud/nocloud_alpine-3.21.0-x86_64-uefi-cloudinit-r0.qcow2`

The same official directory publishes signature/checksum artifacts, including `.sha512`. Builder should verify the downloaded bytes against the official checksum before mutation, then compute SHA256 of the verified bytes for the manifest.

## Manifest write point

Recommended sequence:

```text
verify source + checksums
-> hash script and explicit inputs
-> build/inject
-> rootfs assertions
-> finalize qcow2
-> qemu-img info
-> output sha256
-> emit manifest
-> optional provider import identity enrichment as a separate explicit step
```

Do not write a successful final manifest before required static/rootfs/output checks complete.

## Test / validation artifacts

Prefer static/build validation scripts owned by I001. If image bytes change, preserve a machine-readable reference from manifest digest -> imported provider image -> NodeImage revision -> real boot-smoke evidence.

## Minimal implementation sequence

1. `bash -n` current script; classify any exact-base syntax defect before edits.
2. Factor/validate SSH public-key input so complete line boundaries are deterministic and only fingerprints enter provenance.
3. Add official checksum verification for base bytes before mutation.
4. Add manifest schema/emitter and output checksum/tool-version capture.
5. Add pre-finalization rootfs assertions and qemu-img output checks.
6. Run negative checksum/syntax/key tests.
7. If produced bytes/boot behavior changed, build/import one candidate and execute real Aliyun smoke; otherwise do not claim provider validation from static tests.
8. Open one focused PR; D002/provider/network changes remain separate.
