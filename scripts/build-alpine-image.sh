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
# Env: BUILDER_TAG, AGENT_VERSION. No shared SSH public key is ever baked
# into the image (M05 SUPPORT-M05-SSH): the per-worker management key arrives
# only through the strict bootstrap-v1 JSON user-data envelope, and sshd host
# keys are generated at first runtime boot — never in the image.
set -euo pipefail

BUILDER_TAG="${BUILDER_TAG:-kaicreator/builder:1.0}"
AGENT_VERSION="${AGENT_VERSION:-v3.18.1}"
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
RUN apk add --no-cache alpine-base linux-virt openssh openrc docker docker-cli \
      containerd e2fsprogs curl ca-certificates tzdata iptables syslinux jq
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
# user-data dispatcher (no cloud-init): fetch Aliyun metadata user-data and
# dispatch STRICTLY (M05 SUPPORT-M05-SSH):
#  - a payload starting with '{' is the bootstrap-v1 JSON envelope — parsed
#    with jq, installing ONLY the per-worker authorized key and applying
#    ssh.port; anything malformed is refused, never shell-executed;
#  - anything else is the legacy §14 woodpecker shell contract (preserved).
# Shared key material is NEVER baked in; sshd host keys are runtime-generated.
RUN mkdir -p /etc/init.d /etc/runlevels/default /usr/local/sbin \
 && cat > /usr/local/sbin/ecf-bootstrap-userdata <<'BOOT'
#!/bin/sh
# Strict user-data dispatcher. Lane JSON: bootstrap-v1 envelope only. Lane
# shell: legacy woodpecker user-data (explicitly supported image contract).
set -eu
RAW="$1"
[ -s "$RAW" ] || { echo "ecf-bootstrap: empty user-data" >&2; exit 0; }
first=$(tr -d '[:space:]' < "$RAW" | head -c1 || true)
if [ "$first" = "{" ]; then
  jq -ce 'select(.ecf == "bootstrap-v1")' "$RAW" >/dev/null || {
    echo "ecf-bootstrap: refusing JSON user-data that is not a bootstrap-v1 envelope" >&2; exit 1; }
  # Strict bootstrap-v1 envelope contract (R6 P2): every REQUIRED field must
  # be present with its exact type — lease_id non-empty string, epoch number,
  # agent_token string-or-null, ssh object with a numeric port; an
  # authorized_key, when present, must be a string. A missing or wrong-typed
  # required field refuses the WHOLE envelope (fail closed) — never a partial
  # bootstrap built from silent fallbacks.
  jq -ce 'select(.lease_id | type == "string" and length > 0)
          | select(.epoch | type == "number")
          | select(.agent_token | type == "string" or type == "null")
          | select(.ssh | type == "object")
          | select(.ssh.port | type == "number")
          | select((.ssh.authorized_key == null) or (.ssh.authorized_key | type == "string"))' "$RAW" >/dev/null || {
    echo "ecf-bootstrap: refusing bootstrap-v1 envelope with missing or wrong-typed required fields" >&2; exit 1; }
  lease=$(jq -er '.lease_id' "$RAW")
  key=$(jq -er '.ssh.authorized_key // ""' "$RAW")
  port=$(jq -er '.ssh.port' "$RAW")
  echo "ecf-bootstrap: bootstrap-v1 envelope lease=$lease"
  if [ "$(printf '%s' "$key" | wc -l)" -gt 0 ]; then
    echo "ecf-bootstrap: refusing multi-line authorized key" >&2; exit 1
  fi
  umask 077
  install -d -m 700 /root/.ssh
  if [ -n "$key" ]; then
    printf '%s' "$key" | grep -Eq '^ssh-ed25519 [A-Za-z0-9+/]{68}$' || {
      echo "ecf-bootstrap: refusing authorized key that is not a strict single-line ssh-ed25519 public key" >&2
      exit 1; }
    printf '%s\n' "$key" > /root/.ssh/authorized_keys
  else
    # No admission key in the envelope: the management account admits nobody.
    : > /root/.ssh/authorized_keys
  fi
  chmod 600 /root/.ssh/authorized_keys
  # Runtime host-key generation — idempotent, never baked into the image.
  rm -f /etc/ssh/ssh_host_*_key /etc/ssh/ssh_host_*_key.pub 2>/dev/null || true
  ssh-keygen -A >/dev/null
  if [ -n "$port" ]; then
    case "$port" in
      *[!0-9]*) echo "ecf-bootstrap: refusing non-numeric ssh port" >&2; exit 1 ;;
    esac
    if [ "$port" -lt 1 ] || [ "$port" -gt 65535 ]; then
      echo "ecf-bootstrap: refusing out-of-range ssh port" >&2; exit 1
    fi
    if [ "$port" -ne 22 ]; then
      install -d -m 755 /etc/ssh/sshd_config.d
      printf 'Port %s\n' "$port" > /etc/ssh/sshd_config.d/ecf-ssh-port.conf
    fi
  fi
  rc-service sshd restart >/dev/null 2>&1 || true
  echo "ecf-bootstrap: bootstrap-v1 applied (per-worker key only)"
  exit 0
fi
echo "ecf-bootstrap: legacy shell user-data (woodpecker contract)"
chmod +x "$RAW"
/bin/sh "$RAW"
BOOT
RUN chmod +x /usr/local/sbin/ecf-bootstrap-userdata \
 && cat > /etc/init.d/ecf-userdata <<'RC'
#!/sbin/openrc-run
description="ECF: dispatch Aliyun instance user-data (strict bootstrap-v1 / legacy shell)"
depend() { need net; after sshd docker; }
start() {
  mark=/var/run/ecf-userdata.done
  [ -e "$mark" ] && return 0
  ebegin "Fetching ECF user-data from metadata"
  ud=$(curl -fsS -m 30 http://100.100.100.200/latest/user-data) || { eend 1 "no user-data"; return 0; }
  printf '%s' "$ud" > /var/run/ecf-userdata.raw
  eend 0 && ebegin "Dispatching user-data"
  if /usr/local/sbin/ecf-bootstrap-userdata /var/run/ecf-userdata.raw >/var/log/ecf-userdata.log 2>&1; then
    # R6 P2: the completion marker is written ONLY after the dispatcher
    # succeeded — a failed dispatch leaves no marker and stays retryable on
    # the next service start (never remembered as done on failure).
    touch "$mark"
    eend 0
  else
    eend 1 "user-data dispatch failed (no completion marker; retried on next start)"
  fi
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
# sshd: root key auth only. NO shared login key is baked into the image (M05):
# authorized_keys starts EMPTY and admits only the per-worker key installed by
# the strict bootstrap-v1 runner (or the legacy woodpecker shell contract).
# The sshd_config.d include carries any user-data ssh.port at runtime.
RUN mkdir -p /root/.ssh /etc/ssh/sshd_config.d \
 && : > /root/.ssh/authorized_keys \
 && chmod 700 /root/.ssh && chmod 600 /root/.ssh/authorized_keys \
 && printf '\nInclude /etc/ssh/sshd_config.d/*.conf\n' >> /etc/ssh/sshd_config \
 && sed -i 's/^#\?PermitRootLogin.*/PermitRootLogin prohibit-password/' /etc/ssh/sshd_config \
 && rm -f /etc/ssh/ssh_host_*_key /etc/ssh/ssh_host_*_key.pub 2>/dev/null || true
# fstab + console + machine-id placeholders
RUN printf '/dev/vda1 / ext4 defaults,noatime 0 1\n' > /etc/fstab \
 && printf 'ttyS0\n' > /etc/securetty \
 && printf '\nconsole=ttyS0,115200 console=tty0\n' >> /etc/update-extlinux.conf 2>/dev/null || true
# extlinux config (BIOS boot): generated at disk assembly, placeholder here
RUN mkdir -p /boot
DOCKEREOF

docker build -q -t ecf-rootfs-builder --build-arg AGENT_VERSION="$AGENT_VERSION" -f /build/rootfs.Dockerfile /build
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
