#!/bin/bash
# #847 P1-A image build driver — the recipe's exact plan steps, executed
# against the collected artifacts in /root/i847-build (WSL). Every step has
# a CHECKPOINT echo; the log is the evidence stream.
set -euo pipefail
cd /root/i847-build

echo "CHECKPOINT start $(date -u +%Y-%m-%dT%H:%M:%SZ)"
# WSL proxy env (127.0.0.1:10808) would be forwarded into the appliance by
# libguestfs and break guest apt (nothing listens on the appliance loopback).
# archive.ubuntu.com is directly reachable from this host — strip proxies.
unset http_proxy https_proxy HTTP_PROXY HTTPS_PROXY all_proxy ALL_PROXY
export no_proxy='*' NO_PROXY='*'
echo "STEP1 fetch-base: verify sha256 + gpg (already fetched)"
echo "406630c08b5e545fcc7209854b129d47e3af822db128c9f19336593b5a2d3fe0  ubuntu-base.img" | sha256sum -c -
grep -E '[ *]ubuntu-24.04-minimal-cloudimg-amd64.img$' SHA256SUMS
gpg --no-default-keyring --keyring ./ubuntu-key.gpg --verify SHA256SUMS.gpg SHA256SUMS 2>&1 | grep -c "Good signature"
echo "CHECKPOINT base-verified"

echo "STEP2 fetch-node: verify"
echo "fd8e59d5a511510f6a298afb548f18c7d2b1be404d8b4a27d94fbe49f56cb2d6  node-v24.21.0-linux-x64.tar.xz" | sha256sum -c -
echo "CHECKPOINT node-verified"

echo "STEP3 fetch-zcode: verify"
echo "128132b195977fd0a8c8a6c295cf42fe159222d7a5c5efefd8b5f00ef88ab8b6  ZCode-3.16.3-linux-x64.deb" | sha256sum -c -
echo "CHECKPOINT zcode-verified"

echo "STEP4 build-rootfs"
cp ubuntu-base.img root.qcow2
test -f root.qcow2 && test ! -L root.qcow2
customize_rootfs() {
  virt-customize --format qcow2 -a root.qcow2 \
    --mkdir /root/pkg \
    --upload ZCode-3.16.3-linux-x64.deb:/root/pkg/ZCode.deb \
    --upload node-v24.21.0-linux-x64.tar.xz:/root/pkg/node.tar.xz \
    --run-command 'export DEBIAN_FRONTEND=noninteractive; (apt-get update -o Acquire::Retries=8 -o Acquire::http::Timeout=45 -o Acquire::https::Timeout=45 && apt-get install -y --no-install-recommends -o Acquire::Retries=8 /root/pkg/ZCode.deb libasound2t64 nfs-common curl openssh-server xz-utils) > /root/pkg/apt.log 2>&1; rc=$?; tail -30 /root/pkg/apt.log; exit $rc' \
    --run-command 'tar -C /usr/local -xJf /root/pkg/node.tar.xz --strip-components=1' \
    --run-command 'mkdir -p /opt/ZCode/resources/glm/provider && ln -sf ../../config/provider/zcode-builtin.json /opt/ZCode/resources/glm/provider/zcode-builtin.json' \
    --run-command $'printf \'#!/bin/sh\nexec /usr/local/bin/node /opt/ZCode/resources/glm/zcode.cjs "$@"\n\' > /usr/local/bin/zcode && chmod 0755 /usr/local/bin/zcode' \
    --run-command 'systemctl enable ssh' \
    --run-command 'rm -rf /root/pkg'
}
attempt=0
until customize_rootfs; do
  attempt=$((attempt + 1))
  if [ "$attempt" -ge 3 ]; then
    echo "FATAL STEP4 failed after retries — last guest apt tail follows"
    virt-cat --format qcow2 -a root.qcow2 /root/pkg/apt.log 2>/dev/null | tail -30 || true
    exit 1
  fi
  echo "RETRY STEP4 (attempt $attempt failed; fresh base copy)"
  cp ubuntu-base.img root.qcow2
done
echo "CHECKPOINT rootfs-installed"

echo "GATE chroot probes (the recipe's build-rootfs gate)"
virt-customize --format qcow2 -a root.qcow2 \
  --run-command 'node --version' \
  --run-command 'timeout 15 zcode --version' \
  --run-command 'readlink -f /opt/ZCode/resources/glm/provider/zcode-builtin.json' \
  --run-command 'test -x /usr/local/bin/zcode' \
  2>&1 | tee gate-probe.log
grep -q "v24.21.0" gate-probe.log
grep -q "0.17.0" gate-probe.log
echo "CHECKPOINT gates-passed"

echo "STEP5 agent-entry-install"
virt-customize --no-network --format qcow2 -a root.qcow2 \
  --mkdir /usr/local/lib/ecf \
  --upload agent-entry.sh:/usr/local/lib/ecf/agent-entry.sh \
  --upload manifest-check.mjs:/usr/local/lib/ecf/manifest-check.mjs \
  --upload manifest-kind.mjs:/usr/local/lib/ecf/manifest-kind.mjs \
  --upload ecf-agent-entry.service:/etc/systemd/system/ecf-agent-entry.service \
  --run-command 'chmod 0755 /usr/local/lib/ecf/agent-entry.sh /usr/local/lib/ecf/manifest-check.mjs /usr/local/lib/ecf/manifest-kind.mjs' \
  --run-command 'systemctl enable ecf-agent-entry.service'
echo "CHECKPOINT entry-baked"

echo "STEP6 secret-hygiene"
virt-customize --no-network --format qcow2 -a root.qcow2 \
  --run-command ': > /etc/machine-id' \
  --run-command 'rm -f /etc/ssh/ssh_host_*' \
  --run-command 'rm -rf /root/.ssh /home/*/.ssh' \
  --run-command 'find / -xdev -name authorized_keys -delete' \
  --run-command 'rm -rf /var/log/* /tmp/*'
echo "CHECKPOINT hygiene-done"

echo "STEP7 compress"
qemu-img convert -c -O qcow2 root.qcow2 out.qcow2
qemu-img info out.qcow2
sha256sum out.qcow2 | tee out.qcow2.sha256
echo "CHECKPOINT done $(date -u +%Y-%m-%dT%H:%M:%SZ)"
echo "RESULT out.qcow2 sha256: $(cat out.qcow2.sha256)"
