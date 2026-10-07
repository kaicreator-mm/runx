# I001 Local / Build Host Validation Handoff

Validate `kaicreator-mm/runx` I001 candidate on the exact current HEAD of `task/v0.3-I001-worker-image-provenance` and draft PR #49.

## Fixed authority

- Task: I001 / Issue #38 / PR #49
- execution base: `111ba81e9a62cdf1347888fe8ce8ccab901350d7`
- target: `version/v0.3.0`
- Task Pack: `docs/implementation/v0.3/task-packs/I001_worker-image.md`
- L3: `docs/implementation/v0.3/l3/I001_worker-image.md`
- Execution Pack: this directory
- frozen image direction: official Alpine cloud UEFI + host Woodpecker agent/local backend + no Docker

Before executing, fetch PR #49 / the task branch and bind every result to its **current exact HEAD**. If HEAD moves, re-run the affected gates and report the new SHA.

## Phase A — static/provenance gates

Run from a clean checkout:

```bash
bash -n scripts/inject-alpine-local.sh
sh -n scripts/image/verify-sha512-sidecar.sh
node --check scripts/image/validate-worker-manifest.mjs
sh scripts/image/test-i001-static.sh
```

Required outcomes:

- the original malformed multi-line `SSH_PUBKEY` default is gone;
- every authorized_keys line is structurally validated and private-key material is rejected;
- an Alpine base checksum mismatch fails before image mutation;
- the manifest validator rejects raw SSH key material/secret markers;
- a manifest artifact missing its verified SHA256/checksum source is rejected;
- no D002/provider/network authority is introduced.

## Phase B — real image build

Run the image build on the authorized Ubuntu Build Host with loop/mount/qemu privileges. Use a clean checkout at the exact candidate HEAD and an authorized public-key input.

```bash
sudo -E bash scripts/inject-alpine-local.sh
```

### Input-integrity oracle

Before any external tool archive/binary enters the guest, the build must verify these exact pinned inputs against their upstream-published checksum authority:

```text
Alpine 3.21.0 UEFI qcow2
  trust: official .sha512 sidecar

Node 24.21.0 linux-x64-musl.tar.xz
  SHA256: 34ab095af8efe9018f21489d3dc19871fb5edd4f130a71469b69c05fd4e32a5e
  authority: nodejs.org v24.21.0 SHASUMS256.txt

Go 1.26.8 linux-amd64.tar.gz
  SHA256: d0f743b33e8d8945e6b1f432edd15785c70507121d6e2a723b21285eddf8b57b
  authority: go.dev/dl go1.26.8 release checksum

plugin-git 2.10.1 linux-amd64_plugin-git
  SHA256: 3798b2eb5fb2d9aadf6ffb8ee4ad9ada25e7c91adbc7aa4c05781268210153e5
  authority: woodpecker-ci/plugin-git 2.10.1 checksums.txt

Woodpecker Agent v3.18.1 linux_amd64.tar.gz
  SHA256: c20c24fc52bee0082ae49e197ba5d9ee8f005c5eb0cffe46d7c8957cacaea191
  authority: woodpecker-ci/woodpecker v3.18.1 checksums.txt
```

A mismatch for **any** of the five inputs must stop before the untrusted bytes are installed/mutated into the guest. Do not bypass a checksum gate to continue the build.

The build must also fail rather than silently continue if package installation, rendered shell syntax, rootfs assertions, pinned runtime versions, qcow2 format/size, or manifest generation fails.

Record, sanitized:

```text
VALIDATED_HEAD=<40hex>
SOURCE_REPO_SHA=<40hex>
BUILD_SCRIPT_SHA256=<64hex>
BASE_URL=<official Alpine URL>
BASE_TRUSTED_SHA512=<128hex>
BASE_SHA256=<64hex>
NODE_SHA256=<64hex>
GO_SHA256=<64hex>
PLUGIN_GIT_SHA256=<64hex>
WOODPECKER_AGENT_SHA256=<64hex>
OUTPUT_SHA256=<64hex>
OUTPUT_FORMAT=qcow2
OUTPUT_VIRTUAL_SIZE=<bytes>
MANIFEST_PATH=<path>
MANIFEST_SHA256=<64hex>
```

Then validate the produced manifest:

```bash
node scripts/image/validate-worker-manifest.mjs /build/ecf-alpine-local.qcow2.manifest.json
```

The manifest must bind all four external tool artifacts as `verification=sha256` with exact digest and checksum source, plus the Alpine trusted SHA512. It may contain public-key **digest only**, never raw public/private keys, credentials, tokens, signed URLs, or private environment dumps.

## Phase C — real Aliyun boot/bootstrap smoke

I001 changes image build/provenance/bootstrap bytes, therefore release acceptance requires a real Aliyun smoke using the exact produced/imported image. Provider `Running` alone is not PASS.

Minimum observations:

- provider image/import id bound to manifest digest/output SHA256;
- exact NodeImage revision id used for the smoke;
- instance actually reaches guest OS boot;
- DHCP/network comes up;
- `ecf-userdata` runs and leaves bounded status/log evidence;
- `ecf-woodpecker-agent` starts as the expected OpenRC host service;
- Node/Go/Woodpecker agent/plugin-git identities match the pinned build inputs;
- Docker is not required/present for the selected worker path;
- private/no-public-IP posture matches v0.3 deployment intent;
- if break-glass SSH is authorized for this profile, public-key roundtrip succeeds while password authentication remains disabled.

Record only bounded identifiers/digests:

```text
PROVIDER=aliyun
REGION=<region>
PROVIDER_IMAGE_ID=<id>
NODE_IMAGE_REVISION_ID=<id>
INSTANCE_ID=<id>
LEASE_ID=<id-if-applicable>
BOOT_SMOKE=PASS|FAIL|BLOCKED
BOOT_SMOKE_REF=<sanitized evidence ref>
```

If the manifest was produced before provider import/boot evidence existed, enrich or companion-bind provider/NodeImage/boot references without rewriting historical input/output digests.

## Repository regression

After the script/helpers are final:

```bash
pnpm typecheck
pnpm test
```

Classify unrelated exact-base failures; do not weaken gates.

## Review and merge rule

Because this candidate changes image build/bootstrap/security bytes, I001 Review Policy is **REQUIRED** before merge. A Fresh Independent Reviewer must bind to the exact validated candidate HEAD plus real build/boot evidence and verify:

- official Alpine UEFI architecture preserved;
- checksum-before-mutation/install is real for all five external inputs;
- authorized_keys/root/password posture is fail-closed;
- provenance manifest has one traceable source/output chain and no secrets;
- real boot evidence proves guest/bootstrap, not merely provider state;
- no D002/provider/network redesign is hidden in I001.

Do not merge from the Builder/local validation session.

## Required closeout

Post to Issue #38 and PR #49:

```text
VALIDATED_HEAD=<sha>
STATIC_I001=PASS|FAIL
BASE_CHECKSUM_NEGATIVE=PASS|FAIL
ALL_TOOL_CHECKSUMS=PASS|FAIL
MANIFEST_VALIDATION=PASS|FAIL
REAL_IMAGE_BUILD=PASS|FAIL|BLOCKED
OUTPUT_SHA256=<sha256-or-none>
REAL_ALIYUN_BOOT=PASS|FAIL|BLOCKED
PNPM_TYPECHECK=PASS|FAIL|BLOCKED
PNPM_TEST=PASS|FAIL|BLOCKED
PRODUCTION_SCOPE_DRIFT=NO|YES
FINDINGS=P0:<n>,P1:<n>,P2:<n>,P3:<n>
FINAL=PASS|CHANGES_REQUIRED|BLOCKED
```

A local/static PASS is not a release-image PASS.