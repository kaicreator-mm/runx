// ev.mjs — append one raw-text event to ./events.ndjson (incremental evidence).
// Usage: <commands producing text> 2>&1 | node ev.mjs <probe-or-oracle> <step> <note>
// stdin text becomes the `detail` field verbatim. One JSON line per call, immediate append.
import { appendFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const [probe, step, note] = process.argv.slice(2);
const chunks = [];
for await (const c of process.stdin) chunks.push(c);
const detail = Buffer.concat(chunks).toString("utf8");
const e = {
  t: new Date().toISOString(),
  probe: probe ?? "UNTAGGED",
  step: step ?? "-",
  note: note ?? "",
  detail,
};
appendFileSync(join(HERE, "events.ndjson"), JSON.stringify(e) + "\n");
process.stdout.write(`[ev] ${e.probe}/${e.step} recorded (${detail.length} bytes detail)\n`);
