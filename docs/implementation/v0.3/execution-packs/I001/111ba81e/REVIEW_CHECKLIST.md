# I001 Review Checklist

Bind review to exact PR HEAD and JIT base `111ba81e9a62cdf1347888fe8ce8ccab901350d7`.

- [ ] Official Alpine UEFI/no-Docker/private-worker architecture remains unchanged.
- [ ] Selected base bytes are verified against an official upstream checksum/signature before mutation.
- [ ] Canonical manifest records source SHA, script hash, exact base/tool inputs, build-host material versions, output identity and validation refs.
- [ ] Computed SHA256 belongs to bytes already verified against the official trust artifact.
- [ ] No mutable `latest` input was introduced.
- [ ] SSH authorized_keys rendering preserves complete valid lines; private key material is impossible and manifest records only digest/fingerprint.
- [ ] Root is unlocked only as required for pubkey auth and password login remains disabled.
- [ ] DHCP and required OpenRC services are asserted in built rootfs.
- [ ] Pinned binaries/toolchain versions are asserted.
- [ ] `qemu-img info` + output checksum are captured before manifest is accepted.
- [ ] No Docker/provider/D002/network/general image-architecture scope leaked into I001.
- [ ] If image bytes/boot/security behavior changed, review is REQUIRED and real Aliyun boot evidence is requested/bound.
- [ ] Provider `Running` alone is never presented as boot/bootstrap PASS.
- [ ] No byte-reproducibility claim is made unless actually proven.
