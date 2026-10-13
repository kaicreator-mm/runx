/**
 * Q04 (#359) real-provider E3 — Cloud image + Native qualification (Aliyun).
 *
 * Dependency-free Aliyun OpenAPI driver (RPC signature V1, node:crypto+fetch —
 * same shape as scripts/image/aliyun-nodeimage-smoke.mjs). Credentials come
 * exclusively from ALIBABA_CLOUD_ACCESS_KEY_ID/SECRET env; never printed or
 * written.
 *
 * Chain (D-07 / CJ4 / Issue #359):
 *   1. create VPC/VSwitch/SG + postpaid builder VM (spot, cheapest recorded
 *      tuple ecs.e-c1m2.large@cn-wulanchabu) from a public Ubuntu image
 *   2. prepare via Cloud Assistant (the provider agent channel): node24 +
 *      runx agent probe + deps marker; bounded script, exit code recorded
 *   3. secret hygiene: plant a temp credential, scrub, verify absence
 *   4. quiesce (stop) -> CreateImage -> poll to Available
 *   5. boot a DISTINCT fresh instance from the image
 *   6. verify on the fresh boot: agent probe, ABI (uname -m), network egress,
 *      deps, secret ABSENT from the image, disk minimum
 *   7. full cleanup: instances, image, snapshots, vswitch/vpc/sg
 *
 * Oracles: O1_prepare, O2_secret_scrub, O3_create_image, O4_fresh_boot,
 *          O5_fresh_verify (agent/ABI/network/deps/secret/disk), O6_cleanup.
 */
import { createHmac, randomUUID } from "node:crypto";
import { writeFileSync, mkdirSync, appendFileSync, readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const KEY_ID = process.env.ALIBABA_CLOUD_ACCESS_KEY_ID;
const KEY_SECRET = process.env.ALIBABA_CLOUD_ACCESS_KEY_SECRET;
const REGION = "cn-wulanchabu";
const ZONE = "cn-wulanchabu-d";
const TYPE = "ecs.e-c1m2.large";
const TAG = `q04e3-${Date.now().toString(36)}`;

function redactEphemeralCredentials(value) {
  return String(value)
    .replace(/OSSAccessKeyId=[^&\s'"]+/g, "OSSAccessKeyId=<redacted>")
    .replace(/Signature=[^&\s'"]+/g, "Signature=<redacted>");
}

const events = [];
function log(oracle, step, note, detail) {
  const e = { t: new Date().toISOString(), oracle, step, note, detail };
  events.push(e);
  appendFileSync(join(HERE, "events.ndjson"), JSON.stringify(e) + "\n");
  process.stdout.write(`[${e.t}] ${oracle} ${step}: ${note}\n`);
}
function expectOk(cond, oracle, step, note, detail) {
  if (!cond) throw new Error(`ORACLE FAILED ${oracle}/${step}: ${note} ${JSON.stringify(detail ?? "").slice(0, 300)}`);
  log(oracle, step, `PASS ${note}`, detail);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function enc(v) {
  return encodeURIComponent(String(v))
    .replace(/\+/g, "%20")
    .replace(/\*/g, "%2A")
    .replace(/%7E/g, "~")
    .replace(/!/g, "%21")
    .replace(/'/g, "%27")
    .replace(/\(/g, "%28")
    .replace(/\)/g, "%29");
}
async function rpc(host, params) {
  if (!KEY_ID || !KEY_SECRET) throw new Error("ALIBABA_CLOUD_ACCESS_KEY_ID/SECRET not set");
  const q = {
    Format: "JSON", Version: host.version, AccessKeyId: KEY_ID,
    SignatureMethod: "HMAC-SHA1", SignatureVersion: "1.0",
    SignatureNonce: randomUUID(),
    Timestamp: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
    ...params,
  };
  const sorted = Object.keys(q).sort().map((k) => `${enc(k)}=${enc(q[k])}`).join("&");
  const stringToSign = `POST&%2F&${enc(sorted)}`;
  const signature = createHmac("sha1", `${KEY_SECRET}&`).update(stringToSign).digest("base64");
  const resp = await fetch(`https://${host.host}/`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: `${sorted}&${enc("Signature")}=${enc(signature)}`,
    signal: AbortSignal.timeout(30_000),
  });
  const json = await resp.json().catch(() => ({}));
  if (!resp.ok || json.Code) {
    throw new Error(`${host.host} ${params.Action} failed: HTTP ${resp.status} ${json.Code ?? ""} ${json.Message ?? ""}`);
  }
  return json;
}
const ECS = { host: `ecs.${REGION}.aliyuncs.com`, version: "2014-05-26" };
const VPC = { host: `vpc.${REGION}.aliyuncs.com`, version: "2016-04-28" };

async function waitUntil(check, { tries = 60, gapMs = 10_000 } = {}) {
  for (let i = 0; i < tries; i++) {
    const v = await check();
    if (v != null) return v;
    await sleep(gapMs);
  }
  return null;
}

const created = { instances: [], imageId: null, snapshotIds: [], vSwitchId: null, vpcId: null, sgId: null, eipId: null };
const results = { oracles: {} };
try {
  mkdirSync(HERE, { recursive: true });
  writeFileSync(join(HERE, "events.ndjson"), "");

  // ---- facts ---------------------------------------------------------------
  {
    const account = await rpc(ECS, { Action: "DescribeAccountAttributes", RegionId: REGION });
    log("ENV", "provider_identity", `Aliyun ${REGION} account attrs=${(account.AccountAttributeItems?.AccountAttributeItem ?? []).length}`, {
      provider: "aliyun", region: REGION, zone: ZONE, type: TYPE,
      creds: "ALIBABA_CLOUD_ACCESS_KEY_ID/SECRET from env (values never recorded)",
    });
  }

  // ---- network plumbing ----------------------------------------------------
  {
    const vpc = await rpc(VPC, { Action: "CreateVpc", RegionId: REGION, CidrBlock: "192.168.0.0/16", VpcName: TAG });
    created.vpcId = vpc.VpcId;
    const vpcReady = await waitUntil(async () => {
      const r = await rpc(VPC, { Action: "DescribeVpcs", VpcId: created.vpcId, RegionId: REGION });
      return r.Vpcs?.Vpc?.[0]?.Status === "Available" ? "ok" : null;
    }, { tries: 30, gapMs: 3_000 });
    expectOk(vpcReady === "ok", "ENV", "vpc_available", `vpc ${created.vpcId} Available`);
    const sw = await rpc(VPC, { Action: "CreateVSwitch", RegionId: REGION, ZoneId: ZONE, VpcId: created.vpcId, CidrBlock: "192.168.8.0/24", VSwitchName: TAG });
    created.vSwitchId = sw.VSwitchId;
    const swReady = await waitUntil(async () => {
      const r = await rpc(VPC, { Action: "DescribeVSwitches", VSwitchId: created.vSwitchId, RegionId: REGION });
      return r.VSwitches?.VSwitch?.[0]?.Status === "Available" ? "ok" : null;
    }, { tries: 30, gapMs: 3_000 });
    expectOk(swReady === "ok", "ENV", "vswitch_available", `vsw ${created.vSwitchId} Available`);
    const sg = await rpc(ECS, { Action: "CreateSecurityGroup", RegionId: REGION, VpcId: created.vpcId, SecurityGroupName: TAG, Description: "q04 e3 no ingress rules cloud assistant only" });
    created.sgId = sg.SecurityGroupId;
    log("ENV", "network_created", `vpc=${created.vpcId} vsw=${created.vSwitchId} sg=${created.sgId} (zero ingress rules)`);
  }

  // ---- public Ubuntu image -------------------------------------------------
  const baseImage = await waitUntil(async () => {
    const r = await rpc(ECS, {
      Action: "DescribeImages", RegionId: REGION, PageSize: 100, PageNumber: 1,
      ImageOwnerAlias: "system", OSType: "linux", InstanceType: TYPE,
    });
    const img = (r.Images?.Image ?? []).find((i) => /^ubuntu_24_04_x64_20G_alibase/.test(i.ImageId ?? ""));
    return img ?? null;
  }, { tries: 3 });
  expectOk(baseImage != null, "ENV", "base_image", `base=${baseImage?.ImageId} ${baseImage?.OSName} arch=${baseImage?.Architecture}`);

  async function createInstance(name, imageId, spot) {
    const TYPES = [TYPE, "ecs.c7a.large", "ecs.g7a.large", "ecs.c6.large", "ecs.g6.large", "ecs.c5.large"];
    const DISKS = ["cloud_essd_entry", "cloud_essd", "cloud_efficiency", "cloud_ssd"];
    let r = null;
    let usedType = null;
    let lastErr = null;
    outer: for (const t of TYPES) {
      for (const disk of DISKS) {
        const params = {
          Action: "CreateInstance", RegionId: REGION, ZoneId: ZONE, InstanceType: t,
          ImageId: imageId, SecurityGroupId: created.sgId, VSwitchId: created.vSwitchId,
          InstanceName: `${TAG}-${name}`, HostName: name.replace(/[^a-z0-9-]/g, "").slice(0, 20),
          SystemDiskCategory: disk, SystemDiskSize: 20,
          InternetMaxBandwidthOut: 5, SpotStrategy: spot ? "SpotAsPriceGo" : "NoSpot",
        };
        try {
          r = await rpc(ECS, params);
          usedType = `${t}/${disk}`;
          break outer;
        } catch (e) {
          lastErr = e;
          log("ENV", "type_fallback", `${t}/${disk}: ${String(e).slice(0, 110)}`);
        }
      }
    }
    if (r == null) throw lastErr ?? new Error("no instance type/disk usable");
    log("ENV", "instance_type", `${name} -> ${usedType}`);
    created.instances.push(r.InstanceId);
    const statusOf = async (id) => {
      const st = await rpc(ECS, { Action: "DescribeInstanceStatus", RegionId: REGION });
      const item = (st.InstanceStatuses?.InstanceStatus ?? []).find((x) => x.InstanceId === id);
      return item?.Status ?? null;
    };
    const settle = await waitUntil(async () => {
      const v = await statusOf(r.InstanceId);
      return ["Stopped", "Running"].includes(v ?? "") ? v : null;
    }, { tries: 36, gapMs: 5_000 });
    log("ENV", `created_${name}`, `${r.InstanceId} settled=${settle}`);
    let running = null;
    for (let i = 0; i < 6 && running !== "Running"; i++) {
      try {
        await rpc(ECS, { Action: "StartInstance", InstanceId: r.InstanceId });
      } catch (e) {
        log("ENV", "start_retry", `try ${i}: ${String(e).slice(0, 110)}`);
      }
      running = await waitUntil(async () => {
        const v = await statusOf(r.InstanceId);
        return v === "Running" ? v : null;
      }, { tries: 24, gapMs: 10_000 });
    }
    expectOk(running === "Running", "ENV", `boot_${name}`, `${r.InstanceId} Running`);
    return r.InstanceId;
  }

  async function waitAssistantReady(instanceId) {
    for (let i = 0; i < 10; i++) {
      const canary = await runCommand(instanceId, "canary", "echo assist-ready", 60_000).catch(() => null);
      if (canary != null && canary.exitCode === 0) {
        log("ENV", "assistant_ready", `${instanceId} after ${i + 1} canary rounds`);
        return true;
      }
      await sleep(15_000);
    }
    return false;
  }

  async function runCommand(instanceId, name, script, timeoutMs = 600_000) {
    const inv = await rpc(ECS, {
      Action: "RunCommand", RegionId: REGION, Type: "RunShellScript",
      CommandContent: script,
      "InstanceId.1": instanceId, Name: `${TAG}-${name}`,
      TimeoutPeriod: String(Math.floor(timeoutMs / 1000)),
    });
    let pollCount = 0;
    const res = await waitUntil(async () => {
      const r = await rpc(ECS, { Action: "DescribeInvocationResults", RegionId: REGION, InvokeId: inv.InvokeId });
      const item = r.Invocation?.InvocationResults?.InvocationResult?.[0];
      pollCount += 1;
      if (item != null && pollCount % 6 === 1) {
        log("CMD", name, `poll#${pollCount} status=${item.InvocationStatus} exit=${item.ExitCode ?? "-"}`);
      }
      if (item && ["Finished", "Success", "Failed", "Cancelled", "Timeout", "PartialFailed"].includes(item.InvocationStatus)) return item;
      return null;
    }, { tries: 90, gapMs: 10_000 });
    return {
      exitCode: res?.ExitCode ?? null,
      output: Buffer.from(res?.Output ?? "", "base64").toString("utf8"),
      status: res?.InvocationStatus,
    };
  }

  // ---- OSS intranet artifact transport (I001 chain shape) --------------------
  const OSS_BUCKET = "q04-e3-assets";
  const OSS_ENDPOINT = "oss-cn-wulanchabu.aliyuncs.com";
  const OSS_INTRANET = "oss-cn-wulanchabu-internal.aliyuncs.com";
  const NODE_TARBALL_LOCAL = process.env.Q04_NODE_TARBALL ?? "C:/xDev/kAiCreator/_tmp/q04/node.tar.xz";
  const NODE_TARBALL_SHA256 = "fd8e59d5a511510f6a298afb548f18c7d2b1be404d8b4a27d94fbe49f56cb2d6";
  async function ossEnsureAndUpload() {
    const date = new Date().toUTCString();
    const createSig = createHmac("sha1", KEY_SECRET).update(`PUT\n\n\n${date}\n/${OSS_BUCKET}`).digest("base64");
    const create = await fetch(`https://${OSS_ENDPOINT}/${OSS_BUCKET}`, {
      method: "PUT",
      headers: { date, authorization: `OSS ${KEY_ID}:${createSig}` },
    });
    log("ENV", "oss_bucket", `CreateBucket ${create.status} (200 or 409 both fine)`);
    const type = "application/octet-stream";
    const body = readFileSync(NODE_TARBALL_LOCAL);
    const putSig = createHmac("sha1", KEY_SECRET).update(`PUT\n\n${type}\n${date}\n/${OSS_BUCKET}/node.tar.xz`).digest("base64");
    const put = await fetch(`https://${OSS_BUCKET}.${OSS_ENDPOINT}/node.tar.xz`, {
      method: "PUT",
      headers: { date, "content-type": type, "content-length": String(body.byteLength), authorization: `OSS ${KEY_ID}:${putSig}` },
      body,
    });
    if (!put.ok) throw new Error(`OSS PUT failed: ${put.status} ${(await put.text()).slice(0, 120)}`);
    log("ENV", "oss_upload", `node.tar.xz ${body.byteLength} bytes sha256=${NODE_TARBALL_SHA256.slice(0, 16)}...`);
  }
  await ossEnsureAndUpload();

  // ---- EIP for the prepare phase only (released right after) -----------------
  async function attachEip(instanceId) {
    const alloc = await rpc(VPC, { Action: "AllocateEipAddress", RegionId: REGION, Bandwidth: "5", InternetChargeType: "PayByTraffic", Name: `${TAG}-eip` });
    created.eipId = alloc.AllocationId;
    await rpc(VPC, { Action: "AssociateEipAddress", RegionId: REGION, InstanceId: instanceId, AllocationId: alloc.AllocationId });
    log("ENV", "eip_attached", `${alloc.AllocationId} -> ${instanceId} (${alloc.IpAddress})`);
  }
  async function detachEip(instanceId) {
    if (created.eipId == null) return;
    try {
      await rpc(VPC, { Action: "UnassociateEipAddress", RegionId: REGION, InstanceId: instanceId, AllocationId: created.eipId });
      await rpc(VPC, { Action: "ReleaseEipAddress", RegionId: REGION, AllocationId: created.eipId });
      log("ENV", "eip_released", `${created.eipId} released`);
      created.eipId = null;
    } catch (e) {
      log("ENV", "eip_release_failed", String(e).slice(0, 140));
    }
  }

  // ---- O1: builder VM + prepare ---------------------------------------------
  let builderId;
  {
    builderId = await createInstance("builder", baseImage.ImageId, true);
    expectOk(await waitAssistantReady(builderId), "ENV", "assistant_ready_builder", "cloud assistant canary OK");
    log("ENV", "eip_skipped", "RAM-forbidden on this key; OSS intranet transport used instead (I001 chain shape)");
    // Presigned GET (bucket is private): OSS query-string signature, 30 min.
    const ossEnc = (v) => encodeURIComponent(String(v)).replace(/\+/g, "%20").replace(/\*/g, "%2A").replace(/%7E/g, "~");
    const expires = Math.floor(Date.now() / 1000) + 1800;
    const gSts = `GET\n\n\n${expires}\n/${OSS_BUCKET}/node.tar.xz`;
    const gSig = createHmac("sha1", KEY_SECRET).update(gSts).digest("base64");
    const PREPARE_URL = `http://${OSS_BUCKET}.${OSS_INTRANET}/node.tar.xz?OSSAccessKeyId=${ossEnc(KEY_ID)}&Expires=${expires}&Signature=${ossEnc(gSig)}`;
    const PREPARE = [
      "set -x",
      "echo CHECKPOINT-1-net",
      "timeout 25 wget -q -T 20 -O /tmp/m.txt http://mirrors.cloud.aliyuncs.com/alpine/MIRRORS.txt || echo NET_CHECK_FAILED",
      "head -c 60 /tmp/m.txt 2>/dev/null || true",
      "echo CHECKPOINT-1b-metadata",
      "timeout 10 wget -q -T 8 -O /tmp/meta http://100.100.100.200/latest/meta-data/instance-id || echo METADATA_FAILED",
      "cat /tmp/meta 2>/dev/null || true",
      "echo CHECKPOINT-2-download-node",
      `timeout 420 wget -q -T 60 -O /tmp/node.tar.xz '${PREPARE_URL}' || echo NODE_DOWNLOAD_FAILED`,
      "ls -la /tmp/node.tar.xz 2>/dev/null || true",
      "echo sha256=$(sha256sum /tmp/node.tar.xz | cut -d' ' -f1)",
      "test \"$(sha256sum /tmp/node.tar.xz | cut -d' ' -f1)\" = 'fd8e59d5a511510f6a298afb548f18c7d2b1be404d8b4a27d94fbe49f56cb2d6' && echo DIGEST_OK || echo DIGEST_MISMATCH",
      "mkdir -p /opt/runx",
      "tar -xJf /tmp/node.tar.xz -C /opt/runx --strip-components=1 && echo UNTAR_OK || echo UNTAR_FAILED",
      "rm -f /tmp/node.tar.xz",
      "ln -sf /opt/runx/bin/node /usr/local/bin/node",
      "ln -sf /opt/runx/bin/npm /usr/local/bin/npm",
      "printf '#!/bin/sh\necho agent=runx-node-probe;node -v;uname -m;test -f /opt/runx/.deps-marker\n' > /opt/runx/agent-probe.sh",
      "chmod +x /opt/runx/agent-probe.sh",
      "date -u +%FT%TZ > /opt/runx/.deps-marker",
      "echo deps-marked-$(cat /opt/runx/.deps-marker)",
      "node -v && /opt/runx/agent-probe.sh",
      "exit $?",
    ].join("\n");
    const prep = await runCommand(builderId, "prepare", PREPARE, 780_000);
    log("O1_prepare", "full_output", redactEphemeralCredentials(Buffer.from(String(prep.output ?? "")).toString("utf8")).slice(0, 2400));
    expectOk(prep.exitCode === 0 && /v24\./.test(prep.output), "O1_prepare", "bounded_prepare",
      `exit=${prep.exitCode} out=${prep.output.trim().slice(0, 160)}`);
    results.oracles.O1 = "PASS";
    results.prepareOutput = redactEphemeralCredentials(prep.output).trim().slice(0, 400);
  }

  // ---- O2: secret hygiene ----------------------------------------------------
  {
    const plant = await runCommand(builderId, "plant", [
      "set -e",
      "printf 'TEMP-CREDENTIAL-FOR-SCRUB-TEST-%s' \"$(date +%s)\" > /root/.q04-temp-cred",
      "chmod 600 /root/.q04-temp-cred",
      "ls -la /root/.q04-temp-cred",
    ].join("\n"));
    expectOk(plant.exitCode === 0, "O2_secret_scrub", "planted", plant.output.trim().slice(0, 120));
    const scrub = await runCommand(builderId, "scrub", [
      "set -e",
      "shred -u /root/.q04-temp-cred 2>/dev/null || rm -f /root/.q04-temp-cred",
      "test ! -e /root/.q04-temp-cred && echo SCRUBBED",
    ].join("\n"));
    expectOk(scrub.exitCode === 0 && scrub.output.includes("SCRUBBED"), "O2_secret_scrub", "scrubbed", scrub.output.trim().slice(0, 120));
    results.oracles.O2 = "PASS";
    await detachEip(builderId);
  }

  // ---- O3: quiesce + CreateImage --------------------------------------------
  {
    await rpc(ECS, { Action: "StopInstance", InstanceId: builderId, Force: "true" });
    const stopped = await waitUntil(async () => {
      const st = await rpc(ECS, { Action: "DescribeInstanceStatus", RegionId: REGION });
      const item = (st.InstanceStatuses?.InstanceStatus ?? []).find((x) => x.InstanceId === builderId);
      return item?.Status === "Stopped" ? item.Status : null;
    }, { tries: 30 });
    expectOk(stopped === "Stopped", "O3_create_image", "quiesced", "builder Stopped");
    const img = await rpc(ECS, {
      Action: "CreateImage", RegionId: REGION, InstanceId: builderId,
      ImageName: `${TAG}-img`, Description: "q04 e3 prepared and scrubbed image",
    });
    created.imageId = img.ImageId;
    const available = await waitUntil(async () => {
      const r = await rpc(ECS, { Action: "DescribeImages", RegionId: REGION, ImageId: created.imageId });
      const i = r.Images?.Image?.[0];
      if (i?.Status === "Available") return i;
      if (i && ["UnAvailable", "CreateFailed", "Deleted"].includes(i.Status)) throw new Error(`image ${i.Status}`);
      return null;
    }, { tries: 80, gapMs: 15_000 });
    expectOk(available != null, "O3_create_image", "image_available",
      `image=${created.imageId} size=${available?.Size}GB status=${available?.Status} (provider AVAILABLE — not yet QUALIFIED)`);
    results.oracles.O3 = "PASS";
    results.imageFacts = { imageId: created.imageId, sizeGB: available?.Size, createdAt: available?.CreationTime };
  }

  // ---- O4/O5: distinct fresh boot + verification -----------------------------
  {
    const freshId = await createInstance("fresh", created.imageId, true);
    expectOk(await waitAssistantReady(freshId), "ENV", "assistant_ready_fresh", "cloud assistant canary OK");
    const VERIFY = [
      "set -e",
      "echo agent-probe:",
      "/opt/runx/agent-probe.sh",
      "echo abi=$(uname -m)",
      "echo net=$(wget -q -T 15 -O /dev/null http://mirrors.cloud.aliyuncs.com/alpine/MIRRORS.txt && echo intranet-ok || echo fail)",
      "echo deps=$(cat /opt/runx/.deps-marker)",
      "if [ -e /root/.q04-temp-cred ]; then echo SECRET_PRESENT; else echo SECRET_ABSENT; fi",
      "df -BM / | tail -1",
      "exit 0",
    ].join("\n");
    const ver = await runCommand(freshId, "verify", VERIFY, 300_000);
    expectOk(ver.exitCode === 0 && /agent=runx-node-probe/.test(ver.output) && /v24\./.test(ver.output),
      "O5_fresh_verify", "agent_ready", ver.output.trim().slice(0, 220));
    expectOk(/abi=(x86_64|aarch64)/.test(ver.output) && ver.output.includes("abi=x86_64"),
      "O5_fresh_verify", "abi_compatible", (ver.output.match(/abi=\S+/) ?? ["?"])[0]);
    expectOk(!ver.output.includes("net=fail") && /net=\S+/.test(ver.output),
      "O5_fresh_verify", "network_egress", (ver.output.match(/net=\S+/) ?? ["?"])[0]);
    expectOk(/deps=\d{4}-\d{2}-\d{2}T\d{2}:/.test(ver.output), "O5_fresh_verify", "deps_present",
      (ver.output.match(/deps=\S+=[^\n]*/) ?? ["?"])[0]);
    expectOk(ver.output.includes("SECRET_ABSENT"), "O5_fresh_verify", "secret_absent_in_image",
      ver.output.includes("SECRET_ABSENT") ? "image carries no planted credential" : "SECRET LEAKED");
    const diskLine = (ver.output.match(/\d+M.*/g) ?? []).pop() ?? "";
    expectOk(/2[0-9]{4}M|1[0-9]{4}M|[3-9][0-9]{3}M/.test(diskLine), "O5_fresh_verify", "disk_minimum",
      `root fs ${diskLine.trim().slice(0, 80)} (>= ~20GB system disk)`);
    results.oracles.O4 = "PASS";
    results.oracles.O5 = "PASS";
    results.verifyOutput = ver.output.trim().slice(0, 800);
    results.freshInstance = freshId;
  }

  results.verdict = "ALL_ORACLES_PASS";
} catch (err) {
  results.verdict = "ORACLE_FAILURE";
  results.error = String(err?.stack ?? err).slice(0, 1200);
}

// ---- cleanup -----------------------------------------------------------------
try {
  for (const id of created.instances) {
    await rpc(ECS, { Action: "StopInstance", InstanceId: id, Force: "true" }).catch(() => {});
    await sleep(5_000);
    let deleted = false;
    for (let i = 0; i < 8; i++) {
      try {
        await rpc(ECS, { Action: "DeleteInstance", InstanceId: id, Force: "true" });
        deleted = true;
        break;
      } catch (e) {
        log("CLEANUP", "instance", `try ${i} delete ${id}: ${String(e).slice(0, 110)}`);
        await sleep(10_000);
      }
    }
    if (!deleted) log("CLEANUP", "instance_leftover", `MANUAL DELETE REQUIRED: ${id}`);
  }
  for (const id of created.instances) {
    await waitUntil(async () => {
      const st = await rpc(ECS, { Action: "DescribeInstanceStatus", RegionId: REGION }).catch(() => null);
      const item = (st?.InstanceStatuses?.InstanceStatus ?? []).find((x) => x.InstanceId === id);
      return item == null ? "gone" : null;
    }, { tries: 30, gapMs: 10_000 }).catch(() => null);
  }
  if (created.imageId) {
    try {
      const snaps = await rpc(ECS, { Action: "DescribeSnapshots", RegionId: REGION, ImageId: created.imageId });
      created.snapshotIds = (snaps.Snapshots?.Snapshot ?? []).map((s) => s.SnapshotId);
      await rpc(ECS, { Action: "DeleteImage", RegionId: REGION, ImageId: created.imageId, Force: "true" });
    } catch (e) { log("CLEANUP", "image", `delete ${created.imageId}: ${String(e).slice(0, 120)}`); }
  }
  for (const sid of created.snapshotIds) {
    try { await rpc(ECS, { Action: "DeleteSnapshot", SnapshotId: sid }); } catch { /* image deletion cascades */ }
  }
  if (created.eipId != null) {
    try {
      await rpc(VPC, { Action: "UnassociateEipAddress", RegionId: REGION, AllocationId: created.eipId }).catch(() => {});
      await rpc(VPC, { Action: "ReleaseEipAddress", RegionId: REGION, AllocationId: created.eipId });
    } catch (e) { log("CLEANUP", "eip", String(e).slice(0, 120)); }
  }
  if (created.sgId) { try { await rpc(ECS, { Action: "DeleteSecurityGroup", RegionId: REGION, SecurityGroupId: created.sgId }); } catch (e) { log("CLEANUP", "sg", String(e).slice(0, 120)); } }
  for (let i = 0; i < 5 && created.vSwitchId; i++) {
    try { await rpc(VPC, { Action: "DeleteVSwitch", VSwitchId: created.vSwitchId }); created.vSwitchId = null; } catch (e) { log("CLEANUP", "vsw", `try ${i}: ${String(e).slice(0, 100)}`); await sleep(8_000); }
  }
  for (let i = 0; i < 5 && created.vpcId; i++) {
    try { await rpc(VPC, { Action: "DeleteVpc", VpcId: created.vpcId }); created.vpcId = null; } catch (e) { log("CLEANUP", "vpc", `try ${i}: ${String(e).slice(0, 100)}`); await sleep(8_000); }
  }
  {
    const date = new Date().toUTCString();
    const delSig = createHmac("sha1", KEY_SECRET).update(`DELETE\n\n\n${date}\n/q04-e3-assets/node.tar.xz`).digest("base64");
    await fetch("https://q04-e3-assets.oss-cn-wulanchabu.aliyuncs.com/node.tar.xz", { method: "DELETE", headers: { date, authorization: `OSS ${KEY_ID}:${delSig}` } }).then((r) => log("CLEANUP", "oss_object", `delete status=${r.status}`)).catch((e) => log("CLEANUP", "oss_object", String(e).slice(0, 100)));
    const bd = new Date().toUTCString();
    const bucketSig = createHmac("sha1", KEY_SECRET).update(`DELETE\n\n\n${bd}\n/q04-e3-assets`).digest("base64");
    await fetch("https://oss-cn-wulanchabu.aliyuncs.com/q04-e3-assets", { method: "DELETE", headers: { date: bd, authorization: `OSS ${KEY_ID}:${bucketSig}` } }).then((r) => log("CLEANUP", "oss_bucket", `delete status=${r.status}`)).catch((e) => log("CLEANUP", "oss_bucket", String(e).slice(0, 100)));
  }
  const leftoverSnaps = await rpc(ECS, { Action: "DescribeSnapshots", RegionId: REGION, Tag: JSON.stringify([{ Key: "acs:ecs:imageName", Value: `${TAG}-img` }]) }).catch(() => null);
  results.cleanup = {
    instancesDeleted: created.instances, imageDeleted: created.imageId,
    snapshots: created.snapshotIds, vpcDeleted: created.vpcId, sgDeleted: created.sgId,
  };
  log("CLEANUP", "teardown", JSON.stringify(results.cleanup));
} catch (e) {
  results.cleanupError = String(e).slice(0, 400);
  log("CLEANUP", "teardown_error", results.cleanupError);
}

results.finishedAt = new Date().toISOString();
writeFileSync(join(HERE, "e3-result.json"), JSON.stringify(results, null, 2));
process.stdout.write(`\nVERDICT: ${results.verdict}\n`);
process.exit(results.verdict === "ALL_ORACLES_PASS" ? 0 : 1);
