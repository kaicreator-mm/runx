// probe: current serve invocation state + fresh journal
import { cpCmd } from "./lib.mjs";
const r = await cpCmd([
  "set -eu",
  "systemctl is-active i85x-serve || true",
  "systemctl is-active runx-ssh-gateway.socket || true",
  "test -S /run/runx-gw/auth.sock && echo UDS_PRESENT || echo UDS_GONE",
  "curl -s http://127.0.0.1:18791/v1/health; echo",
  "echo ---LAST40---",
  "journalctl -u i85x-serve --no-pager -n 40 | tail -40",
].join("\n"), 120);
console.log(r.out);
