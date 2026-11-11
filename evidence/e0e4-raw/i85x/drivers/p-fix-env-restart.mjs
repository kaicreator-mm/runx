// probe: canonicalize the env SSH public keys (strip trailing comment), restart serve.
// Rationale: the bridge identity normalizes host keys to "type base64" while the
// facade-side identity equality compares the RAW env string — a trailing comment
// (e.g. "root@cellcp") makes the strict identity check always mismatch.
import { cpCmd, ev } from "./lib.mjs";
const r = await cpCmd([
  "set -eu",
  "cp /root/i85x.env /root/i85x.env.pre-canonical",
  "sed -i 's/^\\(ECF_SSH_GATEWAY_HOST_PUBLIC_KEY=ssh-ed25519 [A-Za-z0-9+\\/]\\{1,\\}\\).*/\\1/' /root/i85x.env",
  "sed -i 's/^\\(ECF_SSH_CLIENT_GATEWAY_PUBLIC_KEY=ssh-ed25519 [A-Za-z0-9+\\/]\\{1,\\}\\).*/\\1/' /root/i85x.env",
  "grep -c ' root@cellcp' /root/i85x.env || echo NO_COMMENTS_LEFT",
  "chmod 600 /root/i85x.env",
  "systemctl restart i85x-serve",
  "INV=$(systemctl show -p InvocationID --value i85x-serve)",
  "for i in $(seq 1 30); do",
  '  J=$(journalctl -u i85x-serve _SYSTEMD_INVOCATION_ID=$INV --no-pager 2>/dev/null | tail -n 60)',
  '  echo "$J" | grep -q "ssh gateway: dedicated session admission open" && break',
  '  systemctl is-active --quiet i85x-serve || { echo SERVE_DIED; exit 5; }',
  "  sleep 3",
  "done",
  'journalctl -u i85x-serve _SYSTEMD_INVOCATION_ID=$INV --no-pager | grep -E "ssh gateway|worker_ssh_info" | tail -3',
  "rm -f /root/i85x.env.pre-canonical",
  "echo ENV_CANONICALIZED",
].join("\n"), 240);
console.log("EXIT", r.exit);
console.log(r.out.split("\n").slice(-8).join("\n"));
ev("serve-env-canonical-restart", { exit: r.exit });
if (r.exit !== 0) process.exit(1);
console.log("ENVFIX_OK");
