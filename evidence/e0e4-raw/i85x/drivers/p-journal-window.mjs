// probe: journal around the first accepted connection
import { cpCmd } from "./lib.mjs";
const r = await cpCmd([
  "set -u",
  "journalctl --no-pager --since '2026-11-11 08:24:40' --until '2026-11-11 08:25:10' | grep -viE 'chrony|systemd-timesync' | tail -40",
].join("\n"), 120);
console.log(r.out);
