#!/bin/bash
# Resume the #847 P1-A build from the GATE section (root.qcow2 already
# installed): explicit-path gate probes (the WSL PATH leaks Windows node
# paths through libguestfs env forwarding), then entry/hygiene/compress.
set -euo pipefail
cd /root/i847-build
unset http_proxy https_proxy HTTP_PROXY HTTPS_PROXY all_proxy ALL_PROXY
export no_proxy='*' NO_PROXY='*'

echo "GATE chroot probes (explicit paths; the appliance shell has no HOME — the CLI needs one)"
virt-customize --format qcow2 -a root.qcow2 \
  --run-command 'export HOME=/root; /usr/local/bin/node --version' \
  --run-command 'export HOME=/root; /usr/local/bin/zcode --version' \
  --run-command 'readlink -f /opt/ZCode/resources/glm/provider/zcode-builtin.json' \
  --run-command 'test -x /usr/local/bin/zcode' \
  2>&1 | tee gate-probe.log
grep -q "Finishing off" gate-probe.log
echo "CHECKPOINT gates-passed"

echo "STEP5 agent-entry-install"
virt-customize --no-network --format qcow2 -a root.qcow2 \
  --mkdir /usr/local/lib/ecf \
  --upload agent-entry.sh:/usr/local/lib/ecf/agent-entry.sh \
  --upload manifest-check.mjs:/usr/local/lib/ecf/manifest-check.mjs \
  --upload manifest-kind.mjs:/usr/local/lib/ecf/manifest-kind.mjs \
  --upload ecf-agent-entry.service:/etc/systemd/system/ecf-agent-entry.service \
  --run-command 'chmod 0755 /usr/local/lib/ecf/agent-entry.sh /usr/local/lib/ecf/manifest-check.mjs /usr/local/lib/ecf/manifest-kind.mjs' \
  --run-command 'systemctl enable ecf-agent-entry.service' \
  --run-command 'ln -sf /usr/local/bin/node /usr/bin/node'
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
echo "RESULT $(cat out.qcow2.sha256)"
