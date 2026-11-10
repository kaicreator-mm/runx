// Final leg: official `zcode --resume` on worker B, same session, through the
// in-process runner — cross-worker context recall via the snapshot restore.
const { cpCmd } = await import("file:///C:/xDev/kAiCreator/_tmp/i637-e3/aliyun.mjs");
const request = `timeout 300 zcode --resume sess_aa01f6e7-0037-427a-99a4-8712f74b06c2 -p 'What multiplication did I ask you about in this session? Reply like A*B=answer.' --mode yolo --json > taskB.raw 2>&1; node -e 'const s=require("fs").readFileSync("taskB.raw","utf8");const j=JSON.parse(s.slice(s.indexOf("{")));console.log(JSON.stringify({session:j.sessionId,response:j.response,turns:j.projection&&j.projection.turnCount}))'`;
const args = JSON.stringify({
  name: "agent_task_create",
  arguments: { lease_id: "lease-fb6e0116-98f9-4793-863c-097930f18b36", request, request_key: "i847-taskB", note: "official --resume, cross-worker, snapshot-restored session" },
});
const stage = ["cat > /tmp/taskB-args.json <<'AEOF'", args, "AEOF", 'node /root/mcpcall.mjs tools/call "$(cat /tmp/taskB-args.json)" | head -c 240', "echo"].join("\n");
const r0 = await cpCmd(stage, 120);
console.log("CREATE:", r0.out.split("\n").slice(-2).join(" ").slice(0, 240));

for (let i = 0; i < 24; i++) {
  const poll = 'node /root/mcpcall.mjs tools/call \'{"name":"agent_task_result","arguments":{"request_key":"i847-taskB"}}\' > /tmp/rb.json 2>&1; node -e \'try{const r=require("/tmp/rb.json");const c=r.content?.[0]?.text?JSON.parse(r.content[0].text):r;console.log(JSON.stringify({status:c.status,error:c.error,ref:c.result?.result_ref}))}catch(e){console.log("parse-fail")}\'';
  const p = await cpCmd(poll, 90);
  const line = p.out.split("\n").filter(l => l.startsWith("{")).pop() ?? "";
  console.log(i, line.slice(0, 160));
  if (line.includes("SUCCEEDED")) {
    const ref = JSON.parse(line).ref;
    const read = await cpCmd(`cat /export/cell/${ref}`, 60);
    console.log("RESULT:", read.out.slice(0, 400));
    process.exit(0);
  }
  if (line.includes("FAILED")) process.exit(1);
  await new Promise(rr => setTimeout(rr, 15000));
}
process.exit(2);
