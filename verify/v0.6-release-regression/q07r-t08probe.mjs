// q07r-t08probe.mjs — root posture READONLY leg probe (Q07 release regression evidence)
// Replicates store-single-active.test.ts T08 READONLY leg verbatim and prints
// the exact thrown error so the root-cause statement is grounded.
import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const { SqliteStore } = await import(
  "/home/q07rel/runx-q07rel/packages/control-plane/src/store/sqlite.ts"
);

console.log("probe uid=", typeof process.getuid === "function" ? process.getuid() : "n/a");
const dir = mkdtempSync(join(tmpdir(), "q07r-t08-"));
const ro = join(dir, "readonly.sqlite");
const seed = new SqliteStore(ro);
seed.close();
chmodSync(ro, 0o444);
console.log("mode after chmod:", (await import("node:fs")).statSync(ro).mode.toString(8));
try {
  const s = new SqliteStore(ro);
  console.log("NO_THROW: SqliteStore constructed on 0o444 file as uid", process.getuid());
  s.close();
} catch (err) {
  console.log("THROWN name=", err?.name);
  console.log("THROWN message=", err?.message);
  console.log("THROWN errcode=", err?.errcode, "code=", err?.code, "errno=", err?.errno);
} finally {
  chmodSync(ro, 0o666);
  rmSync(dir, { recursive: true, force: true });
}
