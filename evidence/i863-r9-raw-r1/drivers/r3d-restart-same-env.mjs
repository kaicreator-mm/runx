// r3d: pure serve restart (SAME env, same one-time key) to trigger the runner's
// journal recovery for the UNKNOWN op holding a recorded provider image id.
import { ev, cpCmd, loadState } from "./lib.mjs";

const st = loadState();
const r = await cpCmd([
  "set -eu",
  "systemctl restart r863-serve",
  "sleep 4",
  "INV=$(systemctl show -p InvocationID --value r863-serve)",
  "for i in $(seq 1 40); do",
  '  J=$(journalctl -u r863-serve _SYSTEMD_INVOCATION_ID=$INV --no-pager | tail -n 80)',
  '  H=$(curl -s --max-time 3 http://127.0.0.1:18791/v1/health || true)',
  '  echo "$J" | grep -q "ssh gateway: dedicated session admission open" && echo "$H" | grep -q \'"ok":true\' && break',
  '  systemctl is-active --quiet r863-serve || { echo SERVE_DIED; exit 5; }',
  "  sleep 3",
  "done",
  "curl -s http://127.0.0.1:18791/v1/health; echo",
].join("\n"), 300);
console.log("EXIT", r.exit);
ev("serve-restart-same-env", { exit: r.exit, opId: st.opId });
process.exit(r.exit === 0 ? 0 : 1);
