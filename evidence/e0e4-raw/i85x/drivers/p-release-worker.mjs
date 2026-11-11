// probe: release the current worker via MCP (idempotent), poll provider absence
import { ev, cpCmd, rpc, REGION, loadState, saveState } from "./lib.mjs";
const st = loadState();
if (!st.worker?.lease) throw new Error("no worker in state");
const rel = await cpCmd([
  "set -eu",
  `node /root/mcpcall.mjs tools/call '{"name":"worker_release","arguments":{"lease_id":"${st.worker.lease}"}}' | head -c 200; echo`,
  "echo RELEASE_CALLED",
].join("\n"), 300);
console.log(rel.out.split("\n").slice(-2).join(" "));
ev("worker-release-pre-redeploy", {});
let gone = false;
for (let i = 0; i < 24; i++) {
  await new Promise(r => setTimeout(r, 10000));
  const inst = await rpc({ Action: "DescribeInstances", RegionId: REGION, PageSize: "50", PageNumber: "1" });
  if (!(inst.Instances?.Instance ?? []).find(x => x.InstanceId === st.worker.rid)) { gone = true; break; }
}
ev("worker-absent-pre-redeploy", { gone });
saveState({ ...st, worker: null });
if (!gone) { console.error("WORKER_STILL_PRESENT"); process.exit(1); }
console.log("RELEASED_OK");
