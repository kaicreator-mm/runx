// P1-C leg: agent_task_create (in-process MCP facade) → runner dispatch →
// guest zcode execution → atomic publication. Poll to terminal + read bytes.
const { cpCmd } = await import("file:///C:/xDev/kAiCreator/_tmp/i637-e3/aliyun.mjs");

const request = `timeout 300 zcode -p 'What is 17*3? Reply with the number only.' --mode yolo --json > taskA.raw 2>&1; node -e 'const j=JSON.parse(require("fs").readFileSync("taskA.raw","utf8"));console.log(JSON.stringify({session:j.sessionId,response:j.response}))'`;

const args = JSON.stringify({
  name: "agent_task_create",
  arguments: { lease_id: "lease-1389bf7f-cedf-4ac7-8a3a-84aa06af6eef", request, request_key: "i847-taskA", note: "real zcode headless DeepSeek via in-process runner" },
});
const stage = [
  "cat > /tmp/taskA-args.json <<'AEOF'",
  args,
  "AEOF",
  'node /root/mcpcall.mjs tools/call "$(cat /tmp/taskA-args.json)" | head -c 400',
  "echo",
].join("\n");
let r = await cpCmd(stage, 120);
console.log("CREATE:", r.out.split("\n").slice(-2).join(" "));

for (let i = 0; i < 20; i++) {
  const poll = [
    `node /root/mcpcall.mjs tools/call '{"name":"agent_task_result","arguments":{"request_key":"i847-taskA"}}'`,
    "> /tmp/taskA-res.json",
    `node -e 'const r=require("/tmp/taskA-res.json");const c=r.content?.[0]?.text?JSON.parse(r.content[0].text):r;console.log(JSON.stringify({found:c.found,status:c.status,error:c.error,ref:c.result?.result_ref,sha:c.result?.result_sha256,bytes:c.result?.result_bytes}))'`,
  ].join(" ");
  const p = await cpCmd(poll, 90);
  const line = p.out.split("\n").find(l => l.startsWith("{")) ?? "";
  console.log(i, line);
  if (line.includes("SUCCEEDED")) {
    const ref = JSON.parse(line).ref;
    const read = await cpCmd(`cat /export/cell/${ref}`, 60);
    console.log("RESULT BYTES:", read.out.slice(0, 400));
    process.exit(0);
  }
  if (line.includes("FAILED")) process.exit(1);
  await new Promise(rr => setTimeout(rr, 15000));
}
console.log("TIMEOUT waiting for task A");
process.exit(2);
