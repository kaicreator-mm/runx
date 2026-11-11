// probe: ship updated serve-trusted.mjs in place (NO redeploy / NO db wipe) and restart
import { readFileSync } from "node:fs";
import { cpCmd, ev, loadState } from "./lib.mjs";
const wrapper = readFileSync("C:/xDev/kAiCreator/_tmp/i85x-hk/serve-trusted.mjs", "utf8");
const r = await cpCmd([
  "set -eu",
  `cat > /opt/runx85x/serve-trusted.mjs <<'WRAP'\n${wrapper}\nWRAP`,
  "systemctl restart i85x-serve",
  "INV=$(systemctl show -p InvocationID --value i85x-serve)",
  "for i in $(seq 1 30); do",
  "  J=$(journalctl -u i85x-serve _SYSTEMD_INVOCATION_ID=$INV --no-pager 2>/dev/null | tail -n 60)",
  '  echo "$J" | grep -q "ssh gateway: dedicated session admission open" && break',
  '  systemctl is-active --quiet i85x-serve || { echo SERVE_DIED; journalctl -u i85x-serve _SYSTEMD_INVOCATION_ID=$INV --no-pager | tail -n 25; exit 5; }',
  "  sleep 3",
  "done",
  'journalctl -u i85x-serve _SYSTEMD_INVOCATION_ID=$INV --no-pager | grep -E "mcp facade|worker_ssh_info|ssh gateway" | tail -4',
  'journalctl -u i85x-serve _SYSTEMD_INVOCATION_ID=$INV --no-pager | grep -q "ssh gateway: dedicated session admission open" || { echo ADMISSION_NOT_OPEN; exit 6; }',
  "systemctl is-active runx-ssh-gateway.socket",
  "test -S /run/runx-gw/auth.sock && echo UDS_PRESENT",
  "ss -ltn 'sport = :22' | tail -2",
  "curl -s http://127.0.0.1:18791/v1/health; echo",
].join("\n"), 240);
console.log("EXIT", r.exit);
console.log(r.out.split("\n").slice(-14).join("\n"));
ev("serve-restart-fixed-pause", { exit: r.exit });
if (r.exit !== 0) process.exit(1);
console.log("RESTART_OK");
