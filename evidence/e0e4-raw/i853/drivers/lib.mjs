// i853 E3 shared helpers — events.ndjson incremental, secrets never logged.
import { appendFileSync, readFileSync, existsSync, writeFileSync } from "node:fs";

const EV = "C:/xDev/kAiCreator/_tmp/i853-e3/evidence/events.ndjson";
const STATE = "C:/xDev/kAiCreator/_tmp/i853-e3/state.json";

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
