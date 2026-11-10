import { rpc, ev } from "./aliyun.mjs";
for (const port of ["22", "3128"]) {
  try {
    await rpc({ Action: "AuthorizeSecurityGroup", RegionId: "ap-southeast-1", SecurityGroupId: "sg-t4nbcue6ky47lj4pcw4m",
      "Permissions.1.IpProtocol": "TCP", "Permissions.1.PortRange": `${port}/${port}`,
      "Permissions.1.SourceCidrIp": "172.30.0.0/24", "Permissions.1.Policy": "Accept",
      "Permissions.1.Description": "i637-e3 cell ssh/proxy from cellnet" });
    console.log("added", port);
  } catch (e) { console.log(port, String(e).slice(0, 80)); }
}
ev("cellsg_added", {});
