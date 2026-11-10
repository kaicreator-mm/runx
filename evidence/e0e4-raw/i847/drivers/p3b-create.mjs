import { readFileSync } from "node:fs";
const pubkey = readFileSync("C:/xDev/kAiCreator/_tmp/i847-lbuilder-zcode/i847-ssh.pub", "utf8").trim();
const args = JSON.stringify({ name: "worker_create", arguments: { request_key: "i847-wA2", max_seconds: 2400, interruptible: true, ssh_public_key: pubkey } });
const { cpCmd } = await import("file:///C:/xDev/kAiCreator/_tmp/i637-e3/aliyun.mjs");
const script = [
  "cat > /tmp/wA2args.json <<'AEOF'",
  args,
  "AEOF",
  `node /root/mcpcall.mjs tools/call "$(cat /tmp/wA2args.json)" > /tmp/wA2.json`,
  `node -e 'const r=require("/tmp/wA2.json");const c=r.content?.[0]?.text?JSON.parse(r.content[0].text):r;console.log(JSON.stringify({claim:c.claim,lease:c.worker?.lease_id,state:c.worker?.state,rid:c.worker?.resource_id,rev:c.worker?.node_image_revision_id}))'`,
].join("\n");
const r = await cpCmd(script, 300);
console.log("EXIT", r.exit);
console.log(r.out);
