// probe: current socket state + serve admission line
import { cpCmd } from "./lib.mjs";
const r = await cpCmd([
  "set -u",
  "systemctl is-active runx-ssh-gateway.socket || true",
  "systemctl status runx-ssh-gateway.socket --no-pager | head -8 || true",
  "ss -ltn 'sport = :22' || echo NO_LISTEN_22",
  "journalctl -u i85x-serve --no-pager -n 12 | grep -E 'ssh|gateway|BLOCKED|watchdog' | tail -8 || true",
  "systemctl is-active i85x-serve || true",
  "test -S /run/runx-gw/auth.sock && echo UDS_PRESENT || echo UDS_GONE",
].join("\n"), 120);
console.log(r.out);
