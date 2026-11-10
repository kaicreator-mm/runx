import { rpc, ev, sleep } from "./aliyun.mjs";
await rpc({ Action: "RebootInstance", RegionId: "ap-southeast-1", InstanceId: "i-t4nd1htrqu17ji83hydq", Force: "false" });
ev("cell_reboot", {});
for (let i = 0; i < 30; i++) {
  await sleep(10_000);
  const d = await rpc({ Action: "DescribeInstanceStatus", RegionId: "ap-southeast-1", InstanceId: "i-t4nd1htrqu17ji83hydq" });
  const st = d.InstanceStatuses?.InstanceStatus?.[0]?.Status;
  process.stdout.write(st + " ");
  if (st === "Running") break;
}
console.log();
