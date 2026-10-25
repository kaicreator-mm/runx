import { existsSync, writeFileSync } from "node:fs";
import { runV06SshWatchdogChild } from "../../../src/v06-ssh-watchdog-child.ts";

const [runDir, loaderStartedPath, releaseLoaderPath, resultPath] = process.argv.slice(2);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const io = {
  send() {},
  onMessage() {},
  onDisconnect() {},
};
const result = await runV06SshWatchdogChild({
  run_id: "wd-early-stop",
  run_dir: runDir,
  heartbeat_ms: 250,
  request_timeout_ms: 800,
  sweep_interval_ms: 200,
  sweep_batch_limit: 8,
  driver_module_path: runDir + "/unused-driver.mjs",
}, io, async () => {
  writeFileSync(loaderStartedPath, "1");
  while (!existsSync(releaseLoaderPath)) await sleep(10);
  return {
    async attestUnit() { return false; },
    async unitAlive() { return false; },
    async terminateUnit() { return "ALREADY_GONE"; },
  };
});
writeFileSync(resultPath, JSON.stringify(result));
