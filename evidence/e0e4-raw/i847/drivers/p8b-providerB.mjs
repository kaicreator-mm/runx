// Stage provider config on worker B with a FRESH secret URL.
import { readFileSync } from "node:fs";
const src = readFileSync("C:/xDev/kAiCreator/_tmp/i847-lbuilder-zcode/p4b-builder.js", "utf8");
let body = src.slice(src.indexOf("`") + 1, src.lastIndexOf("`"));
body = body.replace("\\S", "\S"); // unescape the regex once (source-level double escape)
const url = JSON.parse(readFileSync("C:/xDev/kAiCreator/_tmp/i847-lbuilder-zcode/ds-url.json", "utf8")).url;
const b64 = Buffer.from(body, "utf8").toString("base64");
const { cpCmd } = await import("file:///C:/xDev/kAiCreator/_tmp/i637-e3/aliyun.mjs");
const script = [
  "set -eu",
  `curl -fsS -o /root/ds.env '${url}' && chmod 600 /root/ds.env`,
  `ssh -i /root/i847-ssh -o StrictHostKeyChecking=no root@172.30.0.194 "echo ${b64} | base64 -d > /root/stage.mjs"`,
  `ssh -i /root/i847-ssh -o StrictHostKeyChecking=no root@172.30.0.194 "node /root/stage.mjs" < /root/ds.env`,
  "shred -u /root/ds.env 2>/dev/null || rm -f /root/ds.env",
  "echo STAGED_B",
].join("\n");
const r = await cpCmd(script, 120);
console.log("EXIT", r.exit);
console.log(r.out.split("\n").slice(-2).join("\n"));
