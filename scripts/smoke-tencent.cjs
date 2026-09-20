// Read-only credential/permission smoke test — Tencent CVM.
// Run from packages/provider-tencent so the SDK resolves. No secrets printed.
const tc = require("tencentcloud-sdk-nodejs-cvm");
const CvmClient = tc.cvm.v20170312.Client;

async function main() {
  const secretId = process.env.TENCENT_CLOUD_ACCESS_KEY_ID;
  const secretKey = process.env.TENCENT_CLOUD_ACCESS_KEY_SECRET;
  if (!secretId || !secretKey) {
    console.log("RESULT: SKIP (no credentials in env)");
    return;
  }
  console.log("credential id prefix:", secretId.slice(0, 8) + "****");
  const client = new CvmClient({
    credential: { secretId, secretKey },
    region: "ap-guangzhou",
    profile: { signMethod: "HmacSHA256", httpProfile: { reqMethod: "POST" } },
  });
  try {
    const zones = await client.DescribeZones();
    console.log("DescribeZones OK — total zones:", zones.TotalCount);
    const cfgs = await client.DescribeInstanceTypeConfigs({ Limit: 5 });
    console.log("DescribeInstanceTypeConfigs OK — total types:", cfgs.TotalCount);
    const first = (cfgs.InstanceTypeConfigSet || [])[0];
    if (first) console.log("sample type:", first.InstanceType, first.CPU, "cores", first.Memory, "GiB");
    console.log("RESULT: TENCENT READ-ONLY SMOKE PASS");
  } catch (err) {
    console.log("RESULT: FAIL —", err.code || err.name, "—", String(err.message).split("\n")[0].slice(0, 200));
  }
}
main();
