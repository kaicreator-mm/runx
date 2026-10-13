/**
 * Q02-PHYSICAL-HOST-E3 (#362 remediation #1) — HOST_B lifecycle on Aliyun.
 *
 * Modes:
 *   node host-b.mjs setup      — VPC/VSwitch/SG/KeyPair + spot Ubuntu instance
 *                                with public bandwidth; writes host-state.json
 *                                (resource IDs only; the SSH private key is
 *                                written ONLY to KAICREATOR_HOST_B_KEY path,
 *                                never into this evidence directory).
 *   node host-b.mjs teardown   — ordered release state machine + zero-residual
 *                                describe receipts.
 *   node host-b.mjs facts      — re-print current state.
 *
 * Dependency-free Aliyun RPC V1 signing (same shape as Q04 driver-core.mjs).
 * Credentials exclusively from ALIBABA_CLOUD_ACCESS_KEY_ID/SECRET env; never
 * printed or written.
 */
import { createHmac, randomUUID } from "node:crypto";
import { writeFileSync, readFileSync, existsSync, appendFileSync, mkdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const STATE = join(HERE, "host-state.json");
const KEY_PATH = process.env.KAICREATOR_HOST_B_KEY ?? join(HERE, ".secrets", "host-b-key.pem");
const KEY_ID = process.env.ALIBABA_CLOUD_ACCESS_KEY_ID;
const KEY_SECRET = process.env.ALIBABA_CLOUD_ACCESS_KEY_SECRET;
const REGION = "cn-wulanchabu";
const ZONE = "cn-wulanchabu-d";
const TYPE = "ecs.e-c1m2.large";
const TAG = `q02ph-${Date.now().toString(36)}`;
const IMAGE_HINT = "ubuntu_24_04_x64_20G_alibase";

function log(step, note, detail) {
  const e = { t: new Date().toISOString(), phase: "host-b", step, note, detail };
  appendFileSync(join(HERE, "events.ndjson"), JSON.stringify(e) + "\n");
  process.stdout.write(`[${e.t}] ${step}: ${note}\n`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function enc(v) {
  return encodeURIComponent(String(v))
    .replace(/\+/g, "%20").replace(/\*/g, "%2A").replace(/%7E/g, "~")
    .replace(/!/g, "%21").replace(/'/g, "%27").replace(/\(/g, "%28").replace(/\)/g, "%29");
}
async function rpc(host, params, tries = 3) {
  if (!KEY_ID || !KEY_SECRET) throw new Error("ALIBABA_CLOUD_ACCESS_KEY_ID/SECRET not set");
  for (let i = 0; ; i++) {
    const q = {
      Format: "JSON", Version: host.version, AccessKeyId: KEY_ID,
      SignatureMethod: "HMAC-SHA1", SignatureVersion: "1.0",
      SignatureNonce: randomUUID(),
      Timestamp: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
      ...params,
    };
    const sorted = Object.keys(q).sort().map((k) => `${enc(k)}=${enc(q[k])}`).join("&");
    const sig = createHmac("sha1", `${KEY_SECRET}&`).update(`POST&%2F&${enc(sorted)}`).digest("base64");
    const resp = await fetch(`https://${host.host}/`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: `${sorted}&${enc("Signature")}=${enc(sig)}`,
      signal: AbortSignal.timeout(30_000),
    });
    const json = await resp.json().catch(() => ({}));
    if (!resp.ok || json.Code) {
      const err = new Error(`${params.Action} HTTP ${resp.status} ${json.Code ?? ""} ${(json.Message ?? "").slice(0, 160)}`);
      err.code = json.Code; err.http = resp.status;
      const transient = ["InternalError", "ServiceUnavailable", "Throttling", "ServiceUnreachable"].includes(json.Code);
      if (transient && i < tries) { log("rpc-retry", `${params.Action} ${json.Code}`, null); await sleep(4000); continue; }
      throw err;
    }
    return json;
  }
}
const ECS = { host: `ecs.${REGION}.aliyuncs.com`, version: "2014-05-26" };
const VPC = { host: `vpc.${REGION}.aliyuncs.com`, version: "2016-04-28" };

async function waitUntil(check, { tries = 60, gapMs = 8_000, what = "" } = {}) {
  for (let i = 0; i < tries; i++) {
    const v = await check();
    if (v != null) return v;
    await sleep(gapMs);
  }
  throw new Error(`timeout waiting for ${what}`);
}
function loadState() { return existsSync(STATE) ? JSON.parse(readFileSync(STATE, "utf8")) : {}; }
function saveState(s) { writeFileSync(STATE, JSON.stringify(s, null, 2)); }

/* ---------------- setup ---------------- */
async function setup() {
  const state = loadState();
  state.tag = state.tag ?? TAG;
  const save = () => saveState(state);

  // workstation egress IP (SG source restriction + ganesha pre-fence CLIENT for A)
  const ip = await (await fetch("https://api.ipify.org", { signal: AbortSignal.timeout(15_000) })).text();
  if (!/^\d+\.\d+\.\d+\.\d+$/.test(ip)) throw new Error(`egress ip form invalid: ${ip}`);
  state.workstationEgressIp = ip;
  log("setup", `workstation egress IP ${ip}`);

  // VPC
  if (!state.vpcId) {
    const r = await rpc(VPC, { Action: "CreateVpc", RegionId: REGION, CidrBlock: "192.168.0.0/24", VpcName: state.tag });
    state.vpcId = r.VpcId;
    await waitUntil(async () => (await rpc(VPC, { Action: "DescribeVpcs", VpcId: state.vpcId })).Vpcs.Vpc[0]?.Status === "Available" ? true : null, { what: "vpc available" });
  }
  log("setup", `vpc ${state.vpcId}`); save();

  // VSwitch
  if (!state.vswId) {
    const r = await rpc(VPC, { Action: "CreateVSwitch", RegionId: REGION, ZoneId: ZONE, CidrBlock: "192.168.0.0/25", VpcId: state.vpcId, VSwitchName: state.tag });
    state.vswId = r.VSwitchId;
  }
  log("setup", `vswitch ${state.vswId}`); save();

  // Security group + rules (22/2049/7000/7500 from workstation IP; 7501 public for external vantage)
  if (!state.sgId) {
    const r = await rpc(ECS, { Action: "CreateSecurityGroup", RegionId: REGION, VpcId: state.vpcId, SecurityGroupName: state.tag, Description: `q02ph/q06t E3 ${state.tag}` });
    state.sgId = r.SecurityGroupId;
    const rules = [
      ["22/22", `${ip}/32`, "ssh from workstation"],
      ["2049/2049", `${ip}/32`, "nfs A-side from workstation"],
      ["7000/7000", `${ip}/32`, "frps control from workstation frpc"],
      ["7501/7501", "0.0.0.0/0", "frps vhost HTTP external"],
    ];
    for (const [port, src, desc] of rules) {
      await rpc(ECS, { Action: "AuthorizeSecurityGroup", RegionId: REGION, SecurityGroupId: state.sgId, IpProtocol: "tcp", PortRange: port, SourceCidrIp: src, Policy: "Accept", Priority: "1", Description: `q02ph ${desc}` });
    }
  }
  log("setup", `sg ${state.sgId} (22/2049/7000 from ${ip}/32, 7501 public)`); save();

  // Key pair (private key returned exactly once -> straight to KEY_PATH, chmod 600)
  if (!state.keyPair) {
    const r = await rpc(ECS, { Action: "CreateKeyPair", RegionId: REGION, KeyPairName: state.tag });
    mkdirSync(dirname(KEY_PATH), { recursive: true });
    writeFileSync(KEY_PATH, r.PrivateKeyBody, { mode: 0o600 });
    state.keyPair = r.KeyPairName;
  }
  log("setup", `keypair ${state.keyPair} -> ${KEY_PATH}`); save();

  // Image (proven public Ubuntu base; InstanceType filter per AGENTS lesson)
  if (!state.imageId) {
    const r = await rpc(ECS, { Action: "DescribeImages", RegionId: REGION, InstanceType: TYPE, ImageOwnerAlias: "system", PageSize: "100" });
    const imgs = (r.Images?.Image ?? []).filter((i) => i.OSName?.toLowerCase().includes("ubuntu") && i.ImageName?.startsWith(IMAGE_HINT.replace(/_20G.*$/, "")));
    if (!imgs.length) throw new Error(`no ubuntu image; available sample: ${(r.Images?.Image ?? []).slice(0, 5).map((i) => i.ImageName).join(",")}`);
    state.imageId = imgs.sort((a, b) => b.ImageName.localeCompare(a.ImageName))[0].ImageId;
  }
  log("setup", `image ${state.imageId}`); save();

  // Spot instance with public bandwidth (the unknown this run probes)
  if (!state.instanceId) {
    const r = await rpc(ECS, {
      Action: "CreateInstance", RegionId: REGION, ZoneId: ZONE, ImageId: state.imageId,
      InstanceType: TYPE, SecurityGroupId: state.sgId, VSwitchId: state.vswId,
      InstanceName: state.tag, HostName: "q02phb",
      SpotStrategy: "SpotAsPriceGo", InternetChargeType: "PayByTraffic", InternetMaxBandwidthOut: "5",
      "SystemDisk.Category": "cloud_essd", "SystemDisk.Size": "40",
      KeyPairName: state.keyPair, Amount: "1",
    });
    state.instanceId = r.InstanceId ?? r.InstanceIdSets?.InstanceIdSet?.[0] ?? null;
    if (!state.instanceId) {
      // adopt by deterministic InstanceName if the response shape hides the id
      const found = (await rpc(ECS, { Action: "DescribeInstances", RegionId: REGION, PageSize: "100" }))
        .Instances.Instance.find((i) => i.InstanceName === state.tag);
      if (!found) throw new Error(`CreateInstance returned no id and no instance named ${state.tag}`);
      state.instanceId = found.InstanceId;
    }
    saveState(state);
  }
  log("setup", `instance ${state.instanceId} (spot ${TYPE}, bandwidth 5Mbps PayByTraffic)`); save();

  // -> Running (Creating/Initializing first; Start may 403 meanwhile)
  await waitUntil(async () => {
    const st = (await rpc(ECS, { Action: "DescribeInstanceStatus", RegionId: REGION })).InstanceStatuses?.InstanceStatus ?? [];
    const me = st.find((i) => i.InstanceId === state.instanceId);
    if (me?.Status === "Running") return true;
    if (me?.Status === "Stopped") {
      try { await rpc(ECS, { Action: "StartInstance", InstanceId: state.instanceId }); } catch (e) { if (!/InvalidInstanceId.NotFound|IncorrectInstanceStatus/.test(String(e.message))) log("setup", `start retry: ${e.message.slice(0, 120)}`); }
    }
    return null;
  }, { tries: 80, gapMs: 8_000, what: "instance running" });

  const full = (await rpc(ECS, { Action: "DescribeInstances", RegionId: REGION, "InstanceId.1": state.instanceId })).Instances.Instance[0];
  state.publicIp = full.PublicIpAddress?.IpAddress?.[0] ?? null;
  state.innerIp = full.VpcAttributes?.PrivateIpAddress?.IpAddress?.[0] ?? full.InnerIpAddress?.IpAddress?.[0] ?? null;
  log("setup", `running: publicIp=${state.publicIp} innerIp=${state.innerIp}`);
  if (!state.publicIp) throw new Error("NO PUBLIC IP — InternetMaxBandwidthOut path failed (need EIP fallback decision)");
  saveState(state);
}

/* ---------------- teardown ---------------- */
async function teardown() {
  const state = loadState();
  const out = { released: [], notes: [] };
  if (state.instanceId) {
    try { await rpc(ECS, { Action: "StopInstance", InstanceId: state.instanceId, ForceStop: "true" }); } catch (e) { out.notes.push(`stop: ${e.message.slice(0, 100)}`); }
    await waitUntil(async () => {
      const st = (await rpc(ECS, { Action: "DescribeInstanceStatus", RegionId: REGION })).InstanceStatuses?.InstanceStatus ?? [];
      const me = st.find((i) => i.InstanceId === state.instanceId);
      if (me == null) return true; // gone from status list
      if (me.Status === "Stopped") { await rpc(ECS, { Action: "DeleteInstance", InstanceId: state.instanceId, Force: "true" }); return null; }
      return null;
    }, { tries: 60, gapMs: 8_000, what: "instance deleted" }).catch((e) => out.notes.push(e.message.slice(0, 100)));
    // DeleteInstance is async; confirm disappearance
    await waitUntil(async () => {
      const r = await rpc(ECS, { Action: "DescribeInstances", RegionId: REGION, "InstanceId.1": state.instanceId });
      return r.TotalCount === 0 ? true : null;
    }, { tries: 30, gapMs: 6_000, what: "instance gone" }).catch((e) => out.notes.push(e.message.slice(0, 100)));
    out.released.push(`instance ${state.instanceId}`);
    log("teardown", `instance ${state.instanceId} released`);
  }
  if (state.keyPair) {
    try { await rpc(ECS, { Action: "DeleteKeyPairs", RegionId: REGION, "KeyPairNames.1": JSON.stringify(state.keyPair) }); out.released.push(`keypair ${state.keyPair}`); } catch (e) { out.notes.push(`keypair: ${e.message.slice(0, 100)}`); }
  }
  if (state.sgId) {
    try { await rpc(ECS, { Action: "DeleteSecurityGroup", RegionId: REGION, SecurityGroupId: state.sgId }); out.released.push(`sg ${state.sgId}`); } catch (e) { out.notes.push(`sg: ${e.message.slice(0, 100)}`); }
  }
  if (state.vswId) {
    try { await rpc(VPC, { Action: "DeleteVSwitch", VSwitchId: state.vswId }); out.released.push(`vswitch ${state.vswId}`); } catch (e) { out.notes.push(`vsw: ${e.message.slice(0, 100)}`); }
  }
  if (state.vpcId) {
    try { await rpc(VPC, { Action: "DeleteVpc", VpcId: state.vpcId }); out.released.push(`vpc ${state.vpcId}`); } catch (e) { out.notes.push(`vpc: ${e.message.slice(0, 100)}`); }
  }
  // zero-residual receipt across the whole region
  const left = {
    instances: (await rpc(ECS, { Action: "DescribeInstanceStatus", RegionId: REGION })).InstanceStatuses?.InstanceStatus ?? [],
    vpcs: (await rpc(VPC, { Action: "DescribeVpcs", RegionId: REGION })).Vpcs?.Vpc ?? [],
    keys: (await rpc(ECS, { Action: "DescribeKeyPairs", RegionId: REGION })).KeyPairs?.KeyPair ?? [],
  };
  out.zeroResidual = left.instances.length === 0 && left.vpcs.filter((v) => v.VpcId === state.vpcId).length === 0 && left.keys.filter((k) => k.KeyPairName === state.keyPair).length === 0;
  out.regionVpcCount = left.vpcs.length;
  log("teardown", `zeroResidual=${out.zeroResidual} regionVpcCount(pre-existing ECF etc)=${left.vpcs.length}`, out.notes);
  appendFileSync(join(HERE, "teardown.json"), JSON.stringify({ t: new Date().toISOString(), ...out, tag: state.tag }, null, 2));
}

const mode = process.argv[2];
if (mode === "setup") await setup();
else if (mode === "teardown") await teardown();
else if (mode === "facts") { const s = loadState(); process.stdout.write(JSON.stringify({ ...s, keyPair: s.keyPair ? "<in-state>" : null }, null, 2)); }
else { console.error("usage: node host-b.mjs setup|teardown|facts"); process.exit(2); }
