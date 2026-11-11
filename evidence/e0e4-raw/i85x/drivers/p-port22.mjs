// probe: who holds :22; socket unit state
import { cpCmd } from "./lib.mjs";
const r = await cpCmd([
  "set -u",
  "ss -ltnp | grep ':22 ' || echo NO_22",
  "systemctl status runx-ssh-gateway.socket --no-pager | head -12 || true",
  "systemctl list-units --all 'runx-ssh@*' --no-legend || true",
].join("\n"), 120);
console.log(r.out);
