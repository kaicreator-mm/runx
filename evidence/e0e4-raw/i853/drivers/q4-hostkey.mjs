// Q4: host-key sub-gate — extract worker A's host key from the AUTHENTICATED
// heartbeat channel (CP :18791, bearer + lease/epoch fenced, captured on the
// wire), pin it, verify StrictHostKeyChecking=yes SSH, compare with the
// worker's actual /etc/ssh key. Sanitize tokens before persisting evidence.
import { ev, cpCmd, loadState, saveState } from "./lib.mjs";

const { workerA } = loadState();
if (!workerA?.ip) throw new Error("workerA state missing");

const r = await cpCmd([
  "set -eu",
  "command -v tcpdump >/dev/null || { echo NO_TCPDUMP; exit 3; }",
  // heartbeat JSON is plain HTTP; pull the freshest worker_ssh_host_key report
  "strings -a /root/i853-cp18791.pcap | grep -a 'worker_ssh_host_key' | tail -3 > /tmp/hb-raw.txt || true",
  "wc -l < /tmp/hb-raw.txt",
  // pin: extract the ssh-ed25519 line reported in the heartbeat
  "grep -ao 'ssh-ed25519 [A-Za-z0-9+/=]\\{60,\\}' /tmp/hb-raw.txt | tail -1 > /root/i853-hostkey-a.pub || { echo NO_KEY_IN_CAPTURE; exit 4; }",
  "cut -c1-20 /root/i853-hostkey-a.pub",
  "printf '%s %s\\n' '" + workerA.ip + "' \"$(cat /root/i853-hostkey-a.pub)\" > /root/i853-kh-a",
  "chmod 600 /root/i853-kh-a",
  // strict pin login — TOFU off
  "ssh -i /root/i853-ssh -o UserKnownHostsFile=/root/i853-kh-a -o StrictHostKeyChecking=yes -o BatchMode=yes root@" + workerA.ip + ' \'echo PINNED_SSH_OK host=$(hostname) key=$(cut -d" " -f2 /etc/ssh/ssh_host_ed25519_key.pub | cut -c1-16)\'',
  // exact comparison: CP-channel key == worker actual key
  "ssh -i /root/i853-ssh -o UserKnownHostsFile=/root/i853-kh-a -o StrictHostKeyChecking=yes root@" + workerA.ip + ' cat /etc/ssh/ssh_host_ed25519_key.pub > /tmp/actual-a.pub',
  "A=$(awk '{print $1\" \"$2}' /root/i853-hostkey-a.pub); B=$(awk '{print $1\" \"$2}' /tmp/actual-a.pub)",
  '[ "$A" = "$B" ] && echo HOSTKEY_MATCH || { echo HOSTKEY_MISMATCH; exit 5; }',
  "sha256sum /tmp/actual-a.pub | cut -c1-16",
  // sanitized evidence: heartbeat line with tokens stripped
  "sed -E 's/[A-Za-z0-9_-]{32,}/<REDACTED>/g' /tmp/hb-raw.txt > /export/cell/i853-evidence/hostkey-heartbeat-a.sanitized.txt",
  "cp /root/i853-kh-a /export/cell/i853-evidence/known_hosts-a",
  "echo HOSTKEY_EVIDENCE_SAVED",
].join("\n"), 240);
console.log(r.out);
ev("hostkey-subgate", { exit: r.exit, out: r.out.split("\n").slice(0, 12) });
saveState({ ...loadState(), hostkeyADone: r.exit === 0 });
if (r.exit !== 0) process.exit(1);
