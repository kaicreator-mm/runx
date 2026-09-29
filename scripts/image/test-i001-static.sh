#!/bin/sh
set -eu

ROOT=$(CDPATH= cd -- "$(dirname "$0")/../.." && pwd)
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT

bash -n "$ROOT/scripts/inject-alpine-local.sh"
sh -n "$ROOT/scripts/image/verify-sha512-sidecar.sh"
node --check "$ROOT/scripts/image/validate-worker-manifest.mjs"

printf 'trusted bytes\n' > "$TMP/artifact"
sha512sum "$TMP/artifact" > "$TMP/artifact.sha512"
"$ROOT/scripts/image/verify-sha512-sidecar.sh" "$TMP/artifact" "$TMP/artifact.sha512" >/dev/null

printf 'corrupted bytes\n' > "$TMP/artifact"
if "$ROOT/scripts/image/verify-sha512-sidecar.sh" "$TMP/artifact" "$TMP/artifact.sha512" >/dev/null 2>&1; then
  echo "I001 static test: checksum mismatch was accepted" >&2
  exit 1
fi

cat > "$TMP/manifest.json" <<'JSON'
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
    "sha256": "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc"
  },
  "inputs": {
    "disk_gib": 3,
    "agent_version": "v3.18.1",
    "node_version": "24.21.0",
    "go_version": "1.26.8",
    "plugin_git_version": "2.10.1",
    "public_key_input_digest": "dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd",
    "artifacts": [
      {"name":"node","version":"24.21.0","url":"https://nodejs.org/example","sha256":"1111111111111111111111111111111111111111111111111111111111111111","verification":"sha256","checksum_source":"https://nodejs.org/SHASUMS256.txt"},
      {"name":"go","version":"1.26.8","url":"https://go.dev/example","sha256":"2222222222222222222222222222222222222222222222222222222222222222","verification":"sha256","checksum_source":"https://go.dev/dl/"},
      {"name":"plugin-git","version":"2.10.1","url":"https://github.com/example/plugin","sha256":"3333333333333333333333333333333333333333333333333333333333333333","verification":"sha256","checksum_source":"https://github.com/example/plugin-checksums"},
      {"name":"woodpecker-agent","version":"v3.18.1","url":"https://github.com/example/agent","sha256":"4444444444444444444444444444444444444444444444444444444444444444","verification":"sha256","checksum_source":"https://github.com/example/agent-checksums"}
    ]
  },
  "build_host": {"os":"test","arch":"x86_64","qemu_img_version":"qemu-img test"},
  "output": {
    "local_file": "/build/ecf-alpine-local.qcow2",
    "sha256": "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee",
    "virtual_size": 3221225472,
    "format": "qcow2"
  },
  "provider_import": {"provider":null,"region":null,"provider_image_id":null,"node_image_revision_id":null},
  "validation": {"static_checks":["all_external_tool_sha256_verified"],"boot_smoke_ref":null}
}
JSON
node "$ROOT/scripts/image/validate-worker-manifest.mjs" "$TMP/manifest.json" >/dev/null

cp "$TMP/manifest.json" "$TMP/missing-digest.json"
python3 - "$TMP/missing-digest.json" <<'PY'
import json, sys
p=sys.argv[1]
m=json.load(open(p))
del m["inputs"]["artifacts"][0]["sha256"]
json.dump(m, open(p,"w"))
PY
if node "$ROOT/scripts/image/validate-worker-manifest.mjs" "$TMP/missing-digest.json" >/dev/null 2>&1; then
  echo "I001 static test: artifact without verified digest was accepted" >&2
  exit 1
fi

cp "$TMP/manifest.json" "$TMP/raw-key.json"
python3 - "$TMP/raw-key.json" <<'PY'
import json, sys
p=sys.argv[1]
m=json.load(open(p))
m["inputs"]["raw_key"]="ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKE"
json.dump(m, open(p,"w"))
PY
if node "$ROOT/scripts/image/validate-worker-manifest.mjs" "$TMP/raw-key.json" >/dev/null 2>&1; then
  echo "I001 static test: raw SSH key material was accepted" >&2
  exit 1
fi

echo "I001 static provenance tests: PASS"
