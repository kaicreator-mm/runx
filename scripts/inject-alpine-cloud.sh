#!/bin/bash
# inject-alpine-cloud.sh — build the minimal ECF worker image ON TOP of the
# official Alpine cloud image (boot layer is battle-tested; homemade extlinux
# and GRUB attempts both stalled on the serial console — live-observed).
# Official nocloud BIOS+cloudinit qcow2 + docker + woodpecker-agent (openrc)
# + pre-pulled step images → 5GB qcow2.
set -euo pipefail

AGENT_VERSION="${AGENT_VERSION:-v3.18.1}"
BUILDER_TAG="${BUILDER_TAG:-kaicreator/builder:1.0}"
SSH_PUBKEY="${SSH_PUBKEY:-ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIKG9L5/74PI82uk5GOXxwU+zkW1ZIY2cbUFTefuWtpf8 kaicreator-mm}"
DISK_GB=5
BASE=/build/alpine-base.qcow2
RAW=/build/disk.raw
OUT=/build/ecf-alpine-builder.qcow2

cd /build
# Defensive cleanup from previous runs (stale binds / loops brick the script).
for m in /build/mnt/proc /build/mnt/sys /build/mnt/dev /build/mnt; do umount -l "$m" 2>/dev/null || true; done
losetup -D 2>/dev/null || true
modprobe loop 2>/dev/null || true
ls /dev/loop0 >/dev/null 2>&1 || { mknod /dev/loop-control c 10 237 2>/dev/null || true; for i in 0 1 2 3; do mknod /dev/loop$i b 7 $i 2>/dev/null || true; done; }
rm -rf /build/mnt
if [ ! -f "$BASE" ]; then
  curl -fsSL -o "$BASE" "https://dl-cdn.alpinelinux.org/alpine/v3.21/releases/cloud/nocloud_alpine-3.21.0-x86_64-bios-cloudinit-r0.qcow2"
fi
qemu-img info "$BASE" | grep -E "virtual size|disk size"

echo "== expand to ${DISK_GB}G raw =="
for m in /build/mnt/proc /build/mnt/sys /build/mnt/dev /build/mnt; do umount -l "$m" 2>/dev/null || true; done
losetup -D 2>/dev/null || true
rm -f "$RAW" "$OUT"
qemu-img convert -f qcow2 -O raw "$BASE" "$RAW"
truncate -s "${DISK_GB}G" "$RAW"
# Layout auto-detect: the BIOS variant has one ext4 partition starting at
# LBA 0 (kernel refuses to parse; mount the whole disk at offset 0), the UEFI
# variant is standard GPT (ESP + root; losetup -P exposes loopXp2).
PARTS=$(losetup -f --show -P "$RAW")
PART=$(ls "${PARTS}"p* 2>/dev/null | tail -1 || true)
if [ -n "$PART" ] && [ -b "$PART" ]; then
  LOOP="${PARTS}"
  # After truncate the GPT backup header still sits at the OLD disk end —
  # move it first or parted resizepart fails silently and the fs stays 212MB
  # (live-observed: "No space left on device" during injection).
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

echo "== inject packages via chroot =="
cp /etc/resolv.conf "$MNT"/etc/resolv.conf
for d in dev proc sys; do mount --bind /$d "$MNT/$d"; done
mount -t proc proc "$MNT/proc" 2>/dev/null || true
chroot "$MNT" apk update >/dev/null
cat > "$MNT"/tmp/inject.sh <<'INJ'
set -e
# syslinux trigger errors inside the chroot (Root device not specified) exit non-zero
# although install succeeded; UEFI boots via GRUB-EFI anyway. Tolerate.
apk add --no-cache docker docker-cli containerd openrc openssh e2fsprogs curl ca-certificates syslinux || true
rc-update add docker default 2>/dev/null || true
rc-update add sshd default 2>/dev/null || true
mkdir -p /etc/ecf-agent /root/.ssh /etc/ssh/sshd_config.d
curl -fsSL "https://github.com/woodpecker-ci/woodpecker/releases/download/${AGENT_VERSION}/woodpecker-agent_linux_amd64.tar.gz" | tar xz -C /usr/local/bin woodpecker-agent
/usr/local/bin/woodpecker-agent --version
cat > /etc/init.d/ecf-woodpecker-agent <<'RC'
#!/sbin/openrc-run
description="ECF woodpecker agent (host) — steps via docker"
command="/usr/local/bin/woodpecker-agent"
command_background="yes"
pidfile="/run/ecf-woodpecker-agent.pid"
output_log="/var/log/ecf-agent.log"
error_log="/var/log/ecf-agent.log"
depend() { need net docker; }
start_pre() {
  [ -f /etc/ecf-agent/env ] || touch /etc/ecf-agent/env
  set -a; . /etc/ecf-agent/env; set +a
}
RC
chmod +x /etc/init.d/ecf-woodpecker-agent
rc-update add ecf-woodpecker-agent default
# user-data runner fallback (cloud-init on nocloud may or may not fire)
cat > /etc/init.d/ecf-userdata <<'RC'
#!/sbin/openrc-run
description="ECF: run Aliyun instance user-data once"
depend() { need net; after sshd docker; }
start() {
  mark=/var/run/ecf-userdata.done
  [ -e "$mark" ] && return 0
  ebegin "Fetching ECF user-data"
  ud=$(curl -fsS -m 30 http://100.100.100.200/latest/user-data) || { eend 1 "no user-data"; return 0; }
  printf '%s' "$ud" > /var/run/ecf-userdata.sh && chmod +x /var/run/ecf-userdata.sh
  eend 0 && ebegin "Running user-data"
  /bin/sh /var/run/ecf-userdata.sh >/var/log/ecf-userdata.log 2>&1
  eend $? || true
  touch "$mark"
}
RC
chmod +x /etc/init.d/ecf-userdata
rc-update add ecf-userdata default
printf '%s\n' "$SSH_PUBKEY" > /root/.ssh/authorized_keys
chmod 600 /root/.ssh/authorized_keys
grep -q '^Include /etc/ssh/sshd_config.d' /etc/ssh/sshd_config || printf '\nInclude /etc/ssh/sshd_config.d/*.conf\n' >> /etc/ssh/sshd_config
INJ
chroot "$MNT" /bin/sh -c "AGENT_VERSION='$AGENT_VERSION' SSH_PUBKEY='$SSH_PUBKEY' sh /tmp/inject.sh"
rm -f "$MNT"/tmp/inject.sh
for d in proc sys dev; do umount "$MNT/$d" 2>/dev/null || true; done

echo "== pre-pull step images (classic overlay2 into the target fs) =="
mkdir -p "$MNT"/var/lib/docker
systemctl stop docker.socket docker >/dev/null 2>&1 || true
sleep 1
dockerd --data-root="$MNT/var/lib/docker" --exec-root=/tmp/inj-exec \
  --feature containerd-snapshotter=false \
  -p /tmp/inj.pid -H unix:///tmp/inj.sock --iptables=false >/tmp/dockerd-inject.log 2>&1 &
DPID=$!
for i in $(seq 1 30); do docker -H unix:///tmp/inj.sock info >/dev/null 2>&1 && break; sleep 1; done
docker -H unix:///tmp/inj.sock info >/dev/null || { tail -5 /tmp/dockerd-inject.log; exit 1; }
for img in woodpeckerci/plugin-git:2.10.1 alpine:3.21 node:24-alpine python:3.12-alpine; do
  docker -H unix:///tmp/inj.sock pull -q "$img"
done
cat > /build/builder.Dockerfile <<'BEOF'
FROM node:24-alpine
RUN apk add --no-cache git go python3 py3-pip make g++ musl-dev bash curl openssh-client tar xz
RUN corepack enable pnpm
WORKDIR /workspace
BEOF
docker -H unix:///tmp/inj.sock build -q -t "$BUILDER_TAG" -f /build/builder.Dockerfile /build
docker -H unix:///tmp/inj.sock run --rm "$BUILDER_TAG" sh -c 'node -v && go version && python3 -V && git --version && echo BUILDER-SELFTEST-OK'
kill "$DPID"; sleep 2
systemctl start docker.socket docker >/dev/null 2>&1 || true
echo "fs usage: $(df -h "$MNT" | tail -1 | awk '{print $3" used, "$4" free"}')"

echo "== finalize qcow2 =="
umount "$MOUNT_DEV" 2>/dev/null || umount "$MNT"
losetup -d "$LOOP" 2>/dev/null || losetup -D
qemu-img convert -c -f raw -O qcow2 "$RAW" "$OUT"
rm -f "$RAW"
echo "QCOW2: $OUT $(du -sh "$OUT" | cut -f1) compressed, ${DISK_GB}G virtual"
echo DONE
