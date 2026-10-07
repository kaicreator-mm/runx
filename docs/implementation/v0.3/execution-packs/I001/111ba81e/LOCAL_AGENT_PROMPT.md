# I001 Builder Handoff

Execute `kaicreator-mm/runx` Issue #38 on branch `task/v0.3-I001-worker-image-provenance`.

You are the bounded Local/lower-cost Builder. Read, in order:

1. `docs/implementation/v0.3/task-packs/I001_worker-image.md`
2. `docs/implementation/v0.3/l3/I001_worker-image.md`
3. every file in `docs/implementation/v0.3/execution-packs/I001/111ba81e/`

Exact execution base is `111ba81e9a62cdf1347888fe8ce8ccab901350d7`. Keep the frozen Alpine UEFI/no-Docker/private-worker architecture.

Implement provenance/checksum/manifest/rootfs validation only. Verify official Alpine base checksum/signature before mutation, then record computed SHA256 and exact tool/source identities. Make SSH public-key rendering structurally valid and secret-safe. Do not claim byte-for-byte reproducibility unless demonstrated.

Forbidden: D002 registry work, provider lifecycle redesign, Docker reintroduction, BIOS/extlinux experiments, agent language rewrite, key-authority redesign, microVM/snapshot/workspace work.

If output image bytes, boot semantics or SSH/security posture changes, execute and bind a real Aliyun boot/bootstrap smoke before release acceptance and treat review as REQUIRED.

On completion commit only I001-owned changes, report exact HEAD/static/build/provider evidence classification to #38, open one focused PR to `version/v0.3.0`, and do not self-merge.