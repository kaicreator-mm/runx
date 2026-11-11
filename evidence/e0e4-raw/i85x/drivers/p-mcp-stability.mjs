// probe: hammer worker_status 8x to expose the intermittent mcpcall failure
import { cpCmd } from "./lib.mjs";
const r = await cpCmd([
  "set -u",
  "for i in 1 2 3 4 5 6 7 8; do",
  "  OUT=$(node /root/mcpcall.mjs tools/call '{\"name\":\"worker_status\",\"arguments\":{\"lease_id\":\"lease-f46aa452-57d0-4c71-b8be-7ba3e2fa2a19\"}}' 2>&1); RC=$?",
  "  echo \"iter$i rc=$RC len=${#OUT} err=$(printf '%s' \"$OUT\" | head -c 120)\"",
  "  sleep 2",
  "done",
].join("\n"), 300);
console.log(r.out);
