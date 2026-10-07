// COMPG P3 diagnostics — inspect a durable CP run directory.
import { readdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

const base = "/root/compg-p3";
const dirs = readdirSync(base).filter((d) => d.startsWith("cp-")).sort();
const latest = dirs[dirs.length - 1];
console.log("run dirs:", dirs.join(","), "latest:", latest);
if (latest == null) process.exit(0);
const db = new DatabaseSync(`${base}/${latest}/cp.sqlite`, { readOnly: true });
const count = (t) => {
  try {
    return JSON.stringify(db.prepare(`SELECT COUNT(*) c FROM ${t}`).get());
  } catch (e) {
    return String(e).slice(0, 80);
  }
};
console.log("logs:", count("logs"));
console.log("jobs:", count("jobs"));
try {
  console.log("jobs rows:", JSON.stringify(db.prepare("SELECT job_id, state FROM jobs").all()));
} catch {}
try {
  console.log("log rows:", JSON.stringify(db.prepare("SELECT job_id, seq, stream, substr(text,1,80) t FROM logs ORDER BY seq LIMIT 5").all()));
} catch {}
try {
  console.log("agents:", JSON.stringify(db.prepare("SELECT agent_id, lease_id, epoch, state FROM agents").all()));
} catch {}
