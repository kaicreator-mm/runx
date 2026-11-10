// Q7d: crash leg v2 — the zcode runtime process is named `zcode-cli` (argv0),
// not zcode.cjs. Worker-side watcher: wait for the process, SIGKILL mid-flight,
// prove no SUCCEEDED publication. S1 (post-task-A VACUUM INTO snapshot) stays
// the last consistent point.
import { ev, cpCmd, loadState, saveState } from "./lib.mjs";

const { workerA } = loadState();
if (!workerA?.lease) throw new Error("workerA lease missing");

const prompt = "Read /root/tally/internal/gitwriter/*.go and /root/tally/internal/store/*.go and enumerate EVERY exported function, type, constant and method with a one-line description and file location. Be exhaustive and take your time; do not summarize prematurely.";
const request = [
  "timeout 900 zcode -p " + JSON.stringify(prompt),
  " --mode yolo --json > /root/taskA3.raw 2>&1; echo EXITED_$?",
].join("");
const args = JSON.stringify({
  name: "agent_task_create",
  arguments: {
    lease_id: workerA.lease,
    request: request,
    request_key: "i853-tally-taskA3",
    note: "distinct long-running tally catalog task (gitwriter+store) — crash-in-flight target v2",
  },
});
const c = await cpCmd([
  "set -eu",
  `cat > /tmp/taskA3-args.json <<'AEOF'
${args}
AEOF`,
  'node /root/mcpcall.mjs tools/call "$(cat /tmp/taskA3-args.json)" | head -c 200; echo',
].join("\n"), 120);
ev("task-a3-created", { tail: c.out.split("\n").slice(-2).join(" ") });

// worker-side watcher: poll every 1s up to 240s for the zcode-cli process,
// capture it, SIGKILL the oldest, confirm death.
const kill = await cpCmd([
  "set -eu",
  `ssh -i /root/i853-ssh -o UserKnownHostsFile=/root/i853-kh-a root@${workerA.ip} '`,
  "PIDS=\"\"",
  "for i in $(seq 1 240); do",
  "  PIDS=$(pgrep -f '[z]code-cli' || true)",
  "  [ -n \"$PIDS\" ] && break",
  "  sleep 1",
  "done",
  "[ -n \"$PIDS\" ] || { echo NO_ZCODE_CLI; exit 6; }",
  "MAIN=$(echo \"$PIDS\" | while read -r p; do echo \"$(( $(stat -c %Y /proc/$p) )) $p\"; done | sort -n | head -1 | awk '{print $2}')",
  "ps -o pid,etime,args -p $MAIN | tail -1",
  "kill -9 $MAIN && echo ZCODE_SIGKILLED pid=$MAIN",
  "sleep 2",
  "pgrep -f '[z]code-cli' >/dev/null && echo ZCODE_STILL_THERE || echo ZCODE_GONE",
  "wc -c /root/taskA3.raw 2>/dev/null || echo NO_RAW",
  "'",
].join("\n"), 400);
console.log(kill.out);
ev("crash-kill-v2", { out: kill.out.split("\n").slice(0, 8) });

// A3 must NOT reach SUCCEEDED within the window
let a3 = null;
for (let i = 0; i < 12; i++) {
  const poll = 'node /root/mcpcall.mjs tools/call \'{"name":"agent_task_result","arguments":{"request_key":"i853-tally-taskA3"}}\' > /tmp/rA3.json 2>&1; node -e \'try{const r=require("/tmp/rA3.json");const c=r.content?.[0]?.text?JSON.parse(r.content[0].text):r;console.log(JSON.stringify({status:c.status,error:c.error,exit:c.result?.exit_code}))}catch(e){console.log("parse-fail")}\'';
  const p = await cpCmd(poll, 90);
  const line = p.out.split("\n").filter(l => l.startsWith("{")).pop() ?? "";
  console.log("a3", i, line.slice(0, 140));
  if (line.includes("SUCCEEDED") || line.includes("FAILED")) { a3 = JSON.parse(line); break; }
  await new Promise(rr => setTimeout(rr, 10000));
}
ev("task-a3-terminal", a3 ?? { status: "NO_TERMINAL_IN_WINDOW" });
const ok = !a3 || a3.status !== "SUCCEEDED";
saveState({ ...loadState(), crashDoneV2: ok, a3 });
if (!ok) { console.error("A3_SUCCEEDED_DESPITE_KILL"); process.exit(7); }
console.log("CRASH_LEG_V2_OK");
