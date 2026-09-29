#!/bin/bash
# inject-alpine-local.sh — the NO-DOCKER minimal ECF worker image.
#
# Architecture (2026-09-28, user-directed): the short-lived spot VM IS the
# sandbox — the woodpecker-agent runs with backend=local, steps execute
# directly on the Alpine host, and the VM (plus its system disk) is destroyed
# on lease release. No docker engine, no agent container, no socket mounts.
#
# Toolchain installed ON THE HOST: node 24 (official musl build), go, python3,
# git, g++/make (native builds), plugin-git 2.10.1 (the server-level default
# clone plugin is a host binary path — local agents exec it), and the
# woodpecker-agent binary behind an OpenRC service.
#
# Base: official Alpine 3.21 cloud UEFI qcow2 (GRUB-EFI boot is the only
# variant proven to boot on Aliyun). Output: 3GB qcow2.
set -euo pipefail

AGENT_VERSION="${AGENT_VERSION:-v3.18.1}"
NODE_VERSION="${NODE_VERSION:-24.21.0}"
GO_VERSION="${GO_VERSION:-1.26.8}"
PLUGIN_GIT_VERSION="${PLUGIN_GIT_VERSION:-2.10.1}"
SSH_PUBKEY="${SSH_PUBKEY:-ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIKG9L5/74PI82uk5GOXxwU+zkW1ZIY2cbUFTefuWtpf8 kaicreator-mm}
ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIO84jbiTfa6FNyYZoJVmYrhYpDcr79WqgWfxHx/54bfC ecf-web-ssh}"
DISK_GB=3
BASE=/build/alpine-base.qcow2
RAW=/build/disk.raw
OUT=/build/ecf-alpine-local.qcow2

cd /build
export DEBIAN_FRONTEND=noninteractive
for m in /build/mnt/proc /build/mnt/sys /build/mnt/dev /build/mnt; do umount -l "$m" 2>/dev/null || true; done
losetup -D 2>/dev/null || true
command -v qemu-img >/dev/null 2>&1 || apt-get install -y -qq qemu-utils gdisk parted e2fsprogs rsync curl >/dev/null

if [ ! -f "$BASE" ]; then
  curl -fsSL -o "$BASE" "https://dl-cdn.alpinelinux.org/alpine/v3.21/releases/cloud/nocloud_alpine-3.21.0-x86_64-uefi-cloudinit-r0.qcow2"
fi

echo "== expand to ${DISK_GB}G =="
rm -f "$RAW" "$OUT"
qemu-img convert -f qcow2 -O raw "$BASE" "$RAW"
truncate -s "${DISK_GB}G" "$RAW"
PARTS=$(losetup -f --show -P "$RAW")
PART=$(ls "${PARTS}"p* 2>/dev/null | tail -1 || true)
if [ -n "$PART" ] && [ -b "$PART" ]; then
  LOOP="${PARTS}"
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
cp /etc/resolv.conf "$MNT"/etc/resolv.conf
for d in dev proc sys; do mount --bind /$d "$MNT/$d"; done
cat > "$MNT"/tmp/inject.sh <<INJ
set -e
apk add --no-cache openrc openssh e2fsprogs curl ca-certificates tzdata \
  git git-lfs python3 py3-pip make g++ musl-dev bash tar xz grep sed coreutils || true
rc-update add sshd default 2>/dev/null || true
mkdir -p /etc/ecf-agent /root/.ssh /etc/ssh/sshd_config.d /usr/local/lib /opt/toolchain

# node 24 (official musl build) — apk's nodejs is older; projects require >=22
curl -fsSL https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-x64-musl.tar.xz \
  | tar -xJ -C /usr/local --strip-components=1
node -v && npm -v
corepack enable pnpm 2>/dev/null || npm i -g pnpm >/dev/null 2>&1 || true

# go toolchain
curl -fsSL https://go.dev/dl/go${GO_VERSION}.linux-amd64.tar.gz | tar -xz -C /usr/local
/usr/local/go/bin/go version
ln -sf /usr/local/go/bin/go /usr/local/bin/go
ln -sf /usr/local/go/bin/gofmt /usr/local/bin/gofmt

# plugin-git (local clone: the server-level default clone plugin is a HOST path)
curl -fsSL -o /usr/local/bin/plugin-git \
  "https://github.com/woodpecker-ci/plugin-git/releases/download/${PLUGIN_GIT_VERSION}/linux-amd64_plugin-git"
chmod +x /usr/local/bin/plugin-git
/usr/local/bin/plugin-git --version 2>/dev/null || true

# woodpecker agent (OpenRC host service)
curl -fsSL "https://github.com/woodpecker-ci/woodpecker/releases/download/${AGENT_VERSION}/woodpecker-agent_linux_amd64.tar.gz" | tar xz -C /usr/local/bin woodpecker-agent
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

# user-data runner (metadata)
cat > /etc/init.d/ecf-userdata <<'RC'
#!/sbin/openrc-run
description="ECF: run Aliyun instance user-data once"
depend() { need net; after sshd; }
start() {
  mark=/var/run/ecf-userdata.done
  [ -e "\$mark" ] && return 0
  ebegin "Fetching ECF user-data"
  ud=\$(curl -fsS -m 30 http://100.100.100.200/latest/user-data) || { eend 1 "no user-data"; return 0; }
  printf '%s' "\$ud" > /var/run/ecf-userdata.sh && chmod +x /var/run/ecf-userdata.sh
  eend 0 && ebegin "Running user-data"
  /bin/sh /var/run/ecf-userdata.sh >/var/log/ecf-userdata.log 2>&1
  eend \$? || true
  touch "\$mark"
}
RC
chmod +x /etc/init.d/ecf-userdata
rc-update add ecf-userdata default

# networking + ssh
printf "auto lo\niface lo inet loopback\n\nauto eth0\niface eth0 inet dhcp\n" > /etc/network/interfaces
mkdir -p /etc/runlevels/boot
ln -sf /etc/init.d/networking /etc/runlevels/boot/networking
ln -sf /etc/init.d/loopback /etc/runlevels/boot/loopback 2>/dev/null || true
# NOTE: INJ heredoc is UNQUOTED — "\$SSH_PUBKEY" must be escaped or the outer
# shell word-splits the key and only "ssh-ed25519" lands in the file
# (live-observed: pubkey logins rejected with a one-word authorized_keys).
printf '%s\n' "\$SSH_PUBKEY" > /root/.ssh/authorized_keys
chmod 700 /root/.ssh && chmod 600 /root/.ssh/authorized_keys
grep -q '^Include /etc/ssh/sshd_config.d' /etc/ssh/sshd_config || printf '\nInclude /etc/ssh/sshd_config.d/*.conf\n' >> /etc/ssh/sshd_config

# Unlock root for PUBKEY auth: Alpine ships root:! (locked) in /etc/shadow;
# OpenSSH refuses pubkey auth for locked accounts as "invalid user".
sed -i 's/^root:!/root:*/' /etc/shadow
INJ
chroot "$MNT" /bin/sh -c "NODE_VERSION='$NODE_VERSION' GO_VERSION='$GO_VERSION' AGENT_VERSION='$AGENT_VERSION' PLUGIN_GIT_VERSION='$PLUGIN_GIT_VERSION' SSH_PUBKEY='$SSH_PUBKEY' sh /tmp/inject.sh"
rm -f "$MNT"/tmp/inject.sh
for d in proc sys dev; do umount "$MNT/$d" 2>/dev/null || true; done
echo "fs usage: $(df -h "$MNT" | tail -1 | awk '{print $3" used, "$4" free"}')"

echo "== finalize qcow2 =="
umount "$MNT" 2>/dev/null || umount -l "$MNT"
losetup -d "$LOOP" 2>/dev/null || losetup -D
qemu-img convert -c -f raw -O qcow2 "$RAW" "$OUT"
rm -f "$RAW"
echo "QCOW2: $OUT $(du -sh "$OUT" | cut -f1) compressed, ${DISK_GB}G virtual"
echo DONE
