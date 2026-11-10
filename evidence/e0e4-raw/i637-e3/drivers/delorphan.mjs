import { rpc, ev, sleep } from "./aliyun.mjs";
const iid = "i-t4n5ixgk0zqx16hwa2qn";
try {
  await rpc({ Action: "StopInstance", RegionId: "ap-southeast-1", InstanceId: iid, Force: "true" });
} catch (e) { console.log("stop:", String(e).slice(0, 80)); }
for (let i = 0; i < 20; i++) {
  await sleep(6000);
  try {
    const d = await rpc({ Action: "DescribeInstanceStatus", RegionId: "ap-southeast-1", InstanceId: iid });
    const st = d.InstanceStatuses?.InstanceStatus?.[0]?.Status;
    process.stdout.write(st + " ");
    if (st === "Stopped" || st === "Deleted") break;
  } catch { break; }
}
console.log();
try { await rpc({ Action: "DeleteInstance", RegionId: "ap-southeast-1", InstanceId: iid }); console.log("delete requested"); } catch (e) { console.log(String(e).slice(0, 90)); }
ev("delorphan", {});
