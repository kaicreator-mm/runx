#!/bin/bash
# inject-alpine-local.sh — NO-DOCKER minimal ECF worker image.
#
# v0.3 frozen architecture:
# official Alpine cloud UEFI base -> verified local injection/build ->
# immutable NodeImage revision -> private ephemeral VM ->
# host Woodpecker agent with local backend.
set -euo pipefail

SCRIPT_PATH=$(readlink -f "${BASH_SOURCE[0]}")
SCRIPT_DIR=$(dirname "$SCRIPT_PATH")
REPO_ROOT=$(git -C "$SCRIPT_DIR/.." rev-parse --show-toplevel 2>/dev/null) || {
  echo "I001: build must run from a git checkout so source_repo_sha is exact" >&2
  exit 2
}
SOURCE_REPO_SHA=$(git -C "$REPO_ROOT" rev-parse HEAD)
SCRIPT_SHA256=$(sha256sum "$SCRIPT_PATH" | awk '{print $1}')

AGENT_VERSION="${AGENT_VERSION:-v3.18.1}"
NODE_VERSION="${NODE_VERSION:-24.21.0}"
GO_VERSION="${GO_VERSION:-1.26.8}"
PLUGIN_GIT_VERSION="${PLUGIN_GIT_VERSION:-2.10.1}"
DISK_GB="${DISK_GB:-3}"

BASE_NAME="nocloud_alpine-3.21.0-x86_64-uefi-cloudinit-r0.qcow2"
BASE_VERSION="3.21.0-x86_64-uefi-cloudinit-r0"
BASE_URL="https://dl-cdn.alpinelinux.org/alpine/v3.21/releases/cloud/${BASE_NAME}"
BASE_SHA512_URL="${BASE_URL}.sha512"
BASE=/build/alpine-base.qcow2
BASE_SHA512_FILE=/build/${BASE_NAME}.sha512
RAW=/build/disk.raw
OUT="${OUT:-/build/ecf-alpine-local.qcow2}"
MANIFEST_OUT="${MANIFEST_OUT:-${OUT}.manifest.json}"

NODE_NAME="node-v${NODE_VERSION}-linux-x64-musl.tar.xz"
NODE_URL="https://nodejs.org/dist/v${NODE_VERSION}/${NODE_NAME}"
NODE_SHA256="34ab095af8efe9018f21489d3dc19871fb5edd4f130a71469b69c05fd4e32a5e"
NODE_CHECKSUM_SOURCE="https://nodejs.org/dist/v${NODE_VERSION}/SHASUMS256.txt"

GO_NAME="go${GO_VERSION}.linux-amd64.tar.gz"
GO_URL="https://go.dev/dl/${GO_NAME}"
GO_SHA256="d0f743b33e8d8945e6b1f432edd15785c70507121d6e2a723b21285eddf8b57b"
GO_CHECKSUM_SOURCE="https://go.dev/dl/"

PLUGIN_GIT_NAME="linux-amd64_plugin-git"
PLUGIN_GIT_URL="https://github.com/woodpecker-ci/plugin-git/releases/download/${PLUGIN_GIT_VERSION}/${PLUGIN_GIT_NAME}"
PLUGIN_GIT_SHA256="3798b2eb5fb2d9aadf6ffb8ee4ad9ada25e7c91adbc7aa4c05781268210153e5"
PLUGIN_GIT_CHECKSUM_SOURCE="https://github.com/woodpecker-ci/plugin-git/releases/download/${PLUGIN_GIT_VERSION}/checksums.txt"

AGENT_NAME="woodpecker-agent_linux_amd64.tar.gz"
AGENT_URL="https://github.com/woodpecker-ci/woodpecker/releases/download/${AGENT_VERSION}/${AGENT_NAME}"
AGENT_SHA256="c20c24fc52bee0082ae49e197ba5d9ee8f005c5eb0cffe46d7c8957cacaea191"
AGENT_CHECKSUM_SOURCE="https://github.com/woodpecker-ci/woodpecker/releases/download/${AGENT_VERSION}/checksums.txt"

DEFAULT_SSH_PUBKEYS=$(cat <<'KEYS'
ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIKG9L5/74PI82uk5GOXxwU+zkW1ZIY2cbUFTefuWtpf8 kaicreator-mm
ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIO84jbiTfa6FNyYZoJVmYrhYpDcr79WqgWfxHx/54bfC ecf-web-ssh
KEYS
)

if [ -n "${SSH_PUBKEYS_FILE:-}" ]; then
  [ -f "$SSH_PUBKEYS_FILE" ] || { echo "I001: SSH_PUBKEYS_FILE not found" >&2; exit 2; }
  SSH_PUBKEYS=$(cat "$SSH_PUBKEYS_FILE")
elif [ -n "${SSH_PUBKEYS:-}" ]; then
  SSH_PUBKEYS=$SSH_PUBKEYS
elif [ -n "${SSH_PUBKEY:-}" ]; then
  SSH_PUBKEYS=$SSH_PUBKEY
else
  SSH_PUBKEYS=$DEFAULT_SSH_PUBKEYS
fi

validate_public_keys() {
  local count=0 line key_type key_blob rest
  while IFS= read -r line || [ -n "$line" ]; do
    line=${line%$'\r'}
    [ -n "$line" ] || continue
    case "$line" in
      *"PRIVATE KEY"*) echo "I001: private-key material is forbidden" >&2; return 1 ;;
    esac
    key_type=${line%% *}
    rest=${line#* }
    [ "$rest" != "$line" ] || { echo "I001: malformed authorized_keys line" >&2; return 1; }
    key_blob=${rest%% *}
    case "$key_type" in
      ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp256|ecdsa-sha2-nistp384|ecdsa-sha2-nistp521) ;;
      *) echo "I001: unsupported/malformed SSH public key type: $key_type" >&2; return 1 ;;
    esac
    printf '%s' "$key_blob" | grep -Eq '^[A-Za-z0-9+/]+={0,3}$' || {
      echo "I001: malformed SSH public key payload" >&2
      return 1
    }
    count=$((count + 1))
  done <<< "$SSH_PUBKEYS"
  [ "$count" -gt 0 ] || { echo "I001: at least one SSH public key is required" >&2; return 1; }
}
validate_public_keys

AUTHORIZED_KEYS_TMP=$(mktemp)
trap 'rm -f "$AUTHORIZED_KEYS_TMP"' EXIT
printf '%s\n' "$SSH_PUBKEYS" | sed '/^[[:space:]]*$/d;s/\r$//' > "$AUTHORIZED_KEYS_TMP"
PUBLIC_KEY_INPUT_DIGEST=$(sha256sum "$AUTHORIZED_KEYS_TMP" | awk '{print $1}')

cd /build
export DEBIAN_FRONTEND=noninteractive
for m in /build/mnt/proc /build/mnt/sys /build/mnt/dev /build/mnt; do umount -l "$m" 2>/dev/null || true; done
losetup -D 2>/dev/null || true

command -v qemu-img >/dev/null 2>&1 || apt-get install -y -qq qemu-utils gdisk parted e2fsprogs rsync curl >/dev/null
command -v python3 >/dev/null 2>&1 || apt-get install -y -qq python3 >/dev/null
command -v sha256sum >/dev/null 2>&1 || { echo "I001: sha256sum is required" >&2; exit 2; }
command -v sha512sum >/dev/null 2>&1 || { echo "I001: sha512sum is required" >&2; exit 2; }

# Trust gate 1: official Alpine SHA512 before any image mutation.
if [ ! -f "$BASE" ]; then
  curl -fsSL -o "$BASE" "$BASE_URL"
fi
curl -fsSL -o "$BASE_SHA512_FILE" "$BASE_SHA512_URL"
TRUSTED_BASE_SHA512=$("$REPO_ROOT/scripts/image/verify-sha512-sidecar.sh" "$BASE" "$BASE_SHA512_FILE")
BASE_SHA256=$(sha256sum "$BASE" | awk '{print $1}')
echo "I001: verified Alpine base SHA512=${TRUSTED_BASE_SHA512}"

# Trust gate 2: every external tool binary/archive is downloaded and verified
# on the build host before it can be copied into the guest.
INPUT_DIR=/build/i001-inputs
rm -rf "$INPUT_DIR"
mkdir -p "$INPUT_DIR"

download_verified_sha256() {
  local name=$1 url=$2 expected=$3 out=$4
  case "$expected" in
    ''|*[!0-9a-f]*) echo "I001: invalid pinned SHA256 for $name" >&2; exit 2 ;;
  esac
  [ "${#expected}" -eq 64 ] || { echo "I001: invalid pinned SHA256 length for $name" >&2; exit 2; }
  curl -fsSL -o "$out" "$url"
  local actual
  actual=$(sha256sum "$out" | awk '{print $1}')
  [ "$actual" = "$expected" ] || {
    echo "I001: SHA256 mismatch for $name: expected=$expected actual=$actual" >&2
    rm -f "$out"
    exit 1
  }
  echo "I001: verified $name SHA256=$actual"
}

NODE_ARCHIVE="$INPUT_DIR/$NODE_NAME"
GO_ARCHIVE="$INPUT_DIR/$GO_NAME"
PLUGIN_GIT_BIN="$INPUT_DIR/$PLUGIN_GIT_NAME"
AGENT_ARCHIVE="$INPUT_DIR/$AGENT_NAME"

download_verified_sha256 node "$NODE_URL" "$NODE_SHA256" "$NODE_ARCHIVE"
download_verified_sha256 go "$GO_URL" "$GO_SHA256" "$GO_ARCHIVE"
download_verified_sha256 plugin-git "$PLUGIN_GIT_URL" "$PLUGIN_GIT_SHA256" "$PLUGIN_GIT_BIN"
download_verified_sha256 woodpecker-agent "$AGENT_URL" "$AGENT_SHA256" "$AGENT_ARCHIVE"

echo "== expand to ${DISK_GB}G =="
rm -f "$RAW" "$OUT" "$MANIFEST_OUT"
qemu-img convert -f qcow2 -O raw "$BASE" "$RAW"
truncate -s "${DISK_GB}G" "$RAW"
PARTS=$(losetup -f --show -P "$RAW")
PART=$(ls "${PARTS}"p* 2>/dev/null | tail -1 || true)
if [ -n "$PART" ] && [ -b "$PART" ]; then
  LOOP="$PARTS"
  command -v sgdisk >/dev/null 2>&1 || apt-get install -y -qq gdisk >/dev/null
  sgdisk -e "$RAW" >/dev/null 2>&1 || true
  PARTNUM=$(ls "${PARTS}"p* | tail -1 | grep -o '[0-9]*$')
  parted -s "$RAW" -- resizepart "$PARTNUM" 100% || true
  partprobe "$LOOP" 2>/dev/null || partx -u "$LOOP" 2>/dev/null || true
  sleep 2
  PART=$(ls "${PARTS}"p* | tail -1)
  e2fsck -fp "$PART" >/dev/null
  resize2fs "$PART" >/dev/null
  MOUNT_DEV="$PART"
else
  LOOP=$(losetup -f --show "$RAW")
  e2fsck -fp "$LOOP" >/dev/null
  resize2fs "$LOOP" >/dev/null
  MOUNT_DEV="$LOOP"
fi

MNT=/build/mnt
rm -rf "$MNT" && mkdir -p "$MNT"
mount "$MOUNT_DEV" "$MNT"
echo "root fs: $(df -h "$MNT" | tail -1 | awk '{print $2, $4}')"

echo "== inject host toolchain via chroot =="
cp /etc/resolv.conf "$MNT/etc/resolv.conf"
for d in dev proc sys; do mount --bind /$d "$MNT/$d"; done
install -d -m 700 "$MNT/tmp/i001-inputs"
install -m 600 "$NODE_ARCHIVE" "$MNT/tmp/i001-inputs/$NODE_NAME"
install -m 600 "$GO_ARCHIVE" "$MNT/tmp/i001-inputs/$GO_NAME"
install -m 700 "$PLUGIN_GIT_BIN" "$MNT/tmp/i001-inputs/$PLUGIN_GIT_NAME"
install -m 600 "$AGENT_ARCHIVE" "$MNT/tmp/i001-inputs/$AGENT_NAME"

cat > "$MNT/tmp/inject.sh" <<'INJ'
set -eu

apk add --no-cache openrc openssh e2fsprogs curl ca-certificates tzdata \
  git git-lfs python3 py3-pip make g++ musl-dev bash tar xz grep sed coreutils
rc-update add sshd default
mkdir -p /etc/ecf-agent /root/.ssh /etc/ssh/sshd_config.d /usr/local/lib /opt/toolchain

tar -xJf "/tmp/i001-inputs/$NODE_NAME" -C /usr/local --strip-components=1
node -v
npm -v
corepack enable pnpm 2>/dev/null || npm i -g pnpm >/dev/null 2>&1

rm -rf /usr/local/go
tar -xzf "/tmp/i001-inputs/$GO_NAME" -C /usr/local
/usr/local/go/bin/go version
ln -sf /usr/local/go/bin/go /usr/local/bin/go
ln -sf /usr/local/go/bin/gofmt /usr/local/bin/gofmt

install -m 0755 "/tmp/i001-inputs/$PLUGIN_GIT_NAME" /usr/local/bin/plugin-git

tar -xzf "/tmp/i001-inputs/$AGENT_NAME" -C /usr/local/bin woodpecker-agent
/usr/local/bin/woodpecker-agent --version

cat > /etc/init.d/ecf-woodpecker-agent <<'RC'
#!/sbin/openrc-run
description="ECF woodpecker agent (host, local backend)"
command="/usr/local/bin/woodpecker-agent"
command_background="yes"
pidfile="/run/ecf-woodpecker-agent.pid"
output_log="/var/log/ecf-agent.log"
error_log="/var/log/ecf-agent.log"
depend() { need net; }
start_pre() {
  [ -f /etc/ecf-agent/env ] || touch /etc/ecf-agent/env
  set -a; . /etc/ecf-agent/env; set +a
}
RC
chmod +x /etc/init.d/ecf-woodpecker-agent
rc-update add ecf-woodpecker-agent default

cat > /etc/init.d/ecf-userdata <<'RC'
#!/sbin/openrc-run
description="ECF: run Aliyun instance user-data once"
depend() { need net; after sshd; }
start() {
  mark=/var/run/ecf-userdata.done
  [ -e "$mark" ] && return 0
  ebegin "Fetching ECF user-data"
  ud=$(curl -fsS -m 30 http://100.100.100.200/latest/user-data) || { eend 1 "no user-data"; return 0; }
  printf '%s' "$ud" > /var/run/ecf-userdata.sh
  chmod +x /var/run/ecf-userdata.sh
  eend 0
  ebegin "Running user-data"
  /bin/sh /var/run/ecf-userdata.sh >/var/log/ecf-userdata.log 2>&1
  eend $? || true
  touch "$mark"
}
RC
chmod +x /etc/init.d/ecf-userdata
rc-update add ecf-userdata default

printf "auto lo\niface lo inet loopback\n\nauto eth0\niface eth0 inet dhcp\n" > /etc/network/interfaces
mkdir -p /etc/runlevels/boot
ln -sf /etc/init.d/networking /etc/runlevels/boot/networking
ln -sf /etc/init.d/loopback /etc/runlevels/boot/loopback 2>/dev/null || true
grep -q '^Include /etc/ssh/sshd_config.d' /etc/ssh/sshd_config || \
  printf '\nInclude /etc/ssh/sshd_config.d/*.conf\n' >> /etc/ssh/sshd_config
cat > /etc/ssh/sshd_config.d/98-ecf-auth.conf <<'SSH'
PasswordAuthentication no
KbdInteractiveAuthentication no
PermitRootLogin prohibit-password
SSH
# Normalize the whole password field to '*' (no valid password, pubkey-only
# root). The Alpine 3.21 nocloud image ships root locked as '!!' (observed
# 'root:**' after the old single-char '!'-prefixed substitution), which the
# '^root:\*:' rootfs assertion correctly rejects as not exactly locked.
sed -i 's/^root:[^:]*:/root:*:/' /etc/shadow

rm -rf /tmp/i001-inputs
INJ

/bin/sh -n "$MNT/tmp/inject.sh"
chroot "$MNT" /usr/bin/env \
  NODE_NAME="$NODE_NAME" GO_NAME="$GO_NAME" PLUGIN_GIT_NAME="$PLUGIN_GIT_NAME" AGENT_NAME="$AGENT_NAME" \
  /bin/sh /tmp/inject.sh
rm -f "$MNT/tmp/inject.sh"

install -d -m 700 "$MNT/root/.ssh"
install -m 600 "$AUTHORIZED_KEYS_TMP" "$MNT/root/.ssh/authorized_keys"

# Rootfs assertions before final conversion.
grep -q '^root:\*:' "$MNT/etc/shadow" || { echo "I001: root remains locked" >&2; exit 1; }
grep -q '^PasswordAuthentication no$' "$MNT/etc/ssh/sshd_config.d/98-ecf-auth.conf" || { echo "I001: password auth not disabled" >&2; exit 1; }
grep -q '^KbdInteractiveAuthentication no$' "$MNT/etc/ssh/sshd_config.d/98-ecf-auth.conf" || { echo "I001: keyboard auth not disabled" >&2; exit 1; }
grep -q '^PermitRootLogin prohibit-password$' "$MNT/etc/ssh/sshd_config.d/98-ecf-auth.conf" || { echo "I001: root SSH posture invalid" >&2; exit 1; }
cmp -s "$AUTHORIZED_KEYS_TMP" "$MNT/root/.ssh/authorized_keys" || { echo "I001: authorized_keys changed during install" >&2; exit 1; }
grep -q '^iface eth0 inet dhcp$' "$MNT/etc/network/interfaces" || { echo "I001: DHCP config missing" >&2; exit 1; }
for svc in sshd ecf-userdata ecf-woodpecker-agent; do
  # Runlevel entries are absolute-path symlinks (/etc/init.d/$svc); through a
  # host-side mount `[ -e ]` resolves the target against the HOST root, so a
  # clean build host without its own /etc/init.d/$svc would false-fail. Test
  # the link itself plus the in-guest target explicitly.
  { [ -L "$MNT/etc/runlevels/default/$svc" ] && [ -e "$MNT/etc/init.d/$svc" ]; } || \
    { echo "I001: OpenRC service not enabled: $svc" >&2; exit 1; }
done
chroot "$MNT" node --version | grep -qx "v${NODE_VERSION}" || { echo "I001: Node version mismatch" >&2; exit 1; }
chroot "$MNT" /usr/local/go/bin/go version | grep -q "go${GO_VERSION}" || { echo "I001: Go version mismatch" >&2; exit 1; }
chroot "$MNT" /usr/local/bin/woodpecker-agent --version | grep -q "${AGENT_VERSION#v}" || { echo "I001: Woodpecker agent version mismatch" >&2; exit 1; }
[ -x "$MNT/usr/local/bin/plugin-git" ] || { echo "I001: plugin-git missing" >&2; exit 1; }
[ ! -e "$MNT/usr/bin/docker" ] && [ ! -e "$MNT/usr/local/bin/docker" ] || { echo "I001: Docker unexpectedly present" >&2; exit 1; }

for d in proc sys dev; do umount "$MNT/$d" || { echo "I001: cannot unmount $MNT/$d cleanly" >&2; exit 1; }; done
echo "fs usage: $(df -h "$MNT" | tail -1 | awk '{print $3" used, "$4" free"}')"

echo "== finalize qcow2 =="
# A dirty ext4 (journal not replayed / lazy-detached) makes the first boot of
# the produced image abort in fsck and OpenRC ("rc: Aborting" — observed on a
# real UEFI boot). Sync + hard unmount + forced e2fsck so the output image
# always contains a clean, consistent filesystem.
sync
umount "$MNT" || { echo "I001: cannot unmount $MNT cleanly" >&2; exit 1; }
e2fsck -fp "$MOUNT_DEV" || { [ "$?" -le 1 ] || { echo "I001: e2fsck failed on final rootfs" >&2; exit 1; }; }
losetup -d "$LOOP" 2>/dev/null || losetup -D
qemu-img convert -c -f raw -O qcow2 "$RAW" "$OUT"
rm -f "$RAW"

QEMU_INFO=$(qemu-img info --output=json "$OUT")
EXPECTED_VIRTUAL_SIZE=$((DISK_GB * 1024 * 1024 * 1024))
OUTPUT_FORMAT=$(printf '%s' "$QEMU_INFO" | python3 -c 'import json,sys; print(json.load(sys.stdin)["format"])')
OUTPUT_VIRTUAL_SIZE=$(printf '%s' "$QEMU_INFO" | python3 -c 'import json,sys; print(json.load(sys.stdin)["virtual-size"])')
[ "$OUTPUT_FORMAT" = "qcow2" ] || { echo "I001: output format is not qcow2" >&2; exit 1; }
[ "$OUTPUT_VIRTUAL_SIZE" -eq "$EXPECTED_VIRTUAL_SIZE" ] || { echo "I001: virtual size mismatch" >&2; exit 1; }

OUTPUT_SHA256=$(sha256sum "$OUT" | awk '{print $1}')
QEMU_IMG_VERSION=$(qemu-img --version | head -1)
BUILD_HOST_OS=$(. /etc/os-release 2>/dev/null && printf '%s %s' "${ID:-unknown}" "${VERSION_ID:-unknown}" || printf unknown)
BUILD_HOST_ARCH=$(uname -m)

export SOURCE_REPO_SHA SCRIPT_PATH SCRIPT_SHA256 BASE_URL BASE_VERSION BASE_SHA512_URL TRUSTED_BASE_SHA512 BASE_SHA256
export DISK_GB AGENT_VERSION NODE_VERSION GO_VERSION PLUGIN_GIT_VERSION PUBLIC_KEY_INPUT_DIGEST
export NODE_URL NODE_SHA256 NODE_CHECKSUM_SOURCE GO_URL GO_SHA256 GO_CHECKSUM_SOURCE
export PLUGIN_GIT_URL PLUGIN_GIT_SHA256 PLUGIN_GIT_CHECKSUM_SOURCE AGENT_URL AGENT_SHA256 AGENT_CHECKSUM_SOURCE
export BUILD_HOST_OS BUILD_HOST_ARCH QEMU_IMG_VERSION OUT OUTPUT_SHA256 OUTPUT_VIRTUAL_SIZE OUTPUT_FORMAT MANIFEST_OUT
export PROVIDER="${PROVIDER:-}" PROVIDER_REGION="${PROVIDER_REGION:-}" PROVIDER_IMAGE_ID="${PROVIDER_IMAGE_ID:-}" NODE_IMAGE_REVISION_ID="${NODE_IMAGE_REVISION_ID:-}" BOOT_SMOKE_REF="${BOOT_SMOKE_REF:-}"

python3 <<'PY'
import json, os
from datetime import datetime, timezone

def nullable(name):
    value = os.environ.get(name, "")
    return value or None

def artifact(name, version, url, sha256, checksum_source):
    return {
        "name": name,
        "version": version,
        "url": url,
        "sha256": sha256,
        "verification": "sha256",
        "checksum_source": checksum_source,
    }

m = {
    "manifest_version": "1",
    "built_at": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
    "source_repo_sha": os.environ["SOURCE_REPO_SHA"],
    "build_script": {
        "path": "scripts/inject-alpine-local.sh",
        "sha256": os.environ["SCRIPT_SHA256"],
    },
    "base_image": {
        "url": os.environ["BASE_URL"],
        "declared_version": os.environ["BASE_VERSION"],
        "trusted_sha512": os.environ["TRUSTED_BASE_SHA512"],
        "checksum_source": os.environ["BASE_SHA512_URL"],
        "sha256": os.environ["BASE_SHA256"],
    },
    "inputs": {
        "disk_gib": int(os.environ["DISK_GB"]),
        "agent_version": os.environ["AGENT_VERSION"],
        "node_version": os.environ["NODE_VERSION"],
        "go_version": os.environ["GO_VERSION"],
        "plugin_git_version": os.environ["PLUGIN_GIT_VERSION"],
        "public_key_input_digest": os.environ["PUBLIC_KEY_INPUT_DIGEST"],
        "artifacts": [
            artifact("node", os.environ["NODE_VERSION"], os.environ["NODE_URL"], os.environ["NODE_SHA256"], os.environ["NODE_CHECKSUM_SOURCE"]),
            artifact("go", os.environ["GO_VERSION"], os.environ["GO_URL"], os.environ["GO_SHA256"], os.environ["GO_CHECKSUM_SOURCE"]),
            artifact("plugin-git", os.environ["PLUGIN_GIT_VERSION"], os.environ["PLUGIN_GIT_URL"], os.environ["PLUGIN_GIT_SHA256"], os.environ["PLUGIN_GIT_CHECKSUM_SOURCE"]),
            artifact("woodpecker-agent", os.environ["AGENT_VERSION"], os.environ["AGENT_URL"], os.environ["AGENT_SHA256"], os.environ["AGENT_CHECKSUM_SOURCE"]),
        ],
    },
    "build_host": {
        "os": os.environ["BUILD_HOST_OS"],
        "arch": os.environ["BUILD_HOST_ARCH"],
        "qemu_img_version": os.environ["QEMU_IMG_VERSION"],
    },
    "output": {
        "local_file": os.environ["OUT"],
        "sha256": os.environ["OUTPUT_SHA256"],
        "virtual_size": int(os.environ["OUTPUT_VIRTUAL_SIZE"]),
        "format": os.environ["OUTPUT_FORMAT"],
    },
    "provider_import": {
        "provider": nullable("PROVIDER"),
        "region": nullable("PROVIDER_REGION"),
        "provider_image_id": nullable("PROVIDER_IMAGE_ID"),
        "node_image_revision_id": nullable("NODE_IMAGE_REVISION_ID"),
    },
    "validation": {
        "static_checks": [
            "official_base_sha512_verified",
            "all_external_tool_sha256_verified",
            "generated_shell_syntax",
            "authorized_keys_structure",
            "root_pubkey_unlocked",
            "password_auth_disabled",
            "dhcp",
            "openrc_services",
            "pinned_binary_versions",
            "no_docker",
            "qcow2_format_and_size",
        ],
        "boot_smoke_ref": nullable("BOOT_SMOKE_REF"),
    },
}
with open(os.environ["MANIFEST_OUT"], "w", encoding="utf-8") as f:
    json.dump(m, f, indent=2, sort_keys=True)
    f.write("\n")
PY

python3 -m json.tool "$MANIFEST_OUT" >/dev/null

echo "QCOW2: $OUT $(du -sh "$OUT" | cut -f1) compressed, ${DISK_GB}G virtual"
echo "SHA256: $OUTPUT_SHA256"
echo "MANIFEST: $MANIFEST_OUT"
echo DONE
