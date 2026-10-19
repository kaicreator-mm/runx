/**
 * v0.6-cj6-restart-e3 — teardown + zero-residue census + cost record.
 *
 * Census-DRIVEN (not just state-file-driven): everything named/tagged with a
 * `cj6e3-` run tag in ap-singapore is destroyed — instances -> SG -> subnets
 * -> VPCs -> key pairs — so even a crashed sg-setup cannot leak resources.
 * Terminated CVMs linger as SHUTDOWN in DescribeInstances for a while; the
 * census polls until they disappear before declaring zero residue.
 */
import { createHmac, createHash } from "node:crypto";
import { writeFileSync, appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";

try {
  for (const line of readFileSync(join(homedir(), "i460-e3", "var-private", "creds.env"), "utf8").split("\n")) {
    const i = line.indexOf("=");
    if (i > 0 && process.env[line.slice(0, i)] == null) process.env[line.slice(0, i)] = line.slice(i + 1).trim();
  }
} catch { /* environment-only fallback */ }

const KEY_ID = process.env.TENCENT_CLOUD_ACCESS_KEY_ID;
const KEY_SECRET = process.env.TENCENT_CLOUD_ACCESS_KEY_SECRET;
const PRIV = join(homedir(), "i460-e3", "var-private");
const HERE = join(homedir(), "i460-e3", "verify", "v0.6-cj6-restart-e3");
const EVENTS = join(HERE, "events.ndjson");
const state = (() => { try { return JSON.parse(readFileSync(join(PRIV, "sg-cell-state.json"), "utf8")); } catch { return {}; } })();
const REGION = state.region ?? "ap-singapore";

function log(step, note, detail) {
  const e = { t: new Date().toISOString(), run: "sg-cell", proc: "sg-teardown", step, note, detail };
  try { appendFileSync(EVENTS, JSON.stringify(e) + "\n"); } catch {}
  process.stdout.write(`[${e.t}] ${step}: ${note}\n`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sha256hex = (s) => createHash("sha256").update(s).digest("hex");

async function tencent(service, version, action, body) {
  const host = `${service}.tencentcloudapi.com`;
  const payload = JSON.stringify(body ?? {});
  const timestamp = Math.floor(Date.now() / 1000);
  const date = new Date().toISOString().slice(0, 10);
  const canonicalHeaders = `content-type:application/json; charset=utf-8\nhost:${host}\nx-tc-action:${action.toLowerCase()}\n`;
  const signedHeaders = "content-type;host;x-tc-action";
  const canonicalRequest = `POST\n/\n\n${canonicalHeaders}\n${signedHeaders}\n${sha256hex(payload)}`;
  const scope = `${date}/${service}/tc3_request`;
  const stringToSign = `TC3-HMAC-SHA256\n${timestamp}\n${scope}\n${sha256hex(canonicalRequest)}`;
  const kDate = createHmac("sha256", `TC3${KEY_SECRET}`).update(date).digest();
  const kService = createHmac("sha256", kDate).update(service).digest();
  const kSigning = createHmac("sha256", kService).update("tc3_request").digest();
  const signature = createHmac("sha256", kSigning).update(stringToSign).digest("hex");
  const resp = await fetch(`https://${host}/`, {
    method: "POST",
    headers: {
      "content-type": "application/json; charset=utf-8", host,
      "x-tc-action": action, "x-tc-version": version,
      "x-tc-timestamp": String(timestamp), "x-tc-region": REGION,
      authorization: `TC3-HMAC-SHA256 Credential=${KEY_ID}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
    },
    body: payload, signal: AbortSignal.timeout(30_000),
  });
  const json = await resp.json().catch(() => ({}));
  if (!resp.ok || json.Response?.Error) {
    throw new Error(`${service}/${action}: HTTP ${resp.status} ${json.Response?.Error?.Code ?? ""} ${json.Response?.Error?.Message ?? ""}`);
  }
  return json.Response;
}
async function tRetry(service, version, action, body, tries = 10) {
  let last = null;
  for (let i = 0; i < tries; i++) { try { return await tencent(service, version, action, body); } catch (e) { last = e; log("retry", `${action}: ${String(e).slice(0, 120)}`); await sleep(8_000); } }
  throw last;
}
const mine = (name) => (name ?? "").startsWith("cj6e3-") || (name ?? "").startsWith("cj6e3k");

try {
  // ---- census -> terminate instances ------------------------------------------
  const insts = await tencent("cvm", "2017-03-12", "DescribeInstances", { Limit: 100 });
  const myInsts = (insts.InstanceSet ?? []).filter((i) => mine(i.InstanceName));
  if (myInsts.length > 0) {
    await tRetry("cvm", "2017-03-12", "TerminateInstances", { InstanceIds: myInsts.map((i) => i.InstanceId) });
    log("instances", `TerminateInstances ${myInsts.map((i) => i.InstanceId).join(",")}`);
    // SHUTDOWN instances linger in DescribeInstances; poll until gone.
    let gone = false;
    for (let i = 0; i < 50 && !gone; i++) {
      await sleep(8_000);
      const d = await tencent("cvm", "2017-03-12", "DescribeInstances", { Limit: 100 });
      gone = (d.InstanceSet ?? []).filter((x) => mine(x.InstanceName)).length === 0;
    }
    log("instances", gone ? "all cj6e3 instances released" : "instances still listed after 400s (census will report)");
  } else {
    log("instances", "no cj6e3-* instances found");
  }

  // ---- SGs / subnets / VPCs / key pairs ---------------------------------------
  const sgs = await tencent("vpc", "2017-03-12", "DescribeSecurityGroups", { Limit: "100" });
  for (const s of (sgs.SecurityGroupSet ?? []).filter((s) => mine(s.SecurityGroupName))) {
    await tRetry("vpc", "2017-03-12", "DeleteSecurityGroup", { SecurityGroupId: s.SecurityGroupId });
    log("sg", `deleted ${s.SecurityGroupId} ${s.SecurityGroupName}`);
  }
  const vpcs = await tencent("vpc", "2017-03-12", "DescribeVpcs", { Limit: "100" });
  const myVpcs = (vpcs.VpcSet ?? []).filter((v) => mine(v.VpcName));
  for (const v of myVpcs) {
    try {
      const subs = await tencent("vpc", "2017-03-12", "DescribeSubnets", { Filters: [{ Name: "vpc-id", Values: [v.VpcId] }], Limit: "100" });
      for (const s of (subs.SubnetSet ?? [])) {
        await tRetry("vpc", "2017-03-12", "DeleteSubnet", { SubnetId: s.SubnetId });
        log("subnet", `deleted ${s.SubnetId} ${s.SubnetName}`);
      }
    } catch (e) { log("subnet", `subnet listing failed for ${v.VpcId}`, String(e).slice(0, 120)); }
    await tRetry("vpc", "2017-03-12", "DeleteVpc", { VpcId: v.VpcId });
    log("vpc", `deleted ${v.VpcId} ${v.VpcName}`);
  }
  const keys = await tencent("cvm", "2017-03-12", "DescribeKeyPairs", { Limit: 100 });
  for (const k of (keys.KeyPairSet ?? []).filter((k) => mine(k.KeyName))) {
    await tRetry("cvm", "2017-03-12", "DeleteKeyPairs", { KeyIds: [k.KeyId] });
    log("key", `deleted ${k.KeyId} ${k.KeyName}`);
  }

  // ---- final zero-residue census ------------------------------------------------
  const residue = [];
  const insts2 = await tencent("cvm", "2017-03-12", "DescribeInstances", { Limit: 100 });
  for (const i of (insts2.InstanceSet ?? []).filter((i) => mine(i.InstanceName))) residue.push(`instance ${i.InstanceId} ${i.InstanceState}`);
  const sgs2 = await tencent("vpc", "2017-03-12", "DescribeSecurityGroups", { Limit: "100" });
  for (const s of (sgs2.SecurityGroupSet ?? []).filter((s) => mine(s.SecurityGroupName))) residue.push(`sg ${s.SecurityGroupId}`);
  const vpcs2 = await tencent("vpc", "2017-03-12", "DescribeVpcs", { Limit: "100" });
  for (const v of (vpcs2.VpcSet ?? []).filter((v) => mine(v.VpcName))) residue.push(`vpc ${v.VpcId}`);
  const keys2 = await tencent("cvm", "2017-03-12", "DescribeKeyPairs", { Limit: 100 });
  for (const k of (keys2.KeyPairSet ?? []).filter((k) => mine(k.KeyName))) residue.push(`keypair ${k.KeyId}`);

  const hours = state.createdAt ? (Date.now() - Date.parse(state.createdAt)) / 3_600_000 : null;
  const cost = {
    gateway: { id: state.gatewayId ?? null, shape: state.gatewayShape ?? null },
    worker: { id: state.workerId ?? null, shape: state.workerShape ?? null },
    wall_hours: hours == null ? null : Number(hours.toFixed(3)),
    note: "charge types as actually created (SPOTPAID preferred, POSTPAID fallback); see inst steps in events.ndjson",
  };
  log("census", residue.length === 0 ? "ZERO RESIDUE confirmed" : `RESIDUE: ${residue.join("; ")}`, { cost });
  writeFileSync(join(HERE, "teardown-result.json"), JSON.stringify({
    at: new Date().toISOString(), residue, zeroResidue: residue.length === 0, cost,
  }, null, 2));
  writeFileSync(join(PRIV, "sg-cell-state.json"), JSON.stringify({ ...state, tornDownAt: new Date().toISOString(), zeroResidue: residue.length === 0 }, null, 2), { mode: 0o600 });
  if (residue.length > 0) process.exit(1);
} catch (e) {
  log("fatal", String(e).slice(0, 600));
  writeFileSync(join(HERE, "teardown-result.json"), JSON.stringify({ at: new Date().toISOString(), fatal: String(e).slice(0, 400) }, null, 2));
  process.exit(1);
}
