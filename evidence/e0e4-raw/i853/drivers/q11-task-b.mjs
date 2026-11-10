// Q11: task B on worker B — official `zcode --resume <sessA>` (SAME session,
// crash last-good snapshot restored, fresh worker): dependency-on-A artifact
// = two tally knowledge regression scenarios anchored to A's invariants.
// Assertions on the INDEPENDENT NFS readback, not the agent self-report.
import { ev, cpCmd, loadState, saveState } from "./lib.mjs";

const { workerB, taskA } = loadState();
if (!workerB?.lease || !taskA?.session) throw new Error("state missing");

const prompt = [
  "Earlier in this session you analyzed tally's knowledge.Store (internal/knowledge/store.go and store_test.go at commit 7ebb1cdd) and documented its three invariants.",
  "Now read /root/tally/internal/knowledge/store.go and /root/tally/internal/knowledge/store_test.go again and write a markdown document titled 'tally knowledge regression scenarios' containing exactly TWO concrete regression scenarios anchored to the invariants documented earlier in this session:",
  "Scenario 1 — admission gate regression: a change that would let Store.Store commit a fix whose VerificationProof is nil/invalid or whose Repro is empty; state the expected guarding behavior (ErrInvalidProof / repro error, no git commit) and name the existing test functions it would break (at least TestStoreRejectsInvalidProof and TestStoreRequiresRepro).",
  "Scenario 2 — staleness downgrade regression: a change that would let LookupExact return Stale=false for a combo mismatch or a STALE.md/RETIRED.md-marked entry; state the expected comboStale semantics and name the existing test functions it would break (at least TestLookupExactComboMismatchStale).",
  "Begin the document with the line: 'Building on the invariants from this session (proof gate, stale downgrade, fuzzy leads-only)'. Answer in English markdown only.",
].join(" ");

const request = [
  "timeout 480 zcode --resume " + taskA.session + " -p " + JSON.stringify(prompt),
  " --mode yolo --json > /root/taskB.raw 2>&1;",
  "node -e 'const s=require(\"fs\").readFileSync(\"/root/taskB.raw\",\"utf8\");const j=JSON.parse(s.slice(s.indexOf(\"{\")));require(\"fs\").writeFileSync(\"/root/taskB.json\",JSON.stringify({session:j.sessionId,response:j.response}));console.log(JSON.stringify({session:j.sessionId,bytes:s.length}))'",
].join("");

const args = JSON.stringify({
  name: "agent_task_create",
  arguments: {
    lease_id: workerB.lease,
    request: request,
    request_key: "i853-tally-taskB",
    note: "official zcode --resume same-session dependency-on-A artifact (project tally @7ebb1cdd), crash last-good snapshot restored on fresh worker B",
  },
});
const create = await cpCmd([
  "set -eu",
  `cat > /tmp/taskB-args.json <<'AEOF'
${args}
AEOF`,
  'node /root/mcpcall.mjs tools/call "$(cat /tmp/taskB-args.json)" | head -c 200; echo',
].join("\n"), 120);
ev("task-b-created", {});

let final = null;
for (let i = 0; i < 40; i++) {
  const poll = 'node /root/mcpcall.mjs tools/call \'{"name":"agent_task_result","arguments":{"request_key":"i853-tally-taskB"}}\' > /tmp/rB.json 2>&1; node -e \'try{const r=require("/tmp/rB.json");const c=r.content?.[0]?.text?JSON.parse(r.content[0].text):r;console.log(JSON.stringify({status:c.status,error:c.error,ref:c.result?.result_ref}))}catch(e){console.log("parse-fail")}\'';
  const p = await cpCmd(poll, 90);
  const line = p.out.split("\n").filter(l => l.startsWith("{")).pop() ?? "";
  console.log(i, line.slice(0, 140));
  if (line.includes("SUCCEEDED") || line.includes("FAILED")) { final = JSON.parse(line); break; }
  await new Promise(rr => setTimeout(rr, 15000));
}
if (!final || final.status !== "SUCCEEDED") { ev("task-b-failed", final ?? {}); process.exit(1); }
ev("task-b-succeeded", { ref: final.ref });

// independent readback from the Cell NFS + content assertions
// (result.json may carry only session/bytes if zcode writes a file — anchor
// checks run against BOTH the published json and the worker artifact .md
// copied to the NFS evidence plane)
const rb = await cpCmd([
  "set -eu",
  `cat /export/cell/${final.ref} > /export/cell/i853-evidence/taskB-result.json`,
  `ssh -i /root/i853-ssh -o UserKnownHostsFile=/root/i853-kh-b root@${workerB.ip} 'F=$(ls -t /root/run/*.md 2>/dev/null | head -1); test -n "$F" && cp "$F" /cell/i853-evidence/taskB-artifact.md && echo COPIED $F || echo NO_MD_FILE'`,
  "T=/export/cell/i853-evidence/taskB-artifact.md; test -f \"$T\" || T=/export/cell/i853-evidence/taskB-result.json",
  'echo ANCHORSRC=$T',
  `for A in "Building on the invariants from this session" "TestStoreRejectsInvalidProof" "TestStoreRequiresRepro" "TestLookupExactComboMismatchStale" "ErrInvalidProof" "comboStale" "LookupExact" "LookupFuzzy" "leads-only"; do C=$(grep -c "$A" "$T" || true); echo "ANCHOR [$A] x$C"; done`,
  `grep -cE "DEEPSEEK_API_KEY=|ALIBABA_CLOUD_ACCESS|BEGIN OPENSSH PRIVATE|ghp_|github_pat_" "$T" || echo SECRET_SCAN_CLEAN`,
  "sha256sum $T | cut -c1-16; wc -c $T /export/cell/i853-evidence/taskB-result.json",
].join("\n"), 120);
console.log(rb.out);

// same assertions for A's artifact (the .md on the NFS evidence plane)
const rbA = await cpCmd([
  "set -eu",
  `for A in "TestStoreRejectsInvalidProof" "TestStoreRequiresRepro" "TestLookupExactComboMismatchStale" "TestLookupFuzzyLeads" "ErrInvalidProof" "gitwriter"; do C=$(grep -c "$A" /export/cell/i853-evidence/taskA-artifact.md || true); echo "ANCHOR_A [$A] x$C"; done`,
  `grep -cE "DEEPSEEK_API_KEY=|ALIBABA_CLOUD_ACCESS|BEGIN OPENSSH PRIVATE|ghp_|github_pat_" /export/cell/i853-evidence/taskA-artifact.md || echo SECRET_SCAN_CLEAN_A`,
  "sha256sum /export/cell/i853-evidence/taskA-artifact.md | cut -c1-16",
].join("\n"), 120);
console.log(rbA.out);

// session id equality: worker-side taskB.json vs taskA session
const eq = await cpCmd(`ssh -i /root/i853-ssh -o UserKnownHostsFile=/root/i853-kh-b root@${workerB.ip} 'node -e "console.log(JSON.parse(require(\\"fs\\").readFileSync(\\"/root/taskB.json\\",\\"utf8\\")).session)"'`, 60);
const sessB = (eq.out.match(/sess_[a-f0-9-]+/) ?? [""])[0].trim();
ev("task-b-readback", { sessB, sessA: taskA.session, same: sessB === taskA.session });
saveState({ ...loadState(), taskB: { ref: final.ref, session: sessB, at: new Date().toISOString() } });
if (sessB !== taskA.session) { console.error("SESSION_MISMATCH", sessB, taskA.session); process.exit(1); }
console.log("SESSION_CONTINUITY_OK", sessB);
