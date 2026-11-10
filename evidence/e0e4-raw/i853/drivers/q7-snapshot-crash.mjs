// Q7: (a) transaction-consistent session snapshot S1 on worker A — SQLite
// VACUUM INTO + integrity_check via node:sqlite (Node 24), never a live WAL
// copy; tar (secrets excluded) to Cell NFS. (b) distinct task A2 running,
// official zcode SIGKILLed mid-flight; no SUCCEEDED result; S1 remains the
// last consistent point.
import { ev, cpCmd, loadState, saveState } from "./lib.mjs";

const { workerA, taskA } = loadState();
if (!workerA?.ip || !taskA?.session) throw new Error("state missing");

const snapScript = await cpCmd([
  "set -eu",
  // consistent snapshot of every sqlite db under .zcode (vacuum-into = online backup semantics)
  `ssh -i /root/i853-ssh -o UserKnownHostsFile=/root/i853-kh-a root@${workerA.ip} 'cat > /root/snap.mjs' <<'SNAPEOF'
import { DatabaseSync } from "node:sqlite";
import { readdirSync, statSync, mkdirSync, copyFileSync } from "node:fs";
import { join } from "node:path";
mkdirSync("/root/snap", { recursive: true });
const out = [];
function walk(d) {
  for (const e of readdirSync(d, { withFileTypes: true })) {
    const p = join(d, e.name);
    if (e.isDirectory()) { if (e.name !== "provider_config*") walk(p); }
    else if (e.name.endsWith(".sqlite") || e.name.endsWith(".db")) {
      const flat = p.replace(/\\//g, "_");
      const dest = "/root/snap/consistent-" + flat;
      const db = new DatabaseSync(p, { readOnly: true });
      db.exec("VACUUM INTO '" + dest + "'");
      const chk = db.prepare("PRAGMA integrity_check").get();
      out.push({ src: p, dest, integrity: JSON.stringify(chk) });
      db.close();
    }
  }
}
walk("/root/.zcode");
copyFileSync("/root/taskA.json", "/root/snap/taskA.json");
console.log(JSON.stringify(out, null, 1));
SNAPEOF`,
  `ssh -i /root/i853-ssh -o UserKnownHostsFile=/root/i853-kh-a root@${workerA.ip} 'node /root/snap.mjs'`,
  `ssh -i /root/i853-ssh -o UserKnownHostsFile=/root/i853-kh-a root@${workerA.ip} 'cd /root && tar czf /cell/agent-state/i853-snapA.tar.gz --exclude="*provider_config*" .zcode run snap && sha256sum /cell/agent-state/i853-snapA.tar.gz'`,
  "ls -la /export/cell/agent-state/i853-snapA.tar.gz",
  "sha256sum /export/cell/agent-state/i853-snapA.tar.gz | cut -c1-64 > /export/cell/i853-evidence/snapA.sha256",
  "cp /export/cell/i853-evidence/snapA.sha256 /tmp/snapA.sha; cut -c1-16 /tmp/snapA.sha",
].join("\n"), 300);
console.log(snapScript.out.split("\n").slice(0, 14).join("\n"));
const snapSha = (snapScript.out.match(/^[0-9a-f]{64}/m) ?? [""])[0];
ev("snapshot-s1", { sha256: snapSha });
saveState({ ...loadState(), snapASha: snapSha });

// --- crash leg: distinct task A2, kill official zcode mid-flight ---
const reqA2 = [
  "timeout 900 zcode -p " + JSON.stringify("Read /root/tally/internal/knowledge/store.go, store_test.go AND every other *.go file under /root/tally/internal/knowledge/, then produce an exhaustive catalog: every exported function, type and constant with a one-line description and the file it lives in. Take your time and be complete."),
  " --mode yolo --json > /root/taskA2.raw 2>&1; echo EXITED_$?",
].join("");
const args2 = JSON.stringify({
  name: "agent_task_create",
  arguments: {
    lease_id: workerA.lease,
    request: reqA2,
    request_key: "i853-tally-taskA2",
    note: "distinct long-running tally catalog task — crash-in-flight target (official zcode)",
  },
});
const c2 = await cpCmd([
  "set -eu",
  `cat > /tmp/taskA2-args.json <<'AEOF'
${args2}
AEOF`,
  'node /root/mcpcall.mjs tools/call "$(cat /tmp/taskA2-args.json)" | head -c 200; echo',
].join("\n"), 120);
ev("task-a2-created", { create_tail: c2.out.split("\n").slice(-2).join(" ") });

// wait for zcode to be mid-flight then SIGKILL by pid (no pattern-kill self-match)
const kill = await cpCmd([
  "set -eu",
  `PID=""`,
  `for i in $(seq 1 30); do`,
  `  PID=$(ssh -i /root/i853-ssh -o UserKnownHostsFile=/root/i853-kh-a root@${workerA.ip} "pgrep -f '[z]code.cjs' | head -1" || true)`,
  `  [ -n "$PID" ] && break`,
  `  sleep 5`,
  `done`,
  `[ -n "$PID" ] || { echo NO_ZCODE_PROCESS; exit 6; }`,
  `ssh -i /root/i853-ssh -o UserKnownHostsFile=/root/i853-kh-a root@${workerA.ip} "ps -o pid,etime,args -p $PID | tail -1; ls -la /root/taskA2.raw 2>/dev/null || echo RAW_ABSENT_YET"`,
  `ssh -i /root/i853-ssh -o UserKnownHostsFile=/root/i853-kh-a root@${workerA.ip} "kill -9 $PID && echo ZCODE_SIGKILLED pid=$PID"`,
  `sleep 3`,
  `ssh -i /root/i853-ssh -o UserKnownHostsFile=/root/i853-kh-a root@${workerA.ip} "pgrep -f '[z]code.cjs' >/dev/null && echo STILL_RUNNING || echo ZCODE_GONE; wc -c /root/taskA2.raw 2>/dev/null || echo NO_RAW"`,
].join("\n"), 400);
console.log(kill.out);
ev("crash-kill", { out: kill.out.split("\n").slice(0, 8) });

// A2 must NOT reach SUCCEEDED (killed in flight); poll a short window for the terminal record
let a2final = null;
for (let i = 0; i < 10; i++) {
  const poll = 'node /root/mcpcall.mjs tools/call \'{"name":"agent_task_result","arguments":{"request_key":"i853-tally-taskA2"}}\' > /tmp/rA2.json 2>&1; node -e \'try{const r=require("/tmp/rA2.json");const c=r.content?.[0]?.text?JSON.parse(r.content[0].text):r;console.log(JSON.stringify({status:c.status,error:c.error,ref:c.result?.result_ref}))}catch(e){console.log("parse-fail")}\'';
  const p = await cpCmd(poll, 90);
  const line = p.out.split("\n").filter(l => l.startsWith("{")).pop() ?? "";
  console.log("a2", i, line.slice(0, 140));
  if (line.includes("SUCCEEDED")) { a2final = JSON.parse(line); break; }
  if (line.includes("FAILED")) { a2final = JSON.parse(line); break; }
  await new Promise(rr => setTimeout(rr, 10000));
}
const a2Succeeded = a2final?.status === "SUCCEEDED";
ev("task-a2-terminal", a2final ?? { status: "NO_TERMINAL_IN_WINDOW" });
saveState({ ...loadState(), crashDone: true, a2Succeeded });
if (a2Succeeded) { console.error("A2_SUCCEEDED_DESPITE_KILL — crash leg invalid"); process.exit(7); }
console.log("CRASH_LEG_OK (A2 not SUCCEEDED; S1 is the last consistent point)");
