import { rpc, ev } from "./aliyun.mjs";
const d = await rpc({ Action: "DescribeInstanceAttribute", RegionId: "ap-southeast-1", InstanceId: "i-t4nd1htrqu17ji83hydq" });
console.log("cell SGs:", JSON.stringify(d.SecurityGroupIds?.SecurityGroupId ?? []));
for (const sg of d.SecurityGroupIds?.SecurityGroupId ?? []) {
  const r = await rpc({ Action: "DescribeSecurityGroupAttribute", RegionId: "ap-southeast-1", SecurityGroupId: sg, Direction: "all" });
  for (const p of r.Permissions?.Permission ?? []) {
    console.log(`${sg} ${p.Direction} ${p.IpProtocol}/${p.PortRange} ${p.SourceCidrIp ?? p.DestCidrIp ?? ""} ${p.Policy}`);
  }
}
ev("cellsg_check", {});
