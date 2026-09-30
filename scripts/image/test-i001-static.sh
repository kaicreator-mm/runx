#!/bin/sh
# I001 static provenance suite: syntax, trust gates, structural SSH-key
# validation, fail-closed user-data semantics and the sealed manifest chain.
set -eu

ROOT=$(CDPATH= cd -- "$(dirname "$0")/../.." && pwd)
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT

fail() { echo "I001 static test: $1" >&2; exit 1; }

bash -n "$ROOT/scripts/inject-alpine-local.sh"
sh -n "$ROOT/scripts/image/verify-sha512-sidecar.sh"
sh -n "$ROOT/scripts/image/verify-publisher-signature.sh"
sh -n "$ROOT/scripts/image/validate-ssh-pubkeys.sh"
node --check "$ROOT/scripts/image/validate-worker-manifest.mjs"
node --check "$ROOT/scripts/image/seal-worker-manifest.mjs"
node --check "$ROOT/scripts/image/aliyun-nodeimage-smoke.mjs"
node --check "$ROOT/scripts/image/cp-dev-server.mjs"

# --- checksum sidecar helper ---------------------------------------------------
printf 'trusted bytes\n' > "$TMP/artifact"
sha512sum "$TMP/artifact" > "$TMP/artifact.sha512"
"$ROOT/scripts/image/verify-sha512-sidecar.sh" "$TMP/artifact" "$TMP/artifact.sha512" >/dev/null

printf 'corrupted bytes\n' > "$TMP/artifact"
if "$ROOT/scripts/image/verify-sha512-sidecar.sh" "$TMP/artifact" "$TMP/artifact.sha512" >/dev/null 2>&1; then
  fail "checksum mismatch was accepted"
fi

# --- P1-1 (R2): publisher-authenticated base trust root -------------------------
grep -q '^BASE_TRUSTED_SHA512="[0-9a-f]\{128\}"$' "$ROOT/scripts/inject-alpine-local.sh" \
  || fail "pinned official Alpine SHA512 constant missing"
grep -q '^BASE_RELEASE_KEY_FPR="[0-9A-F]\{40\}"$' "$ROOT/scripts/inject-alpine-local.sh" \
  || fail "pinned publisher key fingerprint constant missing"
grep -q 'BASE_RELEASE_KEY_FILE="scripts/image/trust/alpine-cloud-release-key.asc"' "$ROOT/scripts/inject-alpine-local.sh" \
  || fail "publisher key file pin missing"
[ -f "$ROOT/scripts/image/trust/alpine-cloud-release-key.asc" ] \
  || fail "committed publisher key file missing"
grep -q 'verify-publisher-signature.sh' "$ROOT/scripts/inject-alpine-local.sh" \
  || fail "build script does not invoke the publisher-signature gate"
grep -q 'ACTUAL_BASE_SHA512=\$(sha512sum "\$BASE"' "$ROOT/scripts/inject-alpine-local.sh" \
  || fail "unconditional base SHA512 verification missing"
grep -q '\[ "\$ACTUAL_BASE_SHA512" = "\$BASE_TRUSTED_SHA512" \] ||' "$ROOT/scripts/inject-alpine-local.sh" \
  || fail "pre-mutation trust-root mismatch gate missing"
grep -q 'git -C "\$REPO_ROOT" status --porcelain' "$ROOT/scripts/inject-alpine-local.sh" \
  || fail "clean-checkout assertion missing (uncommitted patches must not masquerade as exact HEAD)"

# the committed publisher key must carry exactly the pinned fingerprint
if command -v gpg >/dev/null 2>&1; then
  PINNED_FPR=$(grep '^BASE_RELEASE_KEY_FPR="' "$ROOT/scripts/inject-alpine-local.sh" | cut -d'"' -f2)
  KEY_FPR=$(gpg --batch --show-keys --with-colons "$ROOT/scripts/image/trust/alpine-cloud-release-key.asc" 2>/dev/null \
    | awk -F: '/^fpr/ { print $10; exit }')
  [ "$KEY_FPR" = "$PINNED_FPR" ] || fail "committed publisher key fingerprint ($KEY_FPR) != pinned ($PINNED_FPR)"
else
  fail "gpg is required to verify the committed publisher key fingerprint"
fi

# hermetic positive/negative test of the signature gate with a throwaway key
if command -v gpg >/dev/null 2>&1; then
  GPGHOME_T="$TMP/gnupg-test"
  mkdir -p "$GPGHOME_T" && chmod 700 "$GPGHOME_T"
  GNUPGHOME="$GPGHOME_T" gpg --batch --passphrase '' --quick-gen-key "I001 Static Test Signer <static@test.local>" rsa2048 sign never >/dev/null 2>&1 \
    || fail "cannot generate throwaway test key"
  TEST_FPR=$(GNUPGHOME="$GPGHOME_T" gpg --batch --list-keys --with-colons 2>/dev/null | awk -F: '/^fpr/ { print $10; exit }')
  GNUPGHOME="$GPGHOME_T" gpg --batch --yes --output "$TMP/test-key.asc" --armor --export "$TEST_FPR" >/dev/null 2>&1
  printf 'hermetic artifact bytes\n' > "$TMP/test-artifact"
  GNUPGHOME="$GPGHOME_T" gpg --batch --passphrase '' --yes --detach-sign --armor --output "$TMP/test-artifact.asc" "$TMP/test-artifact" >/dev/null 2>&1
  # good signature + correct pinned fingerprint → accept
  "$ROOT/scripts/image/verify-publisher-signature.sh" "$TMP/test-artifact" "$TMP/test-artifact.asc" "$TMP/test-key.asc" "$TEST_FPR" >/dev/null 2>&1 \
    || fail "publisher-signature gate rejected a good signature"
  # tampered artifact → reject
  printf 'tampered bytes\n' > "$TMP/test-artifact-bad"
  "$ROOT/scripts/image/verify-publisher-signature.sh" "$TMP/test-artifact-bad" "$TMP/test-artifact.asc" "$TMP/test-key.asc" "$TEST_FPR" >/dev/null 2>&1 \
    && fail "publisher-signature gate accepted tampered artifact bytes"
  # wrong pinned fingerprint → reject
  WRONG_FPR="0000000000000000000000000000000000000000"
  "$ROOT/scripts/image/verify-publisher-signature.sh" "$TMP/test-artifact" "$TMP/test-artifact.asc" "$TMP/test-key.asc" "$WRONG_FPR" >/dev/null 2>&1 \
    && fail "publisher-signature gate accepted a key whose fingerprint is not pinned"
else
  fail "gpg is required for the hermetic publisher-signature tests"
fi

# --- P1-3: pnpm enters the image only via the verified pinned tarball ----------
grep -q '^PNPM_SHA256="[0-9a-f]\{64\}"$' "$ROOT/scripts/inject-alpine-local.sh" \
  || fail "pinned pnpm SHA256 constant missing"
grep -q 'download_verified_sha256 pnpm ' "$ROOT/scripts/inject-alpine-local.sh" \
  || fail "pnpm is not downloaded through the SHA256-verified gate"
if grep -q 'corepack enable pnpm' "$ROOT/scripts/inject-alpine-local.sh"; then
  fail "unverified corepack pnpm path still present"
fi
if grep -q 'npm i -g pnpm' "$ROOT/scripts/inject-alpine-local.sh"; then
  fail "unverified unpinned pnpm network fallback still present"
fi
grep -q 'npm i -g "/tmp/i001-inputs/\$PNPM_NAME"' "$ROOT/scripts/inject-alpine-local.sh" \
  || fail "pnpm is not installed from the verified staged tarball"
grep -q 'chroot "\$MNT" pnpm --version | grep -qx "\$PNPM_VERSION"' "$ROOT/scripts/inject-alpine-local.sh" \
  || fail "in-guest pnpm version assertion missing"

# --- P2-1: structural SSH public-key validation --------------------------------
SSHVAL="$ROOT/scripts/image/validate-ssh-pubkeys.sh"

cat > "$TMP/keys-ok" <<'KEYS'
ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIKG9L5/74PI82uk5GOXxwU+zkW1ZIY2cbUFTefuWtpf8 kaicreator-mm
ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIO84jbiTfa6FNyYZoJVmYrhYpDcr79WqgWfxHx/54bfC ecf-web-ssh
KEYS
"$SSHVAL" < "$TMP/keys-ok" >/dev/null || fail "valid public keys were rejected"

# base64-looking but structurally unusable blob must be rejected
printf 'ssh-ed25519 QUFBQQ== comment\n' | "$SSHVAL" >/dev/null 2>&1 \
  && fail "structurally invalid key blob (QUFBQQ==) was accepted"

printf -- '-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n' | "$SSHVAL" >/dev/null 2>&1 \
  && fail "private-key material was accepted"

printf 'weird-type AAAAC3NzaC1lZDI1NTE5AAAAIKG9L5/74PI82uk5GOXxwU+zkW1ZIY2cbUFTefuWtpf8 c\n' | "$SSHVAL" >/dev/null 2>&1 \
  && fail "unknown key type with valid blob was accepted"

printf 'ssh-ed25519\n' | "$SSHVAL" >/dev/null 2>&1 \
  && fail "type-only line was accepted"

printf '\n\n' | "$SSHVAL" >/dev/null 2>&1 \
  && fail "empty key input was accepted"

# the build script must actually invoke the structural validator
grep -q 'scripts/image/validate-ssh-pubkeys.sh' "$ROOT/scripts/inject-alpine-local.sh" \
  || fail "build script does not invoke structural SSH-key validation"

# --- P1-4: ecf-userdata is fail-closed (behavioral test of the exact bytes) -----
# Extract the exact service definition committed in the build script, relocate
# its runtime paths into the sandbox and drive the real start() control flow
# with a stubbed metadata curl.
awk '/^cat > \/etc\/init\.d\/ecf-userdata <<.RC.$/{flag=1;next} flag&&/^RC$/{flag=0} flag' \
  "$ROOT/scripts/inject-alpine-local.sh" > "$TMP/ecf-userdata.raw"
[ -s "$TMP/ecf-userdata.raw" ] || fail "could not extract ecf-userdata service definition"
sed -e 's#/var/run/ecf-userdata#'"$TMP"'/ecf-userdata#g' \
    -e 's#/var/log/ecf-userdata.log#'"$TMP"'/ecf-userdata.log#g' \
    "$TMP/ecf-userdata.raw" > "$TMP/ecf-userdata.svc"
sh -n "$TMP/ecf-userdata.svc" || fail "ecf-userdata service has invalid shell syntax"

mkdir -p "$TMP/bin"
cat > "$TMP/bin/curl" <<'STUB'
#!/bin/sh
echo "called" >> "$UD_SCENARIO_DIR/curl-called"
case "$UD_SCENARIO" in
  fetch-fail) exit 22 ;;
  script-fail) printf 'exit 3\n' ;;
  script-ok) printf 'echo userdata-ok\n' ;;
esac
STUB
chmod +x "$TMP/bin/curl"

run_userdata_start() { # $1 = scenario: fetch-fail | script-fail | script-ok
  : > "$TMP/curl-called"
  rm -f "$TMP/ecf-userdata.done" "$TMP/ecf-userdata.sh" "$TMP/ecf-userdata.log"
  (
    PATH="$TMP/bin:$PATH"
    UD_SCENARIO="$1" UD_SCENARIO_DIR="$TMP"
    export UD_SCENARIO UD_SCENARIO_DIR
    ebegin() { echo "ebegin: $*" ; }
    eend() { echo "eend: $*" ; }
    . "$TMP/ecf-userdata.svc"
    start
  )
}

# metadata fetch failure must fail the service and leave no done marker
rc=0; run_userdata_start fetch-fail || rc=$?
[ "$rc" -eq 1 ] || fail "metadata fetch failure did not return 1 (got $rc)"
[ ! -e "$TMP/ecf-userdata.done" ] || fail "done marker created despite metadata fetch failure"

# user-data script failure must fail the service and leave no done marker
rc=0; run_userdata_start script-fail || rc=$?
[ "$rc" -eq 3 ] || fail "user-data script failure did not propagate (got $rc)"
[ ! -e "$TMP/ecf-userdata.done" ] || fail "done marker created despite user-data failure"

# full success creates the marker and returns 0
rc=0; run_userdata_start script-ok || rc=$?
[ "$rc" -eq 0 ] || fail "successful user-data run did not return 0 (got $rc)"
[ -e "$TMP/ecf-userdata.done" ] || fail "successful user-data run left no done marker"

# marker present => idempotent no-op without re-fetching
: > "$TMP/curl-called"
rc=0; (
  PATH="$TMP/bin:$PATH"
  ebegin() { echo "ebegin: $*" ; }
  eend() { echo "eend: $*" ; }
  . "$TMP/ecf-userdata.svc"
  start
) || rc=$?
[ "$rc" -eq 0 ] || fail "marker-present rerun did not return 0"
[ ! -s "$TMP/curl-called" ] || fail "marker-present rerun re-fetched user-data"

# --- manifests: build-mode (pending) and strict sealed (bound) ------------------
cat > "$TMP/manifest-build.json" <<'JSON'
{
  "manifest_version": "1",
  "built_at": "2026-09-30T00:00:00Z",
  "source_repo_sha": "111ba81e9a62cdf1347888fe8ce8ccab901350d7",
  "build_script": {
    "path": "scripts/inject-alpine-local.sh",
    "sha256": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
  },
  "base_image": {
    "url": "https://dl-cdn.alpinelinux.org/alpine/v3.21/releases/cloud/nocloud_alpine-3.21.0-x86_64-uefi-cloudinit-r0.qcow2",
    "declared_version": "3.21.0-x86_64-uefi-cloudinit-r0",
    "trusted_sha512": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    "checksum_source": "https://dl-cdn.alpinelinux.org/alpine/v3.21/releases/cloud/nocloud_alpine-3.21.0-x86_64-uefi-cloudinit-r0.qcow2.sha512",
    "sha256": "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc",
    "trust_model": "publisher_signed_sha512_verified_before_mutation",
    "publisher_verification": {
      "publisher": "Alpine Linux cloud images (alpinelinux.org)",
      "key_fingerprint": "F26ADFADBAE702EF7AF637459DA7EF23BFFCDF22",
      "key_file": "scripts/image/trust/alpine-cloud-release-key.asc",
      "key_file_sha256": "1c326476c40944a5e55e1bf824f6e7cf7b3dbcb83f6b147d5104e53523aa7947",
      "signature_url": "https://dl-cdn.alpinelinux.org/alpine/v3.21/releases/cloud/nocloud_alpine-3.21.0-x86_64-uefi-cloudinit-r0.qcow2.asc",
      "signature_verified": true,
      "method": "gpgv-detached-openpgp-over-artifact-bytes"
    },
    "transport": {"source_url": "https://mirrors.example/alpine/base.qcow2", "mirror": true, "sidecar_status": "publisher_signature_verified"}
  },
  "inputs": {
    "disk_gib": 3,
    "agent_version": "v3.18.1",
    "node_version": "24.21.0",
    "go_version": "1.26.8",
    "plugin_git_version": "2.10.1",
    "pnpm_version": "10.15.1",
    "public_key_input_digest": "dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd",
    "alpine_apk_repositories": ["https://mirrors.example/alpine/v3.21/main"],
    "artifacts": [
      {"name":"node","version":"24.21.0","url":"https://nodejs.org/example","sha256":"1111111111111111111111111111111111111111111111111111111111111111","verification":"sha256","checksum_source":"https://nodejs.org/SHASUMS256.txt"},
      {"name":"go","version":"1.26.8","url":"https://go.dev/example","sha256":"2222222222222222222222222222222222222222222222222222222222222222","verification":"sha256","checksum_source":"https://go.dev/dl/"},
      {"name":"plugin-git","version":"2.10.1","url":"https://github.com/example/plugin","sha256":"3333333333333333333333333333333333333333333333333333333333333333","verification":"sha256","checksum_source":"https://github.com/example/plugin-checksums"},
      {"name":"woodpecker-agent","version":"v3.18.1","url":"https://github.com/example/agent","sha256":"4444444444444444444444444444444444444444444444444444444444444444","verification":"sha256","checksum_source":"https://github.com/example/agent-checksums"},
      {"name":"pnpm","version":"10.15.1","url":"https://registry.npmjs.org/pnpm/-/pnpm-10.15.1.tgz","sha256":"5555555555555555555555555555555555555555555555555555555555555555","verification":"sha256","checksum_source":"https://registry.npmjs.org/pnpm/10.15.1"}
    ]
  },
  "build_host": {"os":"test","arch":"x86_64","qemu_img_version":"qemu-img test"},
  "output": {
    "local_file": "/build/ecf-alpine-local.qcow2",
    "sha256": "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee",
    "virtual_size": 3221225472,
    "format": "qcow2"
  },
  "provider_import": {"status":"pending","provider":null,"region":null,"provider_image_id":null,"node_image_revision_id":null},
  "validation": {"static_checks":["all_external_tool_sha256_verified","authorized_keys_structure"],"boot_smoke_ref":null}
}
JSON

# valid build manifest passes explicit build mode …
node "$ROOT/scripts/image/validate-worker-manifest.mjs" "$TMP/manifest-build.json" --mode build >/dev/null \
  || fail "valid pending build manifest rejected in build mode"
# … and the identical unbound manifest must FAIL the default strict gate.
if node "$ROOT/scripts/image/validate-worker-manifest.mjs" "$TMP/manifest-build.json" >/dev/null 2>&1; then
  fail "unbound (pending) manifest was accepted by the strict bound gate"
fi

# a smoke-only style placeholder id is likewise rejected
python3 - "$TMP" <<'PY'
import json, sys
tmp = sys.argv[1]
m = json.load(open(f"{tmp}/manifest-build.json"))
m["provider_import"] = {"status":"bound","provider":"aliyun","region":"ap-southeast-1","provider_image_id":"m-test","node_image_revision_id":"smoke-only","instance_id":"i-test"}
m["sealed_at"] = "2026-09-30T00:06:00Z"
m["build_manifest_sha256"] = "f" * 64
m["validation"]["boot_smoke_ref"] = "pr-test-comment"
json.dump(m, open(f"{tmp}/manifest-smokeonly.json", "w"))
PY
if node "$ROOT/scripts/image/validate-worker-manifest.mjs" "$TMP/manifest-smokeonly.json" >/dev/null 2>&1; then
  fail "smoke-only placeholder NodeImage id was accepted by the strict bound gate"
fi

# fully bound fixture passes the strict gate (primary-record chronology)
python3 - "$TMP" <<'PY'
import json, sys
tmp = sys.argv[1]
m = json.load(open(f"{tmp}/manifest-build.json"))
m["sealed_at"] = "2026-09-30T00:06:00Z"
m["build_manifest_sha256"] = "f" * 64
m["provider_import"] = {
    "status": "bound", "provider": "aliyun", "region": "ap-southeast-1",
    "provider_image_id": "m-a1b2c3d4e5f6", "node_image_revision_id": "ni-aliyun-20260930-a1b2c3",
    "instance_id": "i-a1b2c3d4e5f6",
    "image_created_at": "2026-09-30T00:02:00Z",
    "instance_created_at": "2026-09-30T00:04:00Z",
    "oss": {"bucket": "b", "object_key": "k", "object_bytes": 123, "object_sha256": m["output"]["sha256"], "verified_at": "2026-09-30T00:01:00Z"},
}
m["node_image_revision"] = {
    "revision_id": "ni-aliyun-20260930-a1b2c3",
    "created_at": "2026-09-30T00:03:00Z",
    "build_source": "i001:111ba81e9a62cdf1347888fe8ce8ccab901350d7",
    "kernel": "6.12.3-0-virt",
    "container_runtime": "none",
    "node_agent_version": "woodpecker-agent v3.18.1",
    "system_disk_gib": 3,
    "images": [{"provider": "aliyun", "region": "ap-southeast-1", "image_id": "m-a1b2c3d4e5f6"}],
    "digest": m["output"]["sha256"],
    "hot_layers": [],
    "notes": "I001 sealed static fixture",
}
m["validation"]["boot_smoke_ref"] = "pr-test-comment"
m["validation"]["guest_validated_at"] = "2026-09-30T00:05:00Z"
json.dump(m, open(f"{tmp}/manifest-sealed.json", "w"))
PY
node "$ROOT/scripts/image/validate-worker-manifest.mjs" "$TMP/manifest-sealed.json" >/dev/null \
  || fail "valid bound manifest rejected by strict gate"

# negative (R2): sealed_at predating the CP revision creation — the exact R1 defect
python3 - "$TMP" <<'PY'
import json, sys
tmp = sys.argv[1]
m = json.load(open(f"{tmp}/manifest-sealed.json"))
m["sealed_at"] = "2026-09-30T00:00:30Z"  # before node_image_revision.created_at 00:03
json.dump(m, open(f"{tmp}/manifest-chrono-seal.json", "w"))
PY
if node "$ROOT/scripts/image/validate-worker-manifest.mjs" "$TMP/manifest-chrono-seal.json" >/dev/null 2>&1; then
  fail "sealed_at predating revision created_at was accepted (chronology gate missing)"
fi

# negative (R2): guest validation predating instance creation — the exact R1 defect
python3 - "$TMP" <<'PY'
import json, sys
tmp = sys.argv[1]
m = json.load(open(f"{tmp}/manifest-sealed.json"))
m["validation"]["guest_validated_at"] = "2026-09-30T00:03:30Z"  # before instance_created_at 00:04
json.dump(m, open(f"{tmp}/manifest-chrono-guest.json", "w"))
PY
if node "$ROOT/scripts/image/validate-worker-manifest.mjs" "$TMP/manifest-chrono-guest.json" >/dev/null 2>&1; then
  fail "guest_validated_at predating instance_created_at was accepted (chronology gate missing)"
fi

# negative (R2): OSS object digest that does not bind the output bytes
python3 - "$TMP" <<'PY'
import json, sys
tmp = sys.argv[1]
m = json.load(open(f"{tmp}/manifest-sealed.json"))
m["provider_import"]["oss"]["object_sha256"] = "9" * 64
json.dump(m, open(f"{tmp}/manifest-oss-mismatch.json", "w"))
PY
if node "$ROOT/scripts/image/validate-worker-manifest.mjs" "$TMP/manifest-oss-mismatch.json" >/dev/null 2>&1; then
  fail "OSS object digest not binding the output bytes was accepted"
fi

# negative: revision digest not binding the output bytes
python3 - "$TMP" <<'PY'
import json, sys
tmp = sys.argv[1]
m = json.load(open(f"{tmp}/manifest-sealed.json"))
m["node_image_revision"]["digest"] = "0" * 64
json.dump(m, open(f"{tmp}/manifest-digest-mismatch.json", "w"))
PY
if node "$ROOT/scripts/image/validate-worker-manifest.mjs" "$TMP/manifest-digest-mismatch.json" >/dev/null 2>&1; then
  fail "revision digest not matching output.sha256 was accepted"
fi

# negative: revision images[] missing the exact provider/region/image triple
python3 - "$TMP" <<'PY'
import json, sys
tmp = sys.argv[1]
m = json.load(open(f"{tmp}/manifest-sealed.json"))
m["node_image_revision"]["images"] = [{"provider": "aliyun", "region": "ap-southeast-1", "image_id": "m-different"}]
json.dump(m, open(f"{tmp}/manifest-image-mismatch.json", "w"))
PY
if node "$ROOT/scripts/image/validate-worker-manifest.mjs" "$TMP/manifest-image-mismatch.json" >/dev/null 2>&1; then
  fail "revision bound to a different provider image was accepted"
fi

# negative: revision build_source not citing the exact candidate SHA
python3 - "$TMP" <<'PY'
import json, sys
tmp = sys.argv[1]
m = json.load(open(f"{tmp}/manifest-sealed.json"))
m["node_image_revision"]["build_source"] = "i001:othertext"
json.dump(m, open(f"{tmp}/manifest-sha-mismatch.json", "w"))
PY
if node "$ROOT/scripts/image/validate-worker-manifest.mjs" "$TMP/manifest-sha-mismatch.json" >/dev/null 2>&1; then
  fail "revision build_source without the candidate SHA was accepted"
fi

# negative: artifact without verified digest
cp "$TMP/manifest-build.json" "$TMP/missing-digest.json"
python3 - "$TMP/missing-digest.json" <<'PY'
import json, sys
p = sys.argv[1]
m = json.load(open(p))
del m["inputs"]["artifacts"][0]["sha256"]
json.dump(m, open(p, "w"))
PY
if node "$ROOT/scripts/image/validate-worker-manifest.mjs" "$TMP/missing-digest.json" --mode build >/dev/null 2>&1; then
  fail "artifact without verified digest was accepted"
fi

# negative: only four of the five pinned artifacts
python3 - "$TMP" <<'PY'
import json, sys
tmp = sys.argv[1]
m = json.load(open(f"{tmp}/manifest-build.json"))
m["inputs"]["artifacts"] = [a for a in m["inputs"]["artifacts"] if a["name"] != "pnpm"]
json.dump(m, open(f"{tmp}/missing-pnpm.json", "w"))
PY
if node "$ROOT/scripts/image/validate-worker-manifest.mjs" "$TMP/missing-pnpm.json" --mode build >/dev/null 2>&1; then
  fail "manifest without the pinned pnpm artifact was accepted"
fi

# negative: raw SSH key material
cp "$TMP/manifest-build.json" "$TMP/raw-key.json"
python3 - "$TMP/raw-key.json" <<'PY'
import json, sys
p = sys.argv[1]
m = json.load(open(p))
m["inputs"]["raw_key"] = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKE"
json.dump(m, open(p, "w"))
PY
if node "$ROOT/scripts/image/validate-worker-manifest.mjs" "$TMP/raw-key.json" --mode build >/dev/null 2>&1; then
  fail "raw SSH key material was accepted"
fi

# --- P1-1: the sealer fail-closes on inconsistent bindings ---------------------
python3 - "$TMP" <<'PY'
import json, sys
tmp = sys.argv[1]
m = json.load(open(f"{tmp}/manifest-build.json"))
# a revision that does NOT match the manifest output digest
json.dump({
    "revision_id": "ni-aliyun-20260930-zzzzzz",
    "created_at": "2026-09-30T00:03:00Z",
    "build_source": "i001:111ba81e9a62cdf1347888fe8ce8ccab901350d7",
    "images": [{"provider": "aliyun", "region": "ap-southeast-1", "image_id": "m-a1b2c3d4e5f6"}],
    "digest": "0" * 64,
}, open(f"{tmp}/revision-bad-digest.json", "w"))
# a revision whose images[] does not contain the provider image
json.dump({
    "revision_id": "ni-aliyun-20260930-yyyyyy",
    "created_at": "2026-09-30T00:03:00Z",
    "build_source": "i001:111ba81e9a62cdf1347888fe8ce8ccab901350d7",
    "images": [{"provider": "aliyun", "region": "ap-southeast-1", "image_id": "m-other"}],
    "digest": m["output"]["sha256"],
}, open(f"{tmp}/revision-bad-image.json", "w"))
PY
SEAL_ARGS="--provider aliyun --region ap-southeast-1 --provider-image-id m-a1b2c3d4e5f6 \
  --instance-id i-a1b2c3d4e5f6 --oss-bucket b --oss-key k --oss-bytes 123 \
  --oss-verified-at 2026-09-30T00:01:00Z --image-created-at 2026-09-30T00:02:00Z \
  --instance-created-at 2026-09-30T00:04:00Z --guest-validated-at 2026-09-30T00:05:00Z \
  --oss-sha256 $(python3 -c "import json;print(json.load(open('$TMP/manifest-build.json'))['output']['sha256'])")"
if node "$ROOT/scripts/image/seal-worker-manifest.mjs" "$TMP/manifest-build.json" \
     --provider aliyun --region ap-southeast-1 --provider-image-id m-a1b2c3d4e5f6 \
     --instance-id i-a1b2c3d4e5f6 --revision "$TMP/revision-bad-digest.json" \
     $SEAL_ARGS --boot-evidence-ref pr-test --out "$TMP/should-not-exist.json" >/dev/null 2>&1; then
  fail "sealer accepted a revision whose digest does not bind the output bytes"
fi
[ ! -e "$TMP/should-not-exist.json" ] || fail "sealer wrote output despite rejecting the binding"
if node "$ROOT/scripts/image/seal-worker-manifest.mjs" "$TMP/manifest-build.json" \
     --provider aliyun --region ap-southeast-1 --provider-image-id m-a1b2c3d4e5f6 \
     --instance-id i-a1b2c3d4e5f6 --revision "$TMP/revision-bad-image.json" \
     $SEAL_ARGS --boot-evidence-ref pr-test --out "$TMP/should-not-exist2.json" >/dev/null 2>&1; then
  fail "sealer accepted a revision not containing the provider image"
fi
[ ! -e "$TMP/should-not-exist2.json" ] || fail "sealer wrote output despite rejecting the binding"

# negative (R2): sealer must reject an OSS digest that does not bind the output
if node "$ROOT/scripts/image/seal-worker-manifest.mjs" "$TMP/manifest-build.json" \
     --provider aliyun --region ap-southeast-1 --provider-image-id m-a1b2c3d4e5f6 \
     --instance-id i-a1b2c3d4e5f6 --revision "$TMP/revision-ok.json" \
     $SEAL_ARGS --oss-sha256 8888888888888888888888888888888888888888888888888888888888888888 \
     --boot-evidence-ref pr-test --out "$TMP/should-not-exist3.json" >/dev/null 2>&1; then
  fail "sealer accepted an OSS object digest that does not bind the output bytes"
fi
[ ! -e "$TMP/should-not-exist3.json" ] || fail "sealer wrote output despite the OSS digest mismatch"

# negative (R2): sealer must reject a chronology that predates the revision
if node "$ROOT/scripts/image/seal-worker-manifest.mjs" "$TMP/manifest-build.json" \
     --provider aliyun --region ap-southeast-1 --provider-image-id m-a1b2c3d4e5f6 \
     --instance-id i-a1b2c3d4e5f6 --revision "$TMP/revision-ok.json" \
     --oss-sha256 "$(python3 -c "import json;print(json.load(open('$TMP/manifest-build.json'))['output']['sha256'])")" \
     --oss-bucket b --oss-key k --oss-bytes 123 \
     --oss-verified-at 2026-09-30T00:05:30Z --image-created-at 2026-09-30T00:06:00Z \
     --instance-created-at 2026-09-30T00:06:30Z --guest-validated-at 2026-09-30T00:07:00Z \
     --boot-evidence-ref pr-test --out "$TMP/should-not-exist4.json" >/dev/null 2>&1; then
  fail "sealer accepted oss-verified/image times that postdate the revision created_at"
fi
[ ! -e "$TMP/should-not-exist4.json" ] || fail "sealer wrote output despite the chronology violation"

# sealer happy path produces a manifest that passes the strict bound gate
python3 - "$TMP" <<'PY'
import json, sys
tmp = sys.argv[1]
m = json.load(open(f"{tmp}/manifest-build.json"))
json.dump({
    "revision_id": "ni-aliyun-20260930-a1b2c3",
    "created_at": "2026-09-30T00:03:00Z",
    "build_source": "i001:111ba81e9a62cdf1347888fe8ce8ccab901350d7",
    "kernel": "6.12.3-0-virt",
    "container_runtime": "none",
    "node_agent_version": "woodpecker-agent v3.18.1",
    "system_disk_gib": 3,
    "images": [{"provider": "aliyun", "region": "ap-southeast-1", "image_id": "m-a1b2c3d4e5f6"}],
    "digest": m["output"]["sha256"],
    "hot_layers": [],
    "notes": "I001 sealer happy-path fixture",
}, open(f"{tmp}/revision-ok.json", "w"))
PY
node "$ROOT/scripts/image/seal-worker-manifest.mjs" "$TMP/manifest-build.json" \
  --provider aliyun --region ap-southeast-1 --provider-image-id m-a1b2c3d4e5f6 \
  --instance-id i-a1b2c3d4e5f6 --revision "$TMP/revision-ok.json" \
  $SEAL_ARGS --boot-evidence-ref pr-test --out "$TMP/manifest-sealed-by-sealer.json" >/dev/null \
  || fail "sealer rejected a consistent binding"
node "$ROOT/scripts/image/validate-worker-manifest.mjs" "$TMP/manifest-sealed-by-sealer.json" >/dev/null \
  || fail "sealer output failed the strict bound gate"

echo "I001 static provenance tests: PASS"
