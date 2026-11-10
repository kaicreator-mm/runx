// Q7b: diagnose why the kill loop never saw the zcode process.
import { cpCmd, loadState, ev } from "./lib.mjs";
const { workerA } = loadState();
const r = await cpCmd([
  "set -eu",
  `ssh -i /root/i853-ssh -o UserKnownHostsFile=/root/i853-kh-a root@${workerA.ip} 'ls -la --time-style=full-iso /root/taskA2.raw /root/taskA2.json 2>/dev/null; cat /root/taskA2.json 2>/dev/null | head -c 300; echo; ps aux | grep -i zcode | grep -v grep | head -3 || echo NO_ZCODE_NOW'`,
  // how does the handler launch tasks? inspect the runner process tree shape
  `ssh -i /root/i853-ssh -o UserKnownHostsFile=/root/i853-kh-a root@${workerA.ip} 'cat /proc/$(pgrep -f "zcode-llm-agent.sh" | head -1)/cmdline 2>/dev/null | tr "\\0" " "; echo; pgrep -af "handler|agent" | head -5'`,
].join("\n"), 90);
console.log(r.out);
ev("crash-diag", { out: r.out.slice(0, 800) });
