// RUNX_V063_R9 E3 shared helpers — events.ndjson incremental; secrets never logged.
// Credentials come ONLY from the execution environment (ALIBABA_CLOUD_ACCESS_KEY_*).
import { appendFileSync, readFileSync, existsSync, writeFileSync, mkdirSync } from "node:fs";

export const BASE = "C:/xDev/kAiCreator/runx/_tmp/r9-final/e3";
const EV = BASE + "/evidence/events.ndjson";
const STATE = BASE + "/state.json";

mkdirSync(BASE + "/evidence", { recursive: true });

export function ev(kind, data = {}) {
  const rec = { t: new Date().toISOString(), kind, ...data };
  appendFileSync(EV, JSON.stringify(rec) + "\n");
  console.log(`[ev] ${kind}`, JSON.stringify(data).slice(0, 220));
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
export async function sleep(ms) {
  const m = await import("file:///C:/xDev/kAiCreator/_tmp/i637-e3/aliyun.mjs");
  return m.sleep(ms);
}
export const REGION = "ap-southeast-1";
export const ZONE = "ap-southeast-1d";
export const CELL = "i-t4nd1htrqu17ji83hydq";
// Exact integrated version HEAD under test (merges #861..#865 on #401-SUCCESS bc315d2e).
export const VER = "95bf409c39557a2817c78ebad518359c81c55b07";
export const OSS_PREFIX = "i863-r9";
export const IMAGE_NAME = "runx863-qualified-r1";
