/**
 * Process-tree fixture for the descendant-cleanup regression: spawns a
 * long-lived grandchild node process, records its pid, and stays alive until
 * killed. The grandchild is deliberately NOT detached from this parent so it
 * shares the parent's fate only when the killer targets the whole tree.
 */
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";

const pidFile = process.argv[2];
if (pidFile == null || pidFile === "") {
  console.error("usage: spawns-descendant.mjs <pid-file>");
  process.exit(2);
}

const grandchild = spawn(process.execPath, ["-e", "setInterval(() => {}, 250)"], {
  stdio: "ignore",
});
writeFileSync(pidFile, String(grandchild.pid));
setInterval(() => {}, 250);
