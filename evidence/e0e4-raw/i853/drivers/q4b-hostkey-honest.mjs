// Q4b: host-key sub-gate — HONEST outcome.
// (1) Wire evidence of the authenticated agent channel (Bearer epoch-fenced
//     HMAC token) captured on the CP port.
// (2) PROOF the deployed zcode-llm-agent heartbeat carries NO
//     worker_ssh_host_key (product gap: agent-boot.ts handler template has no
//     host-key report; only node-agent main composes the M05 reader) —
//     CP-pinned host-key route is NOT wired for this lane at fb3f51c0.
// (3) Operational SSH trust = ssh-keyscan over the Cell private network +
//     strict pin + equality check against the worker's actual key. This is
//     explicitly NOT the CP trust channel and is labeled as such.
import { ev, cpCmd, loadState, saveState } from "./lib.mjs";

const { workerA } = loadState();
if (!workerA?.ip) throw new Error("workerA state missing");
const W = workerA.ip;

const r = await cpCmd([
  "set -eu",
  // (1) authenticated-channel wire evidence, sanitized
  "strings -a /root/i853-cp18791.pcap | grep -a 'agent_id' | tail -2 > /tmp/hb-a-raw.txt || true",
  "strings -a /root/i853-cp18791.pcap | grep -a 'Authorization: Bearer' | tail -1 >> /tmp/hb-a-raw.txt || true",
  // (2) absence proof in the deployed lane
  "HK=$(strings -a /root/i853-cp18791.pcap | grep -ac 'worker_ssh_host_key' || true); echo WIRE_HOSTKEY_FIELDS=$HK",
  "HG=$(grep -rc 'worker_ssh_host_key' /export/cell/agent-boot/handlers/ 2>/dev/null | awk -F: '{s+=$2} END {print s+0}'); echo HANDLER_HOSTKEY_REFS=$HG",
  "sed -E 's/(Bearer )[A-Za-z0-9._:-]+/\\1<REDACTED>/g; s/[A-Za-z0-9_-]{32,}/<REDACTED>/g' /tmp/hb-a-raw.txt > /export/cell/i853-evidence/hostkey-channel-a.sanitized.txt",
  "cat /export/cell/i853-evidence/hostkey-channel-a.sanitized.txt",
  // (3) operational trust: keyscan from the Cell private network, pin, verify
  `ssh-keyscan -T 8 -t ed25519 ${W} 2>/dev/null | awk '{print $1\" \"$2\" \"$3}' | tail -1 > /root/i853-hostkey-a.pub`,
  "[ -s /root/i853-hostkey-a.pub ] || { echo KEYSCAN_EMPTY; exit 4; }",
  `cp /root/i853-hostkey-a.pub /root/i853-kh-a; chmod 600 /root/i853-kh-a`,
  `ssh -i /root/i853-ssh -o UserKnownHostsFile=/root/i853-kh-a -o StrictHostKeyChecking=yes -o BatchMode=yes root@${W} 'echo SCANPINNED_SSH_OK host=$(hostname)'`,
  `ssh -i /root/i853-ssh -o UserKnownHostsFile=/root/i853-kh-a -o StrictHostKeyChecking=yes root@${W} 'cat /etc/ssh/ssh_host_ed25519_key.pub' | awk '{print $1\" \"$2}' > /tmp/actual-a.key`,
  `A=$(awk '{print $1\" \"$2}' /root/i853-hostkey-a.pub); B=$(awk '{print $1\" \"$2}' /tmp/actual-a.key); [ "$A" = "$B" ] && echo SCAN_KEY_EQ_ACTUAL || { echo SCAN_KEY_MISMATCH; exit 5; }`,
  "sha256sum /tmp/actual-a.key | cut -c1-16",
  "cp /root/i853-kh-a /export/cell/i853-evidence/known_hosts-a.keyscan",
  "echo SUBGATE_RECORDED",
].join("\n"), 240);
console.log(r.out);
ev("hostkey-subgate-honest", { exit: r.exit });
saveState({ ...loadState(), hostkeyADone: r.exit === 0 });
if (r.exit !== 0) process.exit(1);
