// Q7e: crash leg v3 — watcher script transferred as base64 (no nested quotes).
import { ev, cpCmd, loadState, saveState } from "./lib.mjs";

const { workerA } = loadState();
if (!workerA?.lease) throw new Error("workerA lease missing");

const watcher = Buffer.from(`#!/bin/sh
set -eu
PIDS=""
for i in $(seq 1 240); do
  PIDS=$(pgrep -f "[z]code-cli" || true)
  [ -n "$PIDS" ] && break
  sleep 1
done
[ -n "$PIDS" ] || { echo NO_ZCODE_CLI; exit 6; }
MAIN=""
OLDEST=999999999999
for p in $PIDS; do
  B=$(stat -c %Y "/proc/$p" 2>/dev/null || echo 999999999999)
  if [ "$B" -lt "$OLDEST" ]; then OLDEST=$B; MAIN=$p; fi
done
ps -o pid,etime,args -p "$MAIN" | tail -1
kill -9 "$MAIN"
echo ZCODE_SIGKILLED pid=$MAIN
sleep 2
pgrep -f "[z]code-cli" >/dev/null && echo ZCODE_STILL_THERE || echo ZCODE_GONE
wc -c /root/taskA4.raw 2>/dev/null || echo NO_RAW
`, "utf8").toString("base64");

const prompt = "Read /root/tally/internal/core/*.go and enumerate EVERY exported function, type, constant and method with a one-line description and file location. Then do the same for /root/tally/internal/failure/*.go if present. Be exhaustive; do not summarize prematurely.";
const request = [
  "timeout 900 zcode -p " + JSON.stringify(prompt),
  " --mode yolo --json > /root/taskA4.raw 2>&1; echo EXITED_$?",
].join("");
const args = JSON.stringify({
  name: "agent_task_create",
  arguments: {
    lease_id: workerA.lease,
    request: request,
    request_key: "i853-tally-taskA4",
    note: "distinct long-running tally catalog task (core+failure) — crash-in-flight target v3",
  },
});
const c = await cpCmd([
  "set -eu",
  `printf '%s' ${watcher} > /root/watcher.b64`,
  `ssh -i /root/i853-ssh -o UserKnownHostsFile=/root/i853-kh-a root@${workerA.ip} "base64 -d > /root/watcher.sh; chmod 700 /root/watcher.sh" < /root/watcher.b64`,
  "rm -f /root/watcher.b64",
  `cat > /tmp/taskA4-args.json <<'AEOF'
${args}
AEOF`,
  'node /root/mcpcall.mjs tools/call "$(cat /tmp/taskA4-args.json)" | head -c 200; echo',
  `ssh -i /root/i853-ssh -o UserKnownHostsFile=/root/i853-kh-a root@${workerA.ip} "/root/watcher.sh"`,
].join("\n"), 420);
console.log(c.out);
ev("crash-kill-v3", { out: c.out.split("\n").slice(0, 10) });

let a4 = null;
for (let i = 0; i < 12; i++) {
  const poll = 'node /root/mcpcall.mjs tools/call \'{"name":"agent_task_result","arguments":{"request_key":"i853-tally-taskA4"}}\' > /tmp/rA4.json 2>&1; node -e \'try{const r=require("/tmp/rA4.json");const c=r.content?.[0]?.text?JSON.parse(r.content[0].text):r;console.log(JSON.stringify({status:c.status,error:c.error,ref:c.result?.result_ref}))}catch(e){console.log("parse-fail")}\'';
  const p = await cpCmd(poll, 90);
  const line = p.out.split("\n").filter(l => l.startsWith("{")).pop() ?? "";
  console.log("a4", i, line.slice(0, 140));
  if (line.includes("SUCCEEDED") || line.includes("FAILED")) { a4 = JSON.parse(line); break; }
  await new Promise(rr => setTimeout(rr, 10000));
}
ev("task-a4-terminal", a4 ?? { status: "NO_TERMINAL_IN_WINDOW" });
const ok = !a4 || a4.status !== "SUCCEEDED";
saveState({ ...loadState(), crashDoneV3: ok, a4 });
if (!ok) { console.error("A4_SUCCEEDED_DESPITE_KILL"); process.exit(7); }
console.log("CRASH_LEG_V3_OK");
