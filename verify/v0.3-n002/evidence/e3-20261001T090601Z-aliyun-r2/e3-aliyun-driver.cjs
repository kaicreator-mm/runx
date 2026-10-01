// N002 E3 real-Aliyun validation driver — provisioning/lifecycle only.
// No secrets printed. All output is sanitized JSON (ids, statuses, timestamps).
// Run: node e3-aliyun-driver.cjs <subcommand> [args]
// Credentials: env ALIBABA_CLOUD_ACCESS_KEY_ID / ALIBABA_CLOUD_ACCESS_KEY_SECRET (never logged).
const { createRequire } = require("node:module");
const https = require("node:https");
const net = require("node:net");
const crypto = require("node:crypto");
const fs = require("node:fs");

// Resolve the @alicloud SDK from the repo workspace (packages/provider-aliyun
// carries the declared dependency; resolution anchored there without placing
// any file inside the package).
const req = createRequire("C:/Dev/xCode/runx-n002e3-wt/packages/provider-aliyun/package.json");

const REGION = "ap-southeast-1";
const ZONE = "ap-southeast-1c";
const IMAGE_ID = "m-t4ng42o9z10bduq9pptx"; // I001 R2 retained proven image
const VPC_ID = "vpc-t4nvz420u7y07ydewkw7w"; // I001 R2 retained VPC
const VSWITCH_ID = "vsw-t4n0wo1z0aak5mn176h5r"; // I001 R2 retained vSwitch
const INSTANCE_TYPE = "ecs.e-c1m2.large"; // I001 R2 instance type
const OSS_BUCKET = "spotpick-ecf-img";
const OSS_OBJECT =
  "ecf-i001/055689cd91a9c3fb8c8ace215e70583bf0d9ebab/ecf-alpine-local.qcow2";
const EXPECTED_OSS_TOTAL_BYTES = 413611008; // I001 R2 oss-digest record

function client() {
  const ECS = req("@alicloud/ecs20140526");
  const OpenApi = req("@alicloud/openapi-client");
  const Client = ECS.default ?? ECS;
  const m = ECS.models ?? req("@alicloud/ecs20140526/dist/models/model");
  const c = new Client(
    new (OpenApi.default?.Config ?? OpenApi.Config)({
      accessKeyId: process.env.ALIBABA_CLOUD_ACCESS_KEY_ID,
      accessKeySecret: process.env.ALIBABA_CLOUD_ACCESS_KEY_SECRET,
      regionId: REGION,
    }),
  );
  return { c, m };
}

async function ecs(request, fnName) {
  const { c, m } = client();
  const resp = await c[fnName](new m[request.req](request.body ?? {}));
  return resp.body ?? {};
}

// --- subcommands -------------------------------------------------------------

async function imageInfo() {
  const b = await ecs(
    { req: "DescribeImagesRequest", body: { regionId: REGION, imageId: IMAGE_ID } },
    "describeImages",
  );
  const img = (b.images?.image ?? [])[0] ?? null;
  console.log(
    JSON.stringify(
      {
        subcommand: "image-info",
        imageId: IMAGE_ID,
        found: !!img,
        status: img?.status ?? null,
        creationTime: img?.creationTime ?? null,
        osType: img?.osType ?? null,
        architecture: img?.architecture ?? null,
        sizeGb: img?.size ?? null,
        isCopied: img?.isCopied ?? null,
      },
      null,
      2,
    ),
  );
}

// OSS availability check WITHOUT downloading the object: V1-signed ranged GET
// bytes=0-0; records only status + total size from Content-Range. Body (1 byte)
// is discarded, never printed.
async function ossCheck() {
  const key = process.env.ALIBABA_CLOUD_ACCESS_KEY_ID;
  const secret = process.env.ALIBABA_CLOUD_ACCESS_KEY_SECRET;
  if (!key || !secret) {
    console.log(JSON.stringify({ subcommand: "oss-check", result: "SKIP", reason: "no credentials" }));
    return;
  }
  const date = new Date().toUTCString();
  const resource = `/${OSS_BUCKET}/${OSS_OBJECT}`;
  const stringToSign = `GET\n\n\n${date}\n${resource}`;
  const sig = crypto.createHmac("sha1", secret).update(stringToSign).digest("base64");
  const host = `${OSS_BUCKET}.oss-${REGION}.aliyuncs.com`;
  await new Promise((resolve) => {
    const r = https.request(
      { host, port: 443, path: `/${OSS_OBJECT}`, method: "GET", headers: { Date: date, Range: "bytes=0-0", Authorization: `OSS ${key}:${sig}` } },
      (res) => {
        const contentRange = res.headers["content-range"] ?? null; // e.g. bytes 0-0/413611008
        const total = contentRange ? Number(String(contentRange).split("/")[1]) : null;
        res.resume(); // discard bytes — never recorded
        console.log(
          JSON.stringify(
            {
              subcommand: "oss-check",
              result: res.statusCode === 206 || res.statusCode === 200 ? "AVAILABLE" : `HTTP_${res.statusCode}`,
              httpStatus: res.statusCode,
              totalBytes: total,
              totalMatchesI001Record: total === EXPECTED_OSS_TOTAL_BYTES,
              contentType: res.headers["content-type"] ?? null,
              etagPresent: !!res.headers.etag,
              note: "ranged GET bytes=0-0; response body discarded, never recorded",
            },
            null,
            2,
          ),
        );
        resolve();
      },
    );
    r.on("error", (e) => {
      console.log(JSON.stringify({ subcommand: "oss-check", result: "ERROR", reason: String(e.message).slice(0, 120) }));
      resolve();
    });
    r.end();
  });
}

async function sgCreate(name) {
  const { c, m } = client();
  const cr = await c.createSecurityGroup(
    new m.CreateSecurityGroupRequest({ regionId: REGION, vpcId: VPC_ID, securityGroupName: name, description: "N002 E3 validation - temporary" }),
  );
  const sgId = cr.body?.securityGroupId;
  // Ingress: SSH from the current validation egress /32 only.
  await c.authorizeSecurityGroup(
    new m.AuthorizeSecurityGroupRequest({
      regionId: REGION,
      securityGroupId: sgId,
      ipProtocol: "tcp",
      portRange: "22/22",
      sourceCidrIp: `${process.env.E3_SSH_SOURCE_IP ?? "45.192.138.169"}/32`,
      description: "E3 break-glass SSH (temporary)",
    }),
  );
  // Egress: bounded set the validation needs (proxy target 80/443, DNS 53). No
  // blanket allow: metadata endpoint reachability from the HOST is not needed.
  for (const [proto, port] of [
    ["tcp", "80/80"],
    ["tcp", "443/443"],
    ["udp", "53/53"],
    ["tcp", "53/53"],
  ]) {
    await c.authorizeSecurityGroupEgress(
      new m.AuthorizeSecurityGroupEgressRequest({
        regionId: REGION,
        securityGroupId: sgId,
        ipProtocol: proto,
        portRange: port,
        destCidrIp: "0.0.0.0/0",
        description: "E3 bounded egress (temporary)",
      }),
    );
  }
  console.log(JSON.stringify({ subcommand: "sg-create", securityGroupId: sgId, vpcId: VPC_ID, ingress: ["tcp/22 from validation-egress/32"], egress: ["tcp/80", "tcp/443", "udp/53", "tcp/53"] }, null, 2));
}

async function sgAuthorizeIngress(sgId, cidr32) {
  const { c, m } = client();
  await c.authorizeSecurityGroup(
    new m.AuthorizeSecurityGroupRequest({
      regionId: REGION, securityGroupId: sgId, ipProtocol: "tcp", portRange: "22/22", sourceCidrIp: cidr32,
      description: "E3 break-glass SSH rotated (temporary)",
    }),
  );
  console.log(JSON.stringify({ subcommand: "sg-authorize-ingress", securityGroupId: sgId, sourceCidrIp: cidr32 }));
}

async function sgDescribe(sgId) {
  const b = await ecs({ req: "DescribeSecurityGroupsRequest", body: { regionId: REGION, securityGroupId: sgId } }, "describeSecurityGroups");
  console.log(JSON.stringify({ subcommand: "sg-describe", body: b }, null, 2));
}

async function sgRules(sgId) {
  const b = await ecs(
    { req: "DescribeSecurityGroupAttributeRequest", body: { regionId: REGION, securityGroupId: sgId, direction: "all" } },
    "describeSecurityGroupAttribute",
  );
  console.log(JSON.stringify({ subcommand: "sg-rules", securityGroupId: sgId, permissions: b.permissions?.permission ?? [] }, null, 2));
}

async function run(sgId, name, hostname, userdataPath) {
  const { c, m } = client();
  const userData = fs.readFileSync(userdataPath, "utf8");
  const ri = await c.runInstances(
    new m.RunInstancesRequest({
      regionId: REGION,
      zoneId: ZONE,
      imageId: IMAGE_ID,
      instanceType: INSTANCE_TYPE,
      securityGroupId: sgId,
      vSwitchId: VSWITCH_ID,
      instanceChargeType: "PostPaid",
      internetChargeType: "PayByTraffic",
      internetMaxBandwidthOut: 5,
      instanceName: name,
      hostName: hostname,
      amount: 1,
      userData: Buffer.from(userData, "utf8").toString("base64"),
    }),
  );
  const instanceId = ri.body?.instanceIdSets?.instanceIdSet?.[0] ?? null;
  console.log(JSON.stringify({ subcommand: "run", requestId: ri.body?.requestId, instanceId, zoneId: ZONE, imageId: IMAGE_ID, instanceType: INSTANCE_TYPE, vSwitchId: VSWITCH_ID, securityGroupId: sgId, instanceName: name }));
  if (!instanceId) process.exit(1);
}

async function waitRunning(instanceId, timeoutS = 180) {
  const { c, m } = client();
  const t0 = Date.now();
  for (;;) {
    const st = await c.describeInstanceStatus(new m.DescribeInstanceStatusRequest({ regionId: REGION, instanceId: [instanceId] }));
    const s = (st.body?.instanceStatuses?.instanceStatus ?? [])[0];
    if (s?.status === "Running") {
      console.log(JSON.stringify({ subcommand: "wait-running", instanceId, status: "Running", waitedS: Math.round((Date.now() - t0) / 1000) }));
      return;
    }
    if (Date.now() - t0 > timeoutS * 1000) {
      console.log(JSON.stringify({ subcommand: "wait-running", instanceId, status: s?.status ?? "unknown", result: "TIMEOUT" }));
      process.exit(1);
    }
    await new Promise((r) => setTimeout(r, 5000));
  }
}

async function describe(instanceId) {
  const b = await ecs({ req: "DescribeInstancesRequest", body: { regionId: REGION, instanceIds: JSON.stringify([instanceId]) } }, "describeInstances");
  const i = (b.instances?.instance ?? [])[0] ?? null;
  console.log(
    JSON.stringify(
      {
        subcommand: "describe",
        instanceId,
        found: !!i,
        status: i?.status ?? null,
        creationTime: i?.creationTime ?? null,
        expiredTime: i?.expiredTime ?? null,
        instanceType: i?.instanceType ?? null,
        imageId: i?.imageId ?? null,
        zoneId: i?.zoneId ?? null,
        vpcId: i?.vpcAttributes?.vpcId ?? null,
        vSwitchId: i?.vpcAttributes?.vSwitchId ?? null,
        privateIpAddress: i?.vpcAttributes?.privateIpAddress?.ipAddress?.[0] ?? null,
        publicIpAddress: i?.publicIpAddress?.ipAddress?.[0] ?? null,
        instanceName: i?.instanceName ?? null,
        hostName: i?.hostName ?? null,
        securityGroupIds: i?.securityGroupIds?.securityGroupId ?? [],
        chargeType: i?.instanceChargeType ?? null,
      },
      null,
      2,
    ),
  );
}

async function attr(instanceId) {
  // Primary provider record: DescribeInstanceAttribute CreationTime (I001 R2 discipline).
  const b = await ecs({ req: "DescribeInstanceAttributeRequest", body: { regionId: REGION, instanceId } }, "describeInstanceAttribute");
  console.log(
    JSON.stringify(
      {
        subcommand: "attr",
        instanceId: b.instanceId,
        creationTime: b.creationTime,
        instanceType: b.instanceType,
        imageId: b.imageId,
        zoneId: b.zoneId,
        instanceName: b.instanceName,
        hostname: b.hostName,
        securityGroupIds: b.securityGroupIds?.securityGroupId ?? [],
        vpcId: b.vpcAttributes?.vpcId ?? null,
        vSwitchId: b.vpcAttributes?.vSwitchId ?? null,
        privateIp: b.vpcAttributes?.privateIpAddress?.ipAddress?.[0] ?? null,
        publicIp: b.publicIpAddress?.ipAddress?.[0] ?? null,
        status: b.status,
      },
      null,
      2,
    ),
  );
}

async function waitSsh(ip, timeoutS = 300) {
  const t0 = Date.now();
  for (;;) {
    const ok = await new Promise((resolve) => {
      const s = net.connect({ host: ip, port: 22, timeout: 5000 }, () => { s.destroy(); resolve(true); });
      s.on("error", () => resolve(false));
      s.on("timeout", () => { s.destroy(); resolve(false); });
    });
    if (ok) {
      console.log(JSON.stringify({ subcommand: "wait-ssh", ip, port22Open: true, waitedS: Math.round((Date.now() - t0) / 1000) }));
      return;
    }
    if (Date.now() - t0 > timeoutS * 1000) {
      console.log(JSON.stringify({ subcommand: "wait-ssh", ip, port22Open: false, result: "TIMEOUT" }));
      process.exit(1);
    }
    await new Promise((r) => setTimeout(r, 5000));
  }
}

async function terminate(instanceId) {
  const { c, m } = client();
  const t0 = Date.now();
  let rc = null;
  try {
    const r = await c.deleteInstance(new m.DeleteInstanceRequest({ regionId: REGION, instanceId, force: true }));
    rc = { requestId: r.body?.requestId };
  } catch (e) {
    console.log(JSON.stringify({ subcommand: "terminate", instanceId, result: "DELETE_CALL_ERROR", reason: String(e.message).split("\n")[0].slice(0, 160) }));
    process.exit(1);
  }
  for (;;) {
    const b = await ecs({ req: "DescribeInstancesRequest", body: { regionId: REGION, instanceIds: JSON.stringify([instanceId]) } }, "describeInstances");
    const found = (b.instances?.instance ?? []).length > 0;
    if (!found) {
      console.log(JSON.stringify({ subcommand: "terminate", instanceId, result: "RELEASED", waitedS: Math.round((Date.now() - t0) / 1000), deleteRequestId: rc.requestId }));
      return;
    }
    if (Date.now() - t0 > 300_000) {
      console.log(JSON.stringify({ subcommand: "terminate", instanceId, result: "STILL_PRESENT", waitedS: Math.round((Date.now() - t0) / 1000) }));
      process.exit(1);
    }
    await new Promise((r) => setTimeout(r, 8000));
  }
}

async function sgDelete(sgId) {
  const { c, m } = client();
  try {
    const r = await c.deleteSecurityGroup(new m.DeleteSecurityGroupRequest({ regionId: REGION, securityGroupId: sgId }));
    console.log(JSON.stringify({ subcommand: "sg-delete", securityGroupId: sgId, result: "DELETED", requestId: r.body?.requestId }));
  } catch (e) {
    console.log(JSON.stringify({ subcommand: "sg-delete", securityGroupId: sgId, result: "ERROR", reason: String(e.message).split("\n")[0].slice(0, 160) }));
    process.exit(1);
  }
}

async function finalState() {
  const { c, m } = client();
  const mine = await c.describeInstances(new m.DescribeInstancesRequest({ regionId: REGION, instanceName: "e3-n002", pageSize: 50 }));
  const insts = (mine.body?.instances?.instance ?? []).map((i) => ({
    instanceId: i.instanceId, name: i.instanceName, status: i.status, creationTime: i.creationTime, publicIp: i.publicIpAddress?.ipAddress?.[0] ?? null,
  }));
  const sgs = await c.describeSecurityGroups(new m.DescribeSecurityGroupsRequest({ regionId: REGION, pageSize: 50 }));
  const groups = (sgs.body?.securityGroups?.securityGroup ?? [])
    .filter((g) => String(g.securityGroupName ?? "").startsWith("e3-n002") || String(g.description ?? "").includes("E3 validation"))
    .map((g) => ({ securityGroupId: g.securityGroupId, name: g.securityGroupName, description: g.description, creationTime: g.creationTime }));
  const imgs = await c.describeImages(new m.DescribeImagesRequest({ regionId: REGION, imageId: IMAGE_ID }));
  const img = (imgs.body?.images?.image ?? [])[0];
  console.log(
    JSON.stringify(
      {
        subcommand: "final-state",
        at: new Date().toISOString(),
        e3InstancesRemaining: insts,
        e3SecurityGroupsRemaining: groups,
        retainedI001Image: { imageId: IMAGE_ID, status: img?.status ?? "NOT_FOUND" },
      },
      null,
      2,
    ),
  );
}

// --- dispatch ----------------------------------------------------------------

const [, , cmd, ...args] = process.argv;
const subcommands = {
  "image-info": imageInfo,
  "oss-check": ossCheck,
  "sg-create": () => sgCreate(args[0]),
  "sg-authorize-ingress": () => sgAuthorizeIngress(args[0], args[1]),
  "sg-describe": () => sgDescribe(args[0]),
  "sg-rules": () => sgRules(args[0]),
  "run": () => run(args[0], args[1], args[2], args[3]),
  "wait-running": () => waitRunning(args[0]),
  "describe": () => describe(args[0]),
  "attr": () => attr(args[0]),
  "wait-ssh": () => waitSsh(args[0]),
  "terminate": () => terminate(args[0]),
  "sg-delete": () => sgDelete(args[0]),
  "final-state": finalState,
};
if (!cmd || !subcommands[cmd]) {
  console.error("usage: e3-aliyun-driver.cjs <" + Object.keys(subcommands).join("|") + "> [args]");
  process.exit(2);
}
subcommands[cmd]().catch((e) => {
  console.log(JSON.stringify({ subcommand: cmd, result: "FATAL", reason: String(e?.message ?? e).split("\n")[0].slice(0, 200) }));
  process.exit(1);
});
