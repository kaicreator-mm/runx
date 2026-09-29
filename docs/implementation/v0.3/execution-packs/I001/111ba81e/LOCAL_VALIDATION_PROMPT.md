# I001 Local / Build Host Validation Handoff

Validate `kaicreator-mm/runx` I001 candidate on the exact current HEAD of `task/v0.3-I001-worker-image-provenance` and the draft PR created for Issue #38.

## Fixed authority

- Task: I001 / Issue #38
- execution base: `111ba81e9a62cdf1347888fe8ce8ccab901350d7`
- target: `version/v0.3.0`
- Task Pack: `docs/implementation/v0.3/task-packs/I001_worker-image.md`
- L3: `docs/implementation/v0.3/l3/I001_worker-image.md`
- Execution Pack: this directory
- frozen image direction: official Alpine cloud UEFI + host Woodpecker agent/local backend + no Docker

Before executing, fetch the task branch and bind every result to its **current exact HEAD**. If HEAD moves, re-run the affected gates and report the new SHA.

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
- no D002/provider/network authority is introduced.

## Phase B — real image build

Run the image build on the authorized Ubuntu Build Host with loop/mount/qemu privileges. Use a clean checkout at the exact candidate HEAD and an authorized public-key input.

```bash
sudo -E bash scripts/inject-alpine-local.sh
```

The build must fail rather than silently continue if checksum, rendered shell, rootfs assertions, pinned runtime versions, qcow2 format/size, or manifest generation fails.

Record, sanitized:

```text
VALIDATED_HEAD=<40hex>
SOURCE_REPO_SHA=<40hex>
BUILD_SCRIPT_SHA256=<64hex>
BASE_URL=<official Alpine URL>
BASE_TRUSTED_SHA512=<128hex>
BASE_SHA256=<64hex>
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

The manifest may contain public-key **digest only**, never raw public/private keys, credentials, tokens, signed URLs, or private environment dumps.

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
- checksum-before-mutation is real;
- authorized_keys/root/password posture is fail-closed;
- provenance manifest has one traceable source/output chain and no secrets;
- real boot evidence proves guest/bootstrap, not merely provider state;
- no D002/provider/network redesign is hidden in I001.

Do not merge from the Builder/local validation session.

## Required closeout

Post to Issue #38 and the draft PR:

```text
VALIDATED_HEAD=<sha>
STATIC_I001=PASS|FAIL
BASE_CHECKSUM_NEGATIVE=PASS|FAIL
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