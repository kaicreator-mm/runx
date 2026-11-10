// A→B resume leg, step 1: snapshot worker A's zcode session state (NO secrets)
// onto the Cell NFS; release A; create worker B.
const { cpCmd } = await import("file:///C:/xDev/kAiCreator/_tmp/i637-e3/aliyun.mjs");

const snap = [
  "set -eu",
  "ssh -i /root/i847-ssh -o StrictHostKeyChecking=no root@172.30.0.193 \"\"",
  "  set -eu",
  "  cd /root",
  "  tar czf /cell/agent-state/snapA.tar.gz --exclude='*provider_config*' .zcode run",
  "  ls -la /cell/agent-state/snapA.tar.gz",
  '  "',
  "ls -la /export/cell/agent-state/snapA.tar.gz",
  "sha256sum /export/cell/agent-state/snapA.tar.gz | cut -c1-24",
].join("\n").replace('""\n', "'\n").replace('  "', "'");

const r = await cpCmd(`ssh -i /root/i847-ssh -o StrictHostKeyChecking=no root@172.30.0.193 'set -eu; cd /root; tar czf /cell/agent-state/snapA.tar.gz --exclude="*provider_config*" .zcode run; echo SNAP_OK' && ls -la /export/cell/agent-state/snapA.tar.gz && sha256sum /export/cell/agent-state/snapA.tar.gz | cut -c1-24`, 120);
console.log("EXIT", r.exit);
console.log(r.out);
