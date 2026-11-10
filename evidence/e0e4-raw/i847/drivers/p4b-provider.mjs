// Worker-side provider-config builder (staged via base64; reads the key on stdin).
const builder = `import { readFileSync, writeFileSync, mkdirSync, chmodSync } from "node:fs";
const env = readFileSync(0, "utf8");
const m = env.match(/DEEPSEEK_API_KEY=(\\S+)/);
if (!m) throw new Error("no key on stdin");
mkdirSync("/root/.zcode/v2", { recursive: true });
const cfg = {
  schemaVersion: 1,
  config: {
    providerOrder: ["deepseek-e3"],
    providerConfigRules: { providerRules: [{ providerId: "deepseek-e3", providerName: "deepseek", config: { group: "standard-personal", access: { type: "api-key", apiKey: m[1] }, api: { type: "anthropic-messages", baseUrl: "https://api.deepseek.com/anthropic" }, personalModelIds: ["deepseek-flash"], modelOrder: ["deepseek-flash"] } }] },
    modelConfigRules: { providerModelRules: [], manualProviderModelRules: [] },
    defaultModelSelection: { providerId: "deepseek-e3", modelId: "deepseek-flash" },
  },
};
writeFileSync("/root/.zcode/v2/provider_config.json", JSON.stringify(cfg, null, 2));
chmodSync("/root/.zcode/v2/provider_config.json", 0o600);
console.log("WORKER_PROVIDER_STAGED");
`;
import { readFileSync } from "node:fs";
const url = JSON.parse(readFileSync("C:/xDev/kAiCreator/_tmp/i847-lbuilder-zcode/ds-url.json", "utf8")).url;
const b64 = Buffer.from(builder, "utf8").toString("base64");
const { cpCmd } = await import("file:///C:/xDev/kAiCreator/_tmp/i637-e3/aliyun.mjs");
const script = [
  "set -eu",
  `curl -fsS -o /root/ds.env '${url}'`,
  "chmod 600 /root/ds.env",
  `ssh -i /root/i847-ssh -o StrictHostKeyChecking=no root@172.30.0.193 "echo ${b64} | base64 -d > /root/stage.mjs"`,
  `ssh -i /root/i847-ssh -o StrictHostKeyChecking=no root@172.30.0.193 "node /root/stage.mjs" < /root/ds.env`,
  "shred -u /root/ds.env 2>/dev/null || rm -f /root/ds.env",
  "echo CELL_CLEANED",
].join("\n");
const r = await cpCmd(script, 120);
console.log("EXIT", r.exit);
console.log(r.out.split("\n").slice(-3).join("\n"));
