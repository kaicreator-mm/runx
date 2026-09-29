#!/bin/bash
# build-alpine-image.sh — build a MINIMAL Alpine custom image for ECF elastic
# woodpecker workers, bypassing the 20GB public-image floor: the imported image
# is ~2GB of data, declared as a 5GB disk → workers boot with a 5GB system
# disk (ESSD PL0 storage is a large share of spot-instance cost).
#
# Runs on a Ubuntu build VM with docker. Produces /build/ecf-alpine-builder.qcow2.
# Layout inside: alpine-base + linux-virt (BIOS/extlinux) + docker engine +
# woodpecker-agent (OpenRC host service) + pre-pulled step images
# (kaicreator/builder:1.0, plugin-git:2.10.1, alpine/node/python bases).
#
# Env: BUILDER_TAG, AGENT_VERSION, SSH_PUBKEY (break-glass key baked in).
set -euo pipefail

BUILDER_TAG="${BUILDER_TAG:-kaicreator/builder:1.0}"
AGENT_VERSION="${AGENT_VERSION:-v3.18.1}"
SSH_PUBKEY="${SSH_PUBKEY:-ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIKG9L5/74PI82uk5GOXxwU+zkW1ZIY2cbUFTefuWtpf8 kaicreator-mm}"
DISK_GB=5
ROOT=/build/rootfs
OUT=/build/ecf-alpine-builder.qcow2

echo "== host tools =="
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq ca-certificates curl gnupg parted e2fsprogs rsync >/dev/null
command -v docker >/dev/null 2>&1 || {
  install -m 0755 -d /etc/apt/keyrings
  curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
  chmod a+r /etc/apt/keyrings/docker.asc
  echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu $(. /etc/os-release && echo $VERSION_CODENAME) stable" > /etc/apt/sources.list.d/docker.list
  apt-get update -qq && apt-get install -y -qq docker-ce docker-ce-cli containerd.io qemu-utils >/dev/null
}
command -v qemu-img >/dev/null 2>&1 || apt-get install -y -qq qemu-utils >/dev/null
docker version --format 'docker {{.Server.Version}} ready' >/dev/null
systemctl start docker 2>/dev/null || true
qemu-img --version | head -1

echo "== build docker image that produces the rootfs =="
cat > /build/rootfs.Dockerfile <<'DOCKEREOF'
FROM alpine:3.21
ARG AGENT_VERSION
ARG SSH_PUBKEY
RUN apk add --no-cache alpine-base linux-virt openssh openrc docker docker-cli \
      containerd e2fsprogs curl ca-certificates tzdata iptables syslinux
# boot essentials + services
RUN rc-update add devfs sysinit && rc-update add dmesg sysinit || true \
 && rc-update add hwdrivers sysinit || true \
 && rc-update add hwclock boot || true \
 && rc-update add modules boot || true \
 && rc-update add sysctl boot || true \
 && rc-update add hostname boot || true \
 && rc-update add bootmisc boot || true \
 && rc-update add syslog boot || true \
 && rc-update add networking boot || true \
 && rc-update add sshd default \
 && rc-update add docker default \
 && rc-update add cgroups boot || true \
 && rc-update add acpid default || true
# tiny user-data runner (no cloud-init): fetch Aliyun metadata user-data and sh it
RUN mkdir -p /etc/init.d /etc/runlevels/default \
 && cat > /etc/init.d/ecf-userdata <<'RC'
#!/sbin/openrc-run
description="ECF: run Aliyun instance user-data once"
depend() { need net; after sshd docker; }
start() {
  mark=/var/run/ecf-userdata.done
  [ -e "$mark" ] && return 0
  ebegin "Fetching ECF user-data from metadata"
  ud=$(curl -fsS -m 30 http://100.100.100.200/latest/user-data) || { eend 1 "no user-data"; return 0; }
  printf '%s' "$ud" > /var/run/ecf-userdata.sh
  chmod +x /var/run/ecf-userdata.sh
  eend 0 && ebegin "Running user-data"
  /bin/sh /var/run/ecf-userdata.sh >/var/log/ecf-userdata.log 2>&1
  eend $? || true
  touch "$mark"
}
RC
RUN chmod +x /etc/init.d/ecf-userdata && rc-update add ecf-userdata default
# woodpecker agent binary + OpenRC service (env from /etc/ecf-agent/env)
RUN curl -fsSL "https://github.com/woodpecker-ci/woodpecker/releases/download/${AGENT_VERSION}/woodpecker-agent_linux_amd64.tar.gz" \
      | tar xz -C /usr/local/bin woodpecker-agent \
 && /usr/local/bin/woodpecker-agent --version \
 && cat > /etc/init.d/ecf-woodpecker-agent <<'RC'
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
RUN chmod +x /etc/init.d/ecf-woodpecker-agent && rc-update add ecf-woodpecker-agent default \
 && install -d -m 700 /etc/ecf-agent && touch /etc/ecf-agent/env
# sshd: root key auth only, break-glass port comes via user-data (sshd_config.d include)
RUN mkdir -p /root/.ssh /etc/ssh/sshd_config.d \
 && printf '%s\n' "$SSH_PUBKEY" > /root/.ssh/authorized_keys \
 && chmod 600 /root/.ssh/authorized_keys \
 && printf '\nInclude /etc/ssh/sshd_config.d/*.conf\n' >> /etc/ssh/sshd_config \
 && sed -i 's/^#\?PermitRootLogin.*/PermitRootLogin prohibit-password/' /etc/ssh/sshd_config
# fstab + console + machine-id placeholders
RUN printf '/dev/vda1 / ext4 defaults,noatime 0 1\n' > /etc/fstab \
 && printf 'ttyS0\n' > /etc/securetty \
 && printf '\nconsole=ttyS0,115200 console=tty0\n' >> /etc/update-extlinux.conf 2>/dev/null || true
# extlinux config (BIOS boot): generated at disk assembly, placeholder here
RUN mkdir -p /boot
DOCKEREOF

docker build -q -t ecf-rootfs-builder --build-arg AGENT_VERSION="$AGENT_VERSION" --build-arg SSH_PUBKEY="$SSH_PUBKEY" -f /build/rootfs.Dockerfile /build
docker rm -f ecf-rootfs >/dev/null 2>&1 || true
docker create --name ecf-rootfs ecf-rootfs-builder >/dev/null
rm -rf "$ROOT" && mkdir -p "$ROOT"
docker export ecf-rootfs | tar -x -C "$ROOT"
docker rm -f ecf-rootfs >/dev/null
echo "rootfs size: $(du -sh "$ROOT" | cut -f1)"

echo "== pre-pull step images into the rootfs docker store =="
# A second, temporary daemon with its data-root INSIDE the rootfs pulls the
# images; after shutdown the layers live in /var/lib/docker of the image.
# containerd-snapshotter MUST be off: the classic overlay2 graph stays inside
# --data-root and is the format the Alpine docker in the image reads
# (live-observed on docker 29: with the snapshotter the layers land in the
# system containerd's /var/lib/containerd instead).
mkdir -p "$ROOT/var/lib/docker"
systemctl stop docker.socket docker >/dev/null 2>&1 || true
sleep 1
DOCKERD_PID=""
cleanup() { [ -n "$DOCKERD_PID" ] && kill "$DOCKERD_PID" 2>/dev/null || true; }
trap cleanup EXIT
dockerd --data-root="$ROOT/var/lib/docker" --exec-root=/tmp/build-exec \
  --feature containerd-snapshotter=false \
  -p /tmp/build.pid -H unix:///tmp/build.sock --iptables=false >/tmp/dockerd-build.log 2>&1 &
DOCKERD_PID=$!
for i in $(seq 1 30); do docker -H unix:///tmp/build.sock info >/dev/null 2>&1 && break; sleep 1; done
docker -H unix:///tmp/build.sock info >/dev/null || { tail -5 /tmp/dockerd-build.log; exit 1; }
docker -H unix:///tmp/build.sock pull -q "woodpeckerci/plugin-git:2.10.1"
docker -H unix:///tmp/build.sock pull -q alpine:3.21
docker -H unix:///tmp/build.sock pull -q node:24-alpine
docker -H unix:///tmp/build.sock pull -q python:3.12-alpine
# builder image: built by the TEMP daemon (the main daemon is stopped here)
cat > /build/builder.Dockerfile <<'BEOF'
FROM node:24-alpine
RUN apk add --no-cache git go python3 py3-pip make g++ musl-dev bash curl openssh-client tar xz
RUN corepack enable pnpm
WORKDIR /workspace
BEOF
docker -H unix:///tmp/build.sock build -q -t "$BUILDER_TAG" -f /build/builder.Dockerfile /build
docker -H unix:///tmp/build.sock run --rm "$BUILDER_TAG" sh -c 'node -v && go version && python3 -V && git --version && echo BUILDER-SELFTEST-OK'
kill "$DOCKERD_PID"; DOCKERD_PID=""
sleep 2
systemctl start docker.socket docker >/dev/null 2>&1 || true
echo "rootfs with docker store: $(du -sh "$ROOT" | cut -f1)"

echo "== assemble the 5GB disk image =="
RAW=/build/disk.raw
rm -f "$RAW" "$OUT"
truncate -s "${DISK_GB}G" "$RAW"
parted -s "$RAW" -- mklabel msdos mkpart primary ext4 1MiB 100% set 1 boot on
LOOP=$(losetup -f --show -P "$RAW")
trap 'cleanup; losetup -d "$LOOP" 2>/dev/null || true' EXIT
mkfs.ext4 -F -q -E lazy_itable_init=0,lazy_journal_init=0 -L root "${LOOP}p1"
MNT=/build/mnt && rm -rf "$MNT" && mkdir -p "$MNT"
mount "${LOOP}p1" "$MNT"
rsync -a --numeric-ids "$ROOT"/ "$MNT"/
# Boot: syslinux/extlinux installed FROM INSIDE the rootfs via chroot (Ubuntu
# 24.04 has no extlinux host package; a GRUB attempt stalled after core.img —
# live console-observed). extlinux must run against the mounted target fs.
mkdir -p "$MNT"/boot
cat > "$MNT"/boot/extlinux.conf <<'EXEOF'
SERIAL 0 115200
DEFAULT virt
PROMPT 0
TIMEOUT 10
LABEL virt
  KERNEL /boot/vmlinuz-virt
  INITRD /boot/initramfs-virt
  APPEND root=/dev/vda1 rootfstype=ext4 console=ttyS0,115200 console=tty0 quiet
EXEOF
for d in dev proc sys; do mount --bind /$d "$MNT/$d"; done
chroot "$MNT" /bin/sh -c '/usr/sbin/extlinux --install /boot 2>/dev/null || /usr/bin/extlinux --install /boot'
for d in dev proc sys; do umount "$MNT/$d"; done
dd if="$MNT"/usr/share/syslinux/mbr.bin of="$LOOP" bs=440 count=1 conv=notrunc
umount "$MNT"
losetup -d "$LOOP"
trap cleanup EXIT
qemu-img convert -c -f raw -O qcow2 "$RAW" "$OUT"
rm -f "$RAW"
echo "QCOW2: $OUT ($(du -sh "$OUT" | cut -f1) compressed; ${DISK_GB}GB virtual)"
echo "DONE"
