// Q10b: what actually landed on worker B?
import { cpCmd, loadState, ev } from "./lib.mjs";
const { workerB } = loadState();
const W = workerB.ip;
const r = await cpCmd([
  "set -eu",
  `ssh -i /root/i853-ssh -o UserKnownHostsFile=/root/i853-kh-b root@${W} 'ls /root/tally/internal/knowledge/store.go 2>/dev/null && echo TALLY_CLONED || echo NO_TALLY; ls -la /root/.zcode/v2/provider_config.json 2>/dev/null && echo PROVIDER_STAGED || echo NO_PROVIDER; ls /root/.ghtoken 2>/dev/null && echo TOKEN_PRESENT || echo NO_TOKEN; ls /root/snap/ 2>/dev/null | head -3'`,
  "ls -la /root/ds.env /root/gh.env /root/stage.b64 /root/ghaskpass.b64 2>/dev/null || echo CELL_SIDE_CLEAN",
].join("\n"), 90);
console.log(r.out);
ev("probe-b", { out: r.out.slice(0, 400) });
