// Q8: release worker A via MCP; provider-absence census.
import { ev, cpCmd, rpc, REGION, loadState, saveState } from "./lib.mjs";

const { workerA } = loadState();
if (!workerA?.lease) throw new Error("workerA lease missing");

const rel = await cpCmd([
  "set -eu",
  `node /root/mcpcall.mjs tools/call '{"name":"worker_release","arguments":{"lease_id":"${workerA.lease}"}}' | head -c 200; echo`,
].join("\n"), 300);
console.log(rel.out.split("\n").slice(-2).join(" "));
ev("worker-a-release", {});

// absence: poll DescribeInstances until the resource id is gone (spot recycling)
let gone = false;
for (let i = 0; i < 24; i++) {
  await new Promise(r => setTimeout(r, 10000));
  const st = await rpc({ Action: "DescribeInstances", RegionId: REGION, PageSize: "50", PageNumber: "1" });
  const all = st.Instances?.Instance ?? [];
  const still = all.find(x => x.InstanceId === workerA.rid);
  const others = all.filter(x => x.InstanceId !== "i-t4nd1htrqu17ji83hydq");
  if (!still) {
    gone = true;
    if (others.length) console.log("NOTE other instances present:", others.map(o => o.InstanceId).join(","));
    break;
  }
}
ev("worker-a-absent", { gone, rid: workerA.rid });
saveState({ ...loadState(), workerAGone: gone });
if (!gone) { console.error("WORKER_A_STILL_PRESENT"); process.exit(1); }
console.log("WORKER_A_ABSENT_OK");
