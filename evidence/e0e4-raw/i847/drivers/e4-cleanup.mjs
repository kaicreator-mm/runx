// E4: bounded teardown — release worker B, shred secrets, stop serve, stop Cell.
const { cpCmd, rpc, REGION, CP_INSTANCE } = await import("file:///C:/xDev/kAiCreator/_tmp/i637-e3/aliyun.mjs");

const rel = await cpCmd(`node /root/mcpcall.mjs tools/call '{"name":"worker_release","arguments":{"lease_id":"lease-fb6e0116-98f9-4793-863c-097930f18b36"}}' | head -c 200; echo`, 180);
console.log("RELEASE B:", rel.out.split("\n").slice(-2).join(" "));

// shred cell-side staging secrets + stop serve before powering off
const clean = await cpCmd([
  "shred -u /root/i847-ssh 2>/dev/null || rm -f /root/i847-ssh",
  "rm -f /root/ds.env /root/stage.mjs /root/mcpcall.mjs /tmp/taskA*.json /tmp/taskB*.json /tmp/wA2*.json /tmp/r*.json",
  "systemctl stop i847-serve",
  "rm -f /root/i847.env",
  "echo CELL_CLEANED",
].join("\n"), 120);
console.log(clean.out.split("\n").slice(-2).join("\n"));

// workers: verify provider recycling kicked in for A and B
const st = await rpc({ Action: "DescribeInstances", RegionId: REGION, PageSize: "50", PageNumber: "1" });
for (const i of st.Instances?.Instance ?? []) {
  if (i.InstanceId !== CP_INSTANCE) console.log("worker", i.InstanceId, i.Status);
}
console.log("CELL remains:", (st.Instances?.Instance ?? []).some(i => i.InstanceId === CP_INSTANCE) ? "present" : "MISSING");
