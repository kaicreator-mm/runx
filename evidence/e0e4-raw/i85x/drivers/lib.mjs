// i85x-hk subleg shared helpers — events.ndjson incremental, secrets never logged.
// Reuses the i637-e3 aliyun RPC/Cloud-Assistant helper (env-only credentials).
import { appendFileSync, readFileSync, existsSync, writeFileSync } from "node:fs";

const EV = "C:/xDev/kAiCreator/_tmp/i85x-hk/evidence/events.ndjson";
const STATE = "C:/xDev/kAiCreator/_tmp/i85x-hk/state.json";

export function ev(kind, data = {}) {
  const rec = { t: new Date().toISOString(), kind, ...data };
  appendFileSync(EV, JSON.stringify(rec) + "\n");
  console.log(`[ev] ${kind}`, data.pid ?? "");
}

export function loadState() {
  return existsSync(STATE) ? JSON.parse(readFileSync(STATE, "utf8")) : {};
}
export function saveState(s) {
  writeFileSync(STATE, JSON.stringify(s, null, 1));
}
export async function cpCmd(script, timeoutSeconds = 300) {
  const m = await import("file:///C:/xDev/kAiCreator/_tmp/i637-e3/aliyun.mjs");
  return m.cpCmd(script, timeoutSeconds);
}
export async function rpc(params) {
  const m = await import("file:///C:/xDev/kAiCreator/_tmp/i637-e3/aliyun.mjs");
  return m.rpc(params);
}
export const REGION = "ap-southeast-1";
export const CELL = "i-t4nd1htrqu17ji83hydq";
export const VER = "4b157164f1e501670efb65d16cc7abdd8a9e8426"; // version/v0.6.3 post-#855 merge (Woodpecker #395→#397 lineage)
