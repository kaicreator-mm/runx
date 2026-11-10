// Task A2: same zcode run, new request key, with the proxy-env guest handler.
const { cpCmd } = await import("file:///C:/xDev/kAiCreator/_tmp/i637-e3/aliyun.mjs");
const request = `timeout 300 zcode -p 'What is 17*3? Reply with the number only.' --mode yolo --json > taskA4.raw 2>&1; node -e 'const s=require("fs").readFileSync("taskA4.raw","utf8");const j=JSON.parse(s.slice(s.indexOf("{")));console.log(JSON.stringify({session:j.sessionId,response:j.response,turns:j.projection&&j.projection.turnCount}))'`;
const args = JSON.stringify({
  name: "agent_task_create",
  arguments: { lease_id: "lease-1389bf7f-cedf-4ac7-8a3a-84aa06af6eef", request, request_key: "i847-taskA4", note: "real zcode headless DeepSeek, NODE_USE_ENV_PROXY egress" },
});
const stage = ["cat > /tmp/taskA2-args.json <<'AEOF'", args, "AEOF", 'node /root/mcpcall.mjs tools/call "$(cat /tmp/taskA2-args.json)" | head -c 260', "echo"].join("\n");
let r = await cpCmd(stage, 120);
console.log("CREATE:", r.out.split("\n").slice(-2).join(" ").slice(0, 260));

for (let i = 0; i < 24; i++) {
  const poll = 'node /root/mcpcall.mjs tools/call \'{"name":"agent_task_result","arguments":{"request_key":"i847-taskA4"}}\' > /tmp/r.json 2>&1; node -e \'try{const r=require("/tmp/r.json");const c=r.content?.[0]?.text?JSON.parse(r.content[0].text):r;console.log(JSON.stringify({status:c.status,error:c.error,ref:c.result?.result_ref}))}catch(e){console.log("parse-fail")}\'';
  const p = await cpCmd(poll, 90);
  const line = p.out.split("\n").filter(l => l.startsWith("{")).pop() ?? "";
  console.log(i, line.slice(0, 160));
  if (line.includes("SUCCEEDED")) {
    const ref = JSON.parse(line).ref;
    const read = await cpCmd(`cat /export/cell/${ref}`, 60);
    console.log("RESULT:", read.out.slice(0, 400));
    process.exit(0);
  }
  if (line.includes("FAILED")) {
    const ref = JSON.parse(line).ref;
    if (ref) { const read = await cpCmd(`cat /export/cell/${ref}`, 60); console.log("FAILED RESULT:", read.out.slice(0, 500)); }
    process.exit(1);
  }
  await new Promise(rr => setTimeout(rr, 15000));
}
process.exit(2);
