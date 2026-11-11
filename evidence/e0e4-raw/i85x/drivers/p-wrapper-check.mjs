// probe: deployed wrapper freshness + manual pause/resume semantics
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { cpCmd } from "./lib.mjs";
const localSha = createHash("sha256").update(readFileSync("C:/xDev/kAiCreator/_tmp/i85x-hk/serve-trusted.mjs")).digest("hex").slice(0, 16);
const r = await cpCmd([
  "set -u",
  `sha256sum /opt/runx85x/serve-trusted.mjs | cut -c1-16`,
  `grep -n "sport = :22" /opt/runx85x/serve-trusted.mjs | head -2 || echo OLD_WRAPPER`,
  `systemctl stop runx-ssh-gateway.socket 2>/dev/null; systemctl reset-failed runx-ssh-gateway.socket 2>/dev/null`,
  `L=$(ss -ltn "sport = :22"); echo "PAUSE_CHECK_EMPTY=[" + "$L" + "]"`,
  `systemctl start runx-ssh-gateway.socket`,
  `L2=$(ss -ltn "sport = :22"); echo "RESUME_CHECK_NONEMPTY_LEN=[" + "\${#L2}" + "]"`,
  `systemctl is-active runx-ssh-gateway.socket`,
  `journalctl -u i85x-serve --no-pager -n 6 | tail -6`,
].join("\n"), 120);
console.log("LOCAL_SHA16=" + localSha);
console.log(r.out);
