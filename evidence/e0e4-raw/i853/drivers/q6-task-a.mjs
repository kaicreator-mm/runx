// Q6: REAL tally domain task A on worker A via MCP agent_task_create
// (project identity = tally in request_key/note; the tool schema has no
// project_id field). Official zcode + DeepSeek reads the pinned tally files
// and writes the three-invariants artifact. Capture session id.
import { ev, cpCmd, loadState, saveState } from "./lib.mjs";

const { workerA } = loadState();
if (!workerA?.lease) throw new Error("workerA lease missing");

const prompt = [
  "Read the files /root/tally/internal/knowledge/store.go and /root/tally/internal/knowledge/store_test.go of the tally repository (checked out at commit 7ebb1cdd).",
  "Write a markdown document titled 'tally knowledge.Store invariants' that documents exactly THREE precise invariants:",
  "1) The Store.Store write admission gate: a verified fix is only committed when the VerificationProof is non-nil and Valid() AND fix.Repro is non-empty; otherwise ErrInvalidProof / the repro error and NO git commit happens; all commits go through the internal/gitwriter single write boundary.",
  "2) The LookupExact staleness downgrade: a hit whose verified version combo mismatches the current combo (comboStale rules: every verified key must exist with equal value; empty verified combo is conservatively stale; new current keys do not invalidate), or that carries a STALE.md or RETIRED.md marker, returns hit.Stale=true and must be downgraded to a lead, never served as a fix.",
  "3) The LookupFuzzy leads-only contract: fuzzy recall returns core.Lead entries (ExactFP, Status, VerifiedCombo, Stale) with NO fix content; unverified entries are not stale; verified-but-mismatched ones are.",
  "Each invariant MUST cite the exact Go function names and the exact existing test function names that enforce it (from store_test.go). Answer in English markdown only.",
].join(" ");

const request = [
  "timeout 480 zcode -p " + JSON.stringify(prompt),
  " --mode yolo --json > /root/taskA.raw 2>&1;",
  "node -e 'const s=require(\"fs\").readFileSync(\"/root/taskA.raw\",\"utf8\");const j=JSON.parse(s.slice(s.indexOf(\"{\")));require(\"fs\").writeFileSync(\"/root/taskA.json\",JSON.stringify({session:j.sessionId,response:j.response}));console.log(JSON.stringify({session:j.sessionId,bytes:s.length}))'",
].join("");

const args = JSON.stringify({
  name: "agent_task_create",
  arguments: {
    lease_id: workerA.lease,
    request: request,
    request_key: "i853-tally-taskA",
    note: "real tally domain task (project tally @7ebb1cdd): three knowledge.Store invariants, official zcode + DeepSeek via Cell proxy",
  },
});

const create = await cpCmd([
  "set -eu",
  `cat > /tmp/taskA-args.json <<'AEOF'
${args}
AEOF`,
  'node /root/mcpcall.mjs tools/call "$(cat /tmp/taskA-args.json)" | head -c 300; echo',
].join("\n"), 120);
console.log("CREATE:", create.out.split("\n").slice(-2).join(" "));
ev("task-a-created", {});

let final = null;
for (let i = 0; i < 40; i++) {
  const poll = 'node /root/mcpcall.mjs tools/call \'{"name":"agent_task_result","arguments":{"request_key":"i853-tally-taskA"}}\' > /tmp/rA.json 2>&1; node -e \'try{const r=require("/tmp/rA.json");const c=r.content?.[0]?.text?JSON.parse(r.content[0].text):r;console.log(JSON.stringify({status:c.status,error:c.error,ref:c.result?.result_ref}))}catch(e){console.log("parse-fail")}\'';
  const p = await cpCmd(poll, 90);
  const line = p.out.split("\n").filter(l => l.startsWith("{")).pop() ?? "";
  console.log(i, line.slice(0, 150));
  if (line.includes("SUCCEEDED") || line.includes("FAILED")) { final = JSON.parse(line); break; }
  await new Promise(rr => setTimeout(rr, 15000));
}
if (!final || final.status !== "SUCCEEDED") { ev("task-a-failed", final ?? {}); process.exit(1); }

const read = await cpCmd(`cat /export/cell/${final.ref} > /export/cell/i853-evidence/taskA-result.json && head -c 400 /export/cell/i853-evidence/taskA-result.json; echo`, 60);
console.log("RESULT:", read.out.slice(0, 400));
ev("task-a-succeeded", { ref: final.ref });

// zcode-side session echo from the worker itself
const sessEcho = await cpCmd(`ssh -i /root/i853-ssh -o UserKnownHostsFile=/root/i853-kh-a root@${workerA.ip} 'cat /root/taskA.json | head -c 200; echo; ls -la /root/.zcode/ | head -8'`, 60);
console.log(sessEcho.out);
const m = sessEcho.out.match(/"session":"([^"]+)"/);
const session = m?.[1] ?? null;
ev("task-a-session", { session });
saveState({ ...loadState(), taskA: { ref: final.ref, session, at: new Date().toISOString() } });
if (!session) process.exit(1);
