// Read-only credential/permission smoke test — Aliyun ECS.
// Run from packages/provider-aliyun so the SDK resolves. No secrets printed.
async function main() {
  const key = process.env.ALIBABA_CLOUD_ACCESS_KEY_ID;
  const secret = process.env.ALIBABA_CLOUD_ACCESS_KEY_SECRET;
  if (!key || !secret) {
    console.log("RESULT: SKIP (no credentials in env)");
    return;
  }
  console.log("credential id prefix:", key.slice(0, 6) + "****");
  const ECS = require("@alicloud/ecs20140526");
  const OpenApi = require("@alicloud/openapi-client");
  const Client = ECS.default ?? ECS;
  const client = new Client(
    new (OpenApi.default?.Config ?? OpenApi.Config)({
      accessKeyId: key,
      accessKeySecret: secret,
      regionId: "cn-hangzhou",
    }),
  );
  try {
    const m = ECS.models ?? require("@alicloud/ecs20140526/dist/models/model");
    const resp = await client.describeRegions(new m.DescribeRegionsRequest({}));
    const regions = resp.body?.regions?.region ?? [];
    console.log("DescribeRegions OK — regions:", regions.length);
    const resp2 = await client.describeInstanceTypes(
      new m.DescribeInstanceTypesRequest({
        minimumCpuCoreCount: 2,
        maximumCpuCoreCount: 4,
        cpuArchitecture: "X86",
        maxResults: 10,
      }),
    );
    const types = resp2.body?.instanceTypes?.instanceType ?? [];
    console.log("DescribeInstanceTypes OK — sample count:", types.length);
    if (types[0]) console.log("sample type:", types[0].instanceTypeId, types[0].cpuCoreCount, "cores");
    console.log("RESULT: ALIYUN READ-ONLY SMOKE PASS");
  } catch (err) {
    console.log("RESULT: FAIL —", err.code || err.name, "—", String(err.message).split("\n")[0].slice(0, 200));
  }
}
main();
