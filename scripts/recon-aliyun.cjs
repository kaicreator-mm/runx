// Aliyun account recon (READ-ONLY) — leftover instances, custom images, VPC/vSwitch/SG inventory.
const ECS = require("@alicloud/ecs20140526");
const Client = ECS.default;
const m = ECS;

const client = new Client(({
  accessKeyId: process.env.ALIBABA_CLOUD_ACCESS_KEY_ID,
  accessKeySecret: process.env.ALIBABA_CLOUD_ACCESS_KEY_SECRET,
  regionId: "cn-hangzhou",
}));

const REGION = process.argv[2] || "cn-hangzhou";

async function main() {
  // 1. Running/active instances (cost leak check) — all states
  const inst = await client.describeInstances(new m.DescribeInstancesRequest({ regionId: REGION, pageSize: 50 }));
  const list = inst.body?.instances?.instance ?? [];
  console.log(`[${REGION}] instances: ${list.length}`);
  for (const i of list) {
    console.log("  -", i.instanceId, i.status, i.instanceType, i.instanceChargeType, i.spotStrategy ?? "", (i.instanceName || ""));
  }
  // 2. Custom images (account-owned; look for spotpick-baked images)
  const imgs = await client.describeImages(new m.DescribeImagesRequest({ regionId: REGION, imageOwnerAlias: "self", pageSize: 50 }));
  const selfImgs = imgs.body?.images?.image ?? [];
  console.log(`[${REGION}] custom images: ${selfImgs.length}`);
  for (const im of selfImgs) console.log("  -", im.imageId, im.imageName, im.osName ?? "", `${im.size}GiB`, im.creationTime);
  // 3. Public ubuntu/aliyun images (candidates for V2 lifecycle verify)
  const pub = await client.describeImages(new m.DescribeImagesRequest({ regionId: REGION, imageOwnerAlias: "system", ostype: "linux", architecture: "x86_64", imageName: "ubuntu_24*", pageSize: 10 }));
  const pubList = (pub.body?.images?.image ?? []).sort((a,b)=> (b.creationTime||"").localeCompare(a.creationTime||""));
  console.log(`[${REGION}] public ubuntu_24 images: ${pubList.length}`);
  for (const im of pubList.slice(0, 3)) console.log("  -", im.imageId, im.imageName, im.creationTime);
  const al3 = await client.describeImages(new m.DescribeImagesRequest({ regionId: REGION, imageOwnerAlias: "system", ostype: "linux", architecture: "x86_64", imageName: "aliyun_3*", pageSize: 10 }));
  const al3List = (al3.body?.images?.image ?? []).sort((a,b)=> (b.creationTime||"").localeCompare(a.creationTime||""));
  console.log(`[${REGION}] public aliyun_3 images: ${al3List.length}`);
  for (const im of al3List.slice(0, 2)) console.log("  -", im.imageId, im.imageName, im.creationTime);
  // 4. VPC inventory
  const vpcs = await client.describeVpcs(new m.DescribeVpcsRequest({ regionId: REGION, pageSize: 20 }));
  const vpcList = vpcs.body?.vpcs?.vpc ?? [];
  console.log(`[${REGION}] vpcs: ${vpcList.length}`);
  for (const v of vpcList) {
    console.log("  -", v.vpcId, v.vpcName || "(unnamed)", v.cidrBlock, v.isDefault ? "DEFAULT" : "");
    const vsw = await client.describeVSwitches(new m.DescribeVSwitchesRequest({ regionId: REGION, vpcId: v.vpcId, pageSize: 30 }));
    for (const s of vsw.body?.vSwitches?.vSwitch ?? []) console.log("      vsw:", s.vSwitchId, s.vSwitchName || "", s.zoneId, s.cidrBlock, s.status);
  }
  // 5. Security groups
  const sgs = await client.describeSecurityGroups(new m.DescribeSecurityGroupsRequest({ regionId: REGION, pageSize: 30 }));
  const sgList = sgs.body?.securityGroups?.securityGroup ?? [];
  console.log(`[${REGION}] security groups: ${sgList.length}`);
  for (const s of sgList) console.log("  -", s.securityGroupId, s.securityGroupName || "", s.vpcId || "", (s.description||"").slice(0,40));
  // 6. Key pairs
  const kps = await client.describeKeyPairs(new m.DescribeKeyPairsRequest({ regionId: REGION, pageSize: 20 }));
  const kpList = kps.body?.keyPairs?.keyPair ?? [];
  console.log(`[${REGION}] key pairs:`, kpList.map(k=>k.keyPairName).join(", ") || "(none)");
  // 7. Account balance hint via spot prices in one zone (sanity: API perms)
  console.log("RESULT: ALIYUN RECON DONE");
}
main().catch(e => { console.log("RECON FAIL:", e.code || e.name, String(e.message).split("\n")[0].slice(0,200)); process.exit(1); });
