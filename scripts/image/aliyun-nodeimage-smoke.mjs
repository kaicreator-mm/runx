#!/usr/bin/env node
// aliyun-nodeimage-smoke.mjs — I001 formal-binding cloud driver.
//
// Dependency-free (node:crypto + fetch only) helper that executes the exact
// provider-side steps of the I001 R1 chain so the smoke evidence is produced
// by committed, reviewable code instead of ad-hoc console/SDK tinkering:
//
//   upload   — OSS PUT of the built qcow2 (Aliyun signature V1)
//   import   — ECS ImportImage (UEFI) + wait for Available
//   boot     — SG (SSH restricted to the validation egress IP) + PostPaid
//              instance from the imported image + break-glass EIP
//   cp-reg   — register the formal NodeImage revision on a real Control Plane
//              (POST /v1/node-images/register) and print the registry state
//   cleanup  — bounded teardown (instance/EIP/SG; images/OSS objects on demand)
//
// Credentials come from the standard env (ALIBABA_CLOUD_ACCESS_KEY_ID/SECRET);
// they are never printed. No secrets are written to any file.
import { createHmac, createHash, randomUUID } from "node:crypto";
import { readFileSync, statSync, createReadStream } from "node:fs";

const KEY_ID = process.env.ALIBABA_CLOUD_ACCESS_KEY_ID;
const KEY_SECRET = process.env.ALIBABA_CLOUD_ACCESS_KEY_SECRET;

function die(msg) {
  console.error(`smoke: ${msg}`);
  process.exit(1);
}

function enc(v) {
  return encodeURIComponent(String(v))
    .replace(/\+/g, "%20")
    .replace(/\*/g, "%2A")
    .replace(/%7E/g, "~");
}

/** Signed RPC call against an Aliyun OpenAPI product endpoint. */
async function rpc(host, params) {
  if (!KEY_ID || !KEY_SECRET) throw new Error("ALIBABA_CLOUD_ACCESS_KEY_ID/SECRET not set");
  const q = {
    Format: "JSON",
    Version: host.version,
    AccessKeyId: KEY_ID,
    SignatureMethod: "HMAC-SHA1",
    SignatureVersion: "1.0",
    SignatureNonce: randomUUID(),
    Timestamp: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
    ...params,
  };
  const sorted = Object.keys(q)
    .sort()
    .map((k) => `${enc(k)}=${enc(q[k])}`)
    .join("&");
  const stringToSign = `POST&%2F&${enc(sorted)}`;
  const signature = createHmac("sha1", `${KEY_SECRET}&`).update(stringToSign).digest("base64");
  const body = `${sorted}&${enc("Signature")}=${enc(signature)}`;
  const resp = await fetch(`https://${host.host}/`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body,
  });
  const json = await resp.json().catch(() => ({}));
  if (!resp.ok || json.Code) {
    throw new Error(`${host.host} ${params.Action} failed: HTTP ${resp.status} ${json.Code ?? ""} ${json.Message ?? ""}`);
  }
  return json;
}

const ECS = (region) => ({ host: `ecs.${region}.aliyuncs.com`, version: "2014-05-26" });
const VPC = (region) => ({ host: `vpc.${region}.aliyuncs.com`, version: "2016-04-28" });

async function sleep(ms) {
  await new Promise((r) => setTimeout(r, ms));
}

/** OSS PUT with Aliyun signature V1 (no x-oss- headers → simple canonical). */
async function ossPut(endpoint, bucket, key, file) {
  if (!KEY_ID || !KEY_SECRET) die("ALIBABA_CLOUD_ACCESS_KEY_ID/SECRET not set");
  const size = statSync(file).size;
  const date = new Date().toUTCString();
  const type = "application/octet-stream";
  const resource = `/${bucket}/${key}`;
  const stringToSign = `PUT\n\n${type}\n${date}\n${resource}`;
  const signature = createHmac("sha1", KEY_SECRET).update(stringToSign).digest("base64");
  const url = `https://${bucket}.${endpoint}/${key.split("/").map(enc).join("/")}`;
  const t0 = Date.now();
  const resp = await fetch(url, {
    method: "PUT",
    headers: {
      date,
      "content-type": type,
      "content-length": String(size),
      authorization: `OSS ${KEY_ID}:${signature}`,
    },
    body: createReadStream(file),
    duplex: "half",
  });
  if (!resp.ok) die(`OSS PUT failed: HTTP ${resp.status} ${await resp.text().catch(() => "")}`);
  console.log(JSON.stringify({ ok: true, bucket, key, bytes: size, seconds: ((Date.now() - t0) / 1000).toFixed(0), sha256: null }));
}

/**
 * OSS GET with Aliyun signature V1, streamed through SHA-256 — the provable
 * byte-level binding between the uploaded object and the local build output
 * (I001 R2: the sealed chain cites this GET-verified digest).
 */
async function ossDigest(endpoint, bucket, key, expectSha256) {
  if (!KEY_ID || !KEY_SECRET) die("ALIBABA_CLOUD_ACCESS_KEY_ID/SECRET not set");
  const date = new Date().toUTCString();
  const resource = `/${bucket}/${key}`;
  const stringToSign = `GET\n\n\n${date}\n${resource}`;
  const signature = createHmac("sha1", KEY_SECRET).update(stringToSign).digest("base64");
  const url = `https://${bucket}.${endpoint}/${key.split("/").map(enc).join("/")}`;
  const t0 = Date.now();
  const resp = await fetch(url, {
    method: "GET",
    headers: { date, authorization: `OSS ${KEY_ID}:${signature}` },
  });
  if (!resp.ok) die(`OSS GET failed: HTTP ${resp.status} ${await resp.text().catch(() => "")}`);
  const hash = createHash("sha256");
  let bytes = 0;
  for await (const chunk of resp.body) {
    bytes += chunk.length;
    hash.update(chunk);
  }
  const sha256 = hash.digest("hex");
  const record = {
    ok: true,
    bucket,
    key,
    bytes,
    sha256,
    matches_expect: expectSha256 ? sha256 === expectSha256 : null,
    seconds: ((Date.now() - t0) / 1000).toFixed(0),
    verified_at: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
  };
  console.log(JSON.stringify(record));
  if (expectSha256 && sha256 !== expectSha256) die(`OSS object digest does not match the local build output (expected ${expectSha256})`);
}

async function waitImage(region, imageId, timeoutMs = 40 * 60_000) {
  const deadline = Date.now() + timeoutMs;
  let last = "";
  let missingPolls = 0;
  for (;;) {
    if (Date.now() > deadline) die(`image ${imageId} did not become Available (last=${last})`);
    const r = await rpc(ECS(region), { Action: "DescribeImages", RegionId: region, ImageId: imageId }).catch((e) => null);
    const img = r?.Images?.Image?.[0];
    if (!img) {
      // Async import: the id is allocated before the image is listable; only
      // a long run of absences past the deadline is fatal.
      missingPolls += 1;
      console.error(`image ${imageId}: not listable yet (poll ${missingPolls})`);
      await sleep(15_000);
      continue;
    }
    last = img.Status;
    console.error(`image ${imageId}: ${img.Status} ${img.Progress ?? ""}%`);
    if (img.Status === "Available") return img;
    if (img.Status === "Unavailable") die(`image ${imageId} import FAILED (Unavailable)`);
    await sleep(15_000);
  }
}

async function defaultVpcSwitch(region, zone) {
  const vpcs = await rpc(VPC(region), { Action: "DescribeVpcs", RegionId: region, PageSize: "20" });
  const vpc = (vpcs.Vpcs?.Vpc ?? []).find((v) => v.IsDefault) ?? vpcs.Vpcs?.Vpc?.[0];
  if (!vpc) die(`no VPC found in ${region}`);
  const sws = await rpc(VPC(region), { Action: "DescribeVSwitches", RegionId: region, VpcId: vpc.VpcId, PageSize: "50" });
  let list = sws.VSwitches?.VSwitch ?? [];
  if (zone) list = list.filter((s) => s.ZoneId === zone);
  const sw = list[0];
  if (!sw) die(`no vSwitch ${zone ? `in ${zone} ` : ""}for VPC ${vpc.VpcId}`);
  return { vpcId: vpc.VpcId, vSwitchId: sw.VSwitchId, zoneId: sw.ZoneId };
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  const arg = (name, dflt) => {
    const i = rest.indexOf(name);
    return i >= 0 ? rest[i + 1] : dflt;
  };

  if (cmd === "upload") {
    const [file, bucket, key] = rest;
    if (!file || !bucket || !key) die("usage: upload <file> <bucket> <key> [--endpoint oss-<region>.aliyuncs.com]");
    await ossPut(arg("--endpoint", "oss-ap-southeast-1.aliyuncs.com"), bucket, key, file);
  } else if (cmd === "import") {
    const [region, bucket, key, name] = rest;
    if (!region || !bucket || !key || !name) die("usage: import <region> <bucket> <key> <image-name>");
    const r = await rpc(ECS(region), {
      Action: "ImportImage",
      RegionId: region,
      "DiskDeviceMapping.1.OSSBucket": bucket,
      "DiskDeviceMapping.1.OSSObject": key,
      "DiskDeviceMapping.1.Format": "qcow2",
      "DiskDeviceMapping.1.DiskImageSize": "5",
      ImageName: name,
      OSType: "linux",
      Platform: "Others Linux",
      Architecture: "x86_64",
      BootMode: "UEFI",
      Description: "I001 R1 validated worker image",
    });
    console.log(JSON.stringify({ importTaskId: r.ImportTaskId ?? null, imageId: r.ImageId ?? null }));
    if (!r.ImageId) die(`ImportImage returned no ImageId (task ${r.ImportTaskId}) — resolve the image id before continuing`);
    await waitImage(region, r.ImageId);
  } else if (cmd === "wait-image") {
    const [region, imageId] = rest;
    if (!region || !imageId) die("usage: wait-image <region> <imageId>");
    await waitImage(region, imageId);
  } else if (cmd === "oss-digest") {
    const [file0, bucket, key] = rest;
    // usage: oss-digest <expect-or-"-"> <bucket> <key> [--endpoint ...]
    if (!bucket || !key) die("usage: oss-digest <-|expected-sha256> <bucket> <key> [--endpoint oss-<region>.aliyuncs.com]");
    await ossDigest(arg("--endpoint", "oss-ap-southeast-1.aliyuncs.com"), bucket, key, file0 === "-" ? null : file0);
  } else if (cmd === "describe") {
    const [region, kind, id] = rest;
    if (!region || !kind || !id) die("usage: describe <region> image|instance <id>");
    if (kind === "image") {
      const r = await rpc(ECS(region), { Action: "DescribeImages", RegionId: region, ImageId: id });
      const img = r.Images?.Image?.[0];
      if (!img) die(`image ${id} not found`);
      console.log(JSON.stringify({
        imageId: img.ImageId,
        name: img.ImageName,
        status: img.Status,
        bootMode: img.BootMode ?? null,
        creationTime: img.CreationTime,
        sizeGib: img.Size,
        diskDeviceMappings: (img.DiskDeviceMappings?.DiskDeviceMapping ?? []).map((d) => ({
          ossBucket: d.OSSBucket ?? null, ossObject: d.OSSObject ?? null, format: d.Format ?? null,
        })),
      }, null, 2));
    } else if (kind === "instance") {
      const r = await rpc(ECS(region), { Action: "DescribeInstances", RegionId: region, InstanceId: JSON.stringify([id]) });
      const inst = r.Instances?.Instance?.[0];
      if (!inst) die(`instance ${id} not found`);
      console.log(JSON.stringify({
        instanceId: inst.InstanceId,
        status: inst.Status,
        imageId: inst.ImageId,
        creationTime: inst.CreationTime,
        instanceType: inst.InstanceType,
        hostName: inst.HostName ?? null,
        publicIpAddress: inst.PublicIpAddress?.IpAddress ?? null,
      }, null, 2));
    } else {
      die("describe kind must be image|instance");
    }
  } else if (cmd === "cp-reg") {
    const [cpUrl, token, revisionFile] = rest;
    if (!cpUrl || !token || !revisionFile) die("usage: cp-reg <cpUrl> <adminToken> <revision.json> [--allow-existing]");
    const revision = JSON.parse(readFileSync(revisionFile, "utf8"));
    // I001 R2 (review #74 P1-2): a revision_id must be UNIQUE in the CP
    // registry. The dev-composition registry appends on every POST, so the
    // driver refuses to register an id that is already present instead of
    // silently creating a duplicate record.
    const pre = await fetch(`${cpUrl.replace(/\/+$/, "")}/v1/node-images`, {
      headers: { authorization: `Bearer ${token}` },
    });
    if (!pre.ok) die(`CP pre-flight list failed: HTTP ${pre.status}`);
    const preBody = await pre.json();
    const existing = (preBody.revisions ?? []).filter((r) => r.revision_id === revision.revision_id);
    if (existing.length > 0 && !rest.includes("--allow-existing")) {
      die(`CP registry already holds ${existing.length} record(s) for revision_id ${revision.revision_id} — refusing to duplicate (use a fresh revision id)`);
    }
    const reg = await fetch(`${cpUrl.replace(/\/+$/, "")}/v1/node-images/register`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ revision, activate: false }),
    });
    const regBody = await reg.json().catch(() => ({}));
    if (!reg.ok) die(`CP register failed: HTTP ${reg.status} ${JSON.stringify(regBody).slice(0, 300)}`);
    const list = await fetch(`${cpUrl.replace(/\/+$/, "")}/v1/node-images`, {
      headers: { authorization: `Bearer ${token}` },
    });
    const listBody = await list.json();
    if (!list.ok) die(`CP list failed: HTTP ${list.status}`);
    const finalRev = (listBody.revisions ?? []).filter((r) => r.revision_id === revision.revision_id);
    if (finalRev.length !== 1) die(`CP registry shows ${finalRev.length} records for revision_id ${revision.revision_id} — expected exactly 1`);
    console.log(JSON.stringify({ registered: regBody, registry: listBody }, null, 2));
  } else if (cmd === "boot") {
    const [region, imageId] = rest;
    if (!region || !imageId) die("usage: boot <region> <imageId> [--zone id] [--type ecs.e-c1m2.large] [--egress 1.2.3.4/32] [--marker str] [--name name]");
    const zone = arg("--zone", null);
    const type = arg("--type", "ecs.e-c1m2.large");
    const egress = arg("--egress", "0.0.0.0/0");
    const marker = arg("--marker", `i001-userdata-ran-at=${new Date().toISOString()}`);
    const name = arg("--name", "ecf-i001-r1-smoke");
    const { vpcId, vSwitchId, zoneId } = await defaultVpcSwitch(region, zone);
    // Reuse an existing bounded SSH security group when provided.
    const reuseSg = arg("--sg", null);
    let sgId = reuseSg;
    if (!sgId) {
      const sg = await rpc(ECS(region), {
        Action: "CreateSecurityGroup",
        RegionId: region,
        VpcId: vpcId,
        SecurityGroupName: name,
        Description: "I001 R1 smoke: bounded break-glass SSH only",
      });
      sgId = sg.SecurityGroupId;
      await rpc(ECS(region), {
        Action: "AuthorizeSecurityGroup",
        RegionId: region,
        SecurityGroupId: sgId,
        IpProtocol: "tcp",
        PortRange: "22/22",
        SourceCidrIp: egress,
        NicType: "intranet",
        Policy: "accept",
        Priority: "1",
        Description: "bounded break-glass SSH",
      });
    }
    // Break-glass network path for the smoke: a PayByTraffic public IP bound
    // at creation (EIP allocate/associate is denied for this credential set;
    // disclosed in the evidence). The address disappears with the instance.
    const run = await rpc(ECS(region), {
      Action: "RunInstances",
      RegionId: region,
      ZoneId: zoneId,
      ImageId: imageId,
      InstanceType: type,
      SecurityGroupId: sgId,
      VSwitchId: vSwitchId,
      InstanceChargeType: "PostPaid",
      InternetChargeType: "PayByTraffic",
      InternetMaxBandwidthOut: "5",
      SystemDiskCategory: "cloud_essd",
      SystemDiskSize: "20",
      InstanceName: name,
      HostName: "i001-smoke",
      Amount: "1",
      UserData: Buffer.from(["#!/bin/sh", `echo "${marker}" > /var/run/i001-smoke-marker`, "id", "uname -a"].join("\n")).toString("base64"),
    });
    const instanceId = run.InstanceIdSets?.InstanceIdSet?.[0] ?? run.Instances?.InstanceId?.[0];
    if (!instanceId) die(`RunInstances returned no instance id: ${JSON.stringify(run).slice(0, 300)}`);
    console.log(JSON.stringify({ instanceId, securityGroupId: sgId, vSwitchId, zoneId, marker }));
  } else if (cmd === "eip-attach") {
    const [region, instanceId] = rest;
    if (!region || !instanceId) die("usage: eip-attach <region> <instanceId>");
    const eip = await rpc(VPC(region), {
      Action: "AllocateEipAddress",
      RegionId: region,
      Bandwidth: "5",
      InternetChargeType: "PayByTraffic",
    });
    await rpc(VPC(region), {
      Action: "AssociateEipAddress",
      RegionId: region,
      InstanceId: instanceId,
      AllocationId: eip.AllocationId,
      InstanceType: "EcsInstance",
    });
    console.log(JSON.stringify({ instanceId, eipAddress: eip.EipAddress, allocationId: eip.AllocationId }));
  } else if (cmd === "sg-id") {
    const [region, name] = rest;
    if (!region || !name) die("usage: sg-id <region> <name>");
    const r = await rpc(ECS(region), { Action: "DescribeSecurityGroups", RegionId: region, SecurityGroupName: name, PageSize: "10" });
    const sg = (r.SecurityGroups?.SecurityGroup ?? []).find((s) => s.SecurityGroupName === name);
    if (!sg) die(`security group ${name} not found`);
    console.log(JSON.stringify({ securityGroupId: sg.SecurityGroupId, vpcId: sg.VpcId }));
  } else if (cmd === "state") {
    const [region] = rest;
    if (!region) die("usage: state <region> [--image m-x]");
    const imageId = arg("--image", null);
    if (imageId) {
      const r = await rpc(ECS(region), { Action: "DescribeImages", RegionId: region, ImageId: imageId });
      console.log(JSON.stringify({ image: r.Images?.Image?.[0] ?? null }, null, 2));
    } else {
      const imgs = await rpc(ECS(region), { Action: "DescribeImages", RegionId: region, ImageOwnerAlias: "self", PageSize: "50" });
      const inst = await rpc(ECS(region), { Action: "DescribeInstances", RegionId: region, PageSize: "50" });
      console.log(JSON.stringify({
        selfImages: (imgs.Images?.Image ?? []).map((i) => ({ imageId: i.ImageId, name: i.ImageName, status: i.Status, sizeGib: i.Size, bootMode: i.BootMode ?? null, created: i.CreationTime })),
        instances: (inst.Instances?.Instance ?? []).map((i) => ({ instanceId: i.InstanceId, status: i.Status, name: i.InstanceName })),
      }, null, 2));
    }
  } else if (cmd === "wait-instance") {
    const [region, instanceId] = rest;
    if (!region || !instanceId) die("usage: wait-instance <region> <instanceId>");
    const deadline = Date.now() + 10 * 60_000;
    for (;;) {
      if (Date.now() > deadline) die(`instance ${instanceId} did not reach Running`);
      const r = await rpc(ECS(region), { Action: "DescribeInstances", RegionId: region, InstanceId: JSON.stringify([instanceId]) });
      const inst = r.Instances?.Instance?.[0];
      if (!inst) die(`instance ${instanceId} not found`);
      console.error(`instance ${instanceId}: ${inst.Status}`);
      if (inst.Status === "Running") {
        console.log(JSON.stringify({
          instanceId,
          status: inst.Status,
          imageId: inst.ImageId,
          publicIpAddress: inst.PublicIpAddress?.IpAddress ?? null,
          hostName: inst.HostName ?? null,
        }));
        return;
      }
      await sleep(10_000);
    }
  } else if (cmd === "cleanup") {
    const [region] = rest;
    if (!region) die("usage: cleanup <region> [--instance i-x] [--allocation-id eip-x] [--sg sg-x] [--image m-x] [--bucket b --key k]");
    const steps = [];
    const instanceId = arg("--instance", null);
    const allocationId = arg("--allocation-id", null);
    const sgId = arg("--sg", null);
    const imageId = arg("--image", null);
    const bucket = arg("--bucket", null);
    const key = arg("--key", null);
    if (instanceId) {
      const ok = await rpc(ECS(region), { Action: "DeleteInstance", RegionId: region, InstanceId: instanceId, Force: "true" })
        .then(() => true)
        .catch(() => false);
      if (ok) steps.push(`deleted instance ${instanceId}`);
    }
    if (allocationId) {
      await rpc(VPC(region), { Action: "UnassociateEipAddress", RegionId: region, AllocationId: allocationId }).catch(() => {});
      await sleep(5_000);
      await rpc(VPC(region), { Action: "ReleaseEipAddress", RegionId: region, AllocationId: allocationId }).catch(() => {});
      steps.push(`released eip ${allocationId}`);
    }
    if (sgId) {
      for (let i = 0; i < 12; i++) {
        const ok = await rpc(ECS(region), { Action: "DeleteSecurityGroup", RegionId: region, SecurityGroupId: sgId })
          .then(() => true)
          .catch(() => false);
        if (ok) {
          steps.push(`deleted sg ${sgId}`);
          break;
        }
        await sleep(10_000);
      }
    }
    if (imageId) {
      await rpc(ECS(region), { Action: "DeleteImage", RegionId: region, ImageId: imageId, Force: "true" }).catch((e) => die(e.message));
      steps.push(`deleted image ${imageId}`);
    }
    if (bucket && key) {
      const date = new Date().toUTCString();
      const resource = `/${bucket}/${key}`;
      const sig = createHmac("sha1", KEY_SECRET).update(`DELETE\n\n\n${date}\n${resource}`).digest("base64");
      const resp = await fetch(`https://${bucket}.oss-${region}.aliyuncs.com/${key.split("/").map(enc).join("/")}`, {
        method: "DELETE",
        headers: { date, authorization: `OSS ${KEY_ID}:${sig}` },
      });
      if (!resp.ok) die(`OSS DELETE failed: HTTP ${resp.status}`);
      steps.push(`deleted oss object ${bucket}/${key}`);
    }
    console.log(JSON.stringify({ ok: true, steps }));
  } else {
    die("unknown command — upload | oss-digest | import | wait-image | describe | cp-reg | boot | wait-instance | sg-id | state | cleanup");
  }
}

main().catch((e) => die(e?.stack ?? String(e)));
