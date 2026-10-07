# I001 JIT Execution Contract

Issue: #38  
Task: `I001`  
Base: `version/v0.3.0@111ba81e9a62cdf1347888fe8ce8ccab901350d7`  
Branch: `task/v0.3-I001-worker-image-provenance`  
Merge target: `version/v0.3.0`  
Agent freedom: `F1_BOUNDED_IMPLEMENTATION`  
Preferred executor: Local/lower-cost Builder

## Authorities

- Frozen DAG: `docs/TASK-DAG-v0.3.md`
- Task Pack: `docs/implementation/v0.3/task-packs/I001_worker-image.md`
- L3: `docs/implementation/v0.3/l3/I001_worker-image.md`
- Primary script: `scripts/inject-alpine-local.sh`

## Exact-base inputs

Current script selects:

- Alpine `3.21.0` nocloud x86_64 UEFI cloud-init qcow2;
- Woodpecker Agent `v3.18.1`;
- Node `24.21.0` musl x64;
- Go `1.26.8`;
- plugin-git `2.10.1`;
- 3 GiB qcow2 output;
- OpenRC sshd / `ecf-userdata` / Woodpecker agent services.

Official Alpine release directory provides the selected qcow2 plus upstream signature/checksum artifacts. Use the official `.sha512` (or stronger official verification artifact) as the trust check before mutation; after successful upstream verification, record both the verified upstream checksum and a computed SHA256 for the canonical build manifest.

## Exact-base defects/gaps to address

1. The base qcow2 is downloaded without checksum verification.
2. Downloaded Node/Go/plugin-git/Woodpecker agent artifacts are version-pinned but not bound into one canonical provenance manifest and may lack automated checksum verification.
3. No canonical manifest binds source SHA/script digest/build host/output digest/provider image/NodeImage revision.
4. The current default `SSH_PUBKEY` assignment contains multiple lines/keys in one shell variable expression and must be proven syntactically/structurally safe before use; do not assume current rendering is valid.
5. Build completion prints a path/size only; it does not establish boot/bootstrap PASS.

## Goal

Harden provenance, input integrity, generated-script checks and image evidence while retaining the already-frozen official Alpine UEFI/no-Docker/private-worker architecture.

## Allowed write set

- `scripts/inject-alpine-local.sh` and image-specific helper scripts;
- image provenance/checksum/manifest utilities;
- image-specific static tests/docs;
- validation helpers directly needed to inspect the built rootfs/qcow2;
- provider import manifest fields only where required to bind produced image identity.

## Forbidden

- NodeImage registry durability (D002);
- provider lifecycle redesign;
- BIOS/extlinux/syslinux experiments;
- Docker reintroduction to the selected local-worker image;
- Node Agent language/runtime rewrite;
- break-glass key authority redesign;
- microVM/snapshot/workspace work;
- mutable `latest` inputs;
- private keys/secrets in manifests.

## Provenance contract

Emit a durable build manifest containing at least the L3 fields: source repo SHA, script path+SHA256, exact base URL/version/trusted checksum + computed SHA256, exact tool versions/URLs, public-key input digest only, relevant build-host tool versions, output qcow2 SHA256/format/virtual size, provider import id, NodeImage revision id, and validation references.

Do not claim byte-for-byte reproducible qcow2 unless demonstrated. Semantic/provenance reproducibility is sufficient for v0.3.

## Required commands / checks

At minimum:

```bash
bash -n scripts/inject-alpine-local.sh
```

Builder must add/document executable validation for:

- official base checksum mismatch -> fail before mutation;
- rendered injected shell syntax;
- authorized_keys structural line validity and public-key digest only in manifest;
- root unlock-for-pubkey + password-login-disabled posture;
- DHCP/OpenRC service presence;
- pinned binaries report expected versions;
- `qemu-img info` expected format/virtual size;
- final output SHA256 + manifest validation.

If image bytes/boot/bootstrap semantics change, real Aliyun boot smoke is REQUIRED before release acceptance; provider `Running` alone is insufficient.

## Completion

One focused PR. Record exact HEAD, script/test changes, checksum authority, manifest example/schema, build/static results and whether real-image bytes changed. If image bytes changed, route review to REQUIRED and attach the exact real-provider boot tuple when executed.