# L3 Implementation Evidence — I001 Reproducible Alpine worker image

Status: **PRE-FREEZE / COMPACT REFERENCE PACK READY**  
Task Pack: `docs/implementation/v0.3/task-packs/I001_worker-image.md`  
Product authority: `docs/PRD-v0.3-SCOPE-AUTHORITY.md`  
Architecture: ADR-008  
Prepared: 2026-09-29

## 1. Task intent

Make the already-selected Alpine UEFI worker image build reproducible and traceable without changing the v0.3 worker architecture.

Selected architecture remains:

```text
official Alpine cloud UEFI base
-> deterministic local injection/build
-> immutable cloud NodeImage revision
-> private ephemeral VM
-> existing TypeScript/host Woodpecker agent direction
```

I001 is provenance/bootstrap hardening. It is not a new image architecture or NodeImage registry task.

## 2. Strongest project-local evidence

### Issue #5 — boot architecture

Real Aliyun console evidence rejected three alternative boot paths (self-built extlinux, BIOS GRUB, official BIOS/syslinux variant). The official Alpine cloud **UEFI** variant booted successfully and is the frozen v0.3 base direction.

Do not reopen BIOS/extlinux/syslinux image design under this Task.

### Issue #1 — Alpine root SSH behavior

Official Alpine cloud image ships root locked (`root:!`). OpenSSH then rejects public-key authentication as an "invalid user" despite otherwise correct sshd/key configuration.

Proven project-local fix:

```text
root:! -> root:*
```

This enables public-key auth while not enabling password login. Preserve the behavior and add an image-level assertion rather than rediscovering it from SSH failures.

### Issue #8 — silent bootstrap failures

Production learning established several required negative checks:

- rendered shell/user-data syntax must be checked before deployment (`bash -n` or shell-appropriate equivalent);
- nested/heredoc variables and SSH public keys must survive quoting/word-splitting exactly;
- bootstrap must select the preinstalled-agent path before attempting distro-specific Docker installation;
- service-manager differences must be explicit rather than guessed;
- a VM in `Running` state is not proof that user-data/bootstrap succeeded.

### Issue #4 — Docker snapshot/build-store hazards

Where Docker-based image baking is used, current project evidence shows:

- Docker 29 containerd-snapshotter can make `--data-root` assumptions false;
- snapshotting while daemon state is live can produce an image whose expected layers disappear on reboot;
- Docker must be stopped/synced before snapshot where that build path remains applicable.

The current Alpine local-worker image is intentionally no-Docker, so these are **negative regression references**, not a requirement to add Docker back to the image.

## 3. Current implementation reference

Primary script:

`./scripts/inject-alpine-local.sh`

Current useful fixed inputs include:

- official Alpine 3.21 cloud UEFI qcow2 URL;
- 3 GiB virtual system disk;
- Woodpecker Agent `v3.18.1`;
- Node `24.21.0` official musl build;
- Go `1.26.8`;
- plugin-git `2.10.1`;
- OpenRC services for sshd, ECF user-data and Woodpecker agent;
- explicit root unlock for public-key authentication;
- Aliyun metadata user-data runner;
- private-worker/no-Docker local-agent posture.

Current reproducibility gap: the script downloads the base qcow2 and toolchain artifacts by versioned URL but does not produce one canonical build manifest binding all source URLs/checksums/tool versions/script revision/build-host facts to the resulting qcow2/cloud-image identity.

## 4. Selected provenance contract

Every release-affecting worker image build must produce a durable manifest containing at least:

```text
manifest_version
built_at
source_repo_sha
build_script_path
build_script_sha256
base_image {
  url
  declared_version
  sha256
}
inputs {
  disk_gib
  agent_version
  node_version
  go_version
  plugin_git_version
  public_key_input_digest   # never private key material
}
build_host {
  os
  arch
  qemu_img_version
  required tool versions where material
}
output {
  local_file
  sha256
  virtual_size
  format
}
provider_import {
  provider
  region
  provider_image_id
  node_image_revision_id
}
validation {
  static_checks
  boot_smoke_ref
}
```

The exact file format may be JSON/YAML, but it must be deterministic enough to answer:

> Which exact upstream bytes, script revision and toolchain produced the provider image used by this worker?

## 5. Input integrity rules

### Base image

- use the frozen official Alpine cloud UEFI variant family;
- pin the exact source URL/version;
- verify a trusted SHA256 before mutating the image;
- checksum mismatch fails before mount/injection.

### Downloaded toolchains/binaries

At minimum, provenance must record exact artifact URLs/versions. Where upstream publishes stable checksums/signatures suitable for automation, verify them rather than trusting HTTP success alone.

Do not silently substitute `latest`.

### SSH public keys

Public keys may be explicit build inputs under the current product design, but:

- never include private-key material;
- record only a digest/fingerprint in the manifest;
- validate each rendered authorized_keys line structurally;
- preserve line boundaries/quoting exactly.

Changing the product's break-glass key authority model is outside I001.

## 6. Required static/build tests

1. `bash -n scripts/inject-alpine-local.sh` (and any rendered bash fragment).
2. Base-image SHA256 verification failure is fatal.
3. Script fails fast when required build tools are missing and cannot be installed.
4. Resulting rootfs assertions before qcow2 finalization:
   - root account is not locked for public-key authentication;
   - password login is still disabled by sshd policy/credential state;
   - authorized_keys contains complete valid public-key lines;
   - network interface DHCP configuration exists;
   - `ecf-userdata` and Woodpecker Agent OpenRC services are installed/enabled;
   - expected binaries report the pinned versions;
   - no Docker dependency is required for the selected local-worker image path.
5. `qemu-img info` confirms expected format and virtual size.
6. Output SHA256 and build manifest are emitted after final conversion.
7. Re-running with identical pinned inputs on the supported build environment should preserve semantic contents/provenance; byte-for-byte qcow2 identity is desirable only if the toolchain makes it realistic and must not be falsely claimed without evidence.

## 7. Real Aliyun boot smoke

When I001 changes image bytes/boot/bootstrap behavior for a release candidate, version validation must run one real Aliyun boot tuple using the exact imported image revision.

Minimum observations:

```text
instance reaches Running
OS actually boots (not just provider state)
network/DHCP comes up
metadata user-data service executes and leaves explicit status/log evidence
Woodpecker/ECF agent service process starts as expected
required pinned binaries report expected versions
private/no-public-IP posture matches deployment intent
bounded break-glass SSH public-key roundtrip succeeds when the validation profile authorizes it
```

A cloud VM `Running` state alone is not boot/bootstrap PASS.

The smoke evidence must bind:

```text
source manifest digest
provider image id
NodeImage revision id
instance id / lease id
region
candidate SHA
```

## 8. Failure matrix

| Failure | Required behavior |
|---|---|
| base checksum mismatch | stop before modifying/importing image |
| source download incomplete | fail build; no manifest claiming usable output |
| invalid rendered shell/heredoc | fail static check before cloud import |
| root remains locked | image validation FAIL |
| malformed authorized_keys | image validation FAIL |
| OpenRC service missing/not enabled | image validation FAIL |
| user-data fails silently | smoke FAIL with bounded log evidence |
| provider says Running but guest never boots | smoke FAIL, not PASS |
| output imported but manifest/provider image binding missing | provenance gate FAIL |
| image revision points to different provider image than manifest | fail closed / evidence contradiction |

## 9. Do / Don't

### Do

- preserve official Alpine UEFI direction;
- make every downloaded artifact/version explicit;
- verify base bytes before mutation;
- emit one durable manifest per image build;
- test generated shell syntax before deploy;
- validate guest boot, not only cloud control-plane state;
- keep D002 registry durability separate.

### Don't

- do not reopen BIOS/extlinux/syslinux experiments;
- do not rewrite Node Agent in Go/Rust;
- do not add Docker back merely because an older baking path used it;
- do not use mutable `latest` image/tool references;
- do not treat provider `Running` as proof of bootstrap success;
- do not claim byte-reproducible qcow2 output unless actually demonstrated;
- do not put credentials/private keys in the provenance manifest.

## 10. Acceptance mapping

| I001 acceptance | Evidence |
|---|---|
| exact base/build inputs recorded | manifest + checksums |
| scripts fail fast | shell/checksum/prerequisite negative tests |
| root/SSH/agent assumptions tested | rootfs assertions + real boot smoke |
| no-public-IP/private-worker posture valid | real deployment tuple |
| revision traceable | manifest digest -> provider image -> NodeImage revision -> lease/instance evidence |

## 11. Model / execution routing

- This compact L3 is sufficient for provenance/mechanical hardening under the existing architecture.
- Preferred Builder: Local/lower-cost model, `F1_BOUNDED_IMPLEMENTATION`, after JIT Execution Pack binds exact script paths, checksum source and smoke commands.
- Review remains `recommended` for pure provenance/test improvements, but becomes `required` if implementation changes release image boot/runtime/security behavior.
- Any proposal to change base OS/boot architecture, worker isolation model, agent language/runtime authority, or break-glass security semantics routes upward as `F3_ARCHITECTURE_REQUIRED`.