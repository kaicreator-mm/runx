// Q7c: what does the zcode process actually look like? Probe with a live run.
import { cpCmd, loadState, ev } from "./lib.mjs";
const { workerA } = loadState();
const r = await cpCmd([
  "set -eu",
  `ssh -i /root/i853-ssh -o UserKnownHostsFile=/root/i853-kh-a root@${workerA.ip} 'head -3 /usr/local/bin/zcode; echo ---; (timeout 45 zcode -p "Count slowly from 1 to 30, writing each number, then answer DONE." --mode yolo --json > /root/probe.raw 2>&1 &) ; sleep 6; ps -eo pid,etime,args | grep -v grep | grep -iE "zcode|node" | head -6; pkill -9 -f "resources/glm" 2>/dev/null; sleep 1; echo PROBE_DONE'`,
].join("\n"), 120);
console.log(r.out);
ev("crash-probe", { out: r.out.slice(0, 700) });
