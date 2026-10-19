/**
 * v0.6-cj6-restart-e3 — Singapore Cell provisioner (Tencent CVM, TC3 signed).
 *
 * Provisions the sanctioned SG two-VM topology for the #460 CJ6 final
 * public acceptance (approved minimal cell: 2 x small CVM, ~2h, LE via
 * sslip.io free):
 *   Gateway VM (public IP): nginx TLS edge (real LE cert) + the product
 *     control plane under test (cell-plane / stock `ecf serve`).
 *   Worker VM (NO public IP): systemd units i460-worker-a/b on the private
 *     VPC address, reachable from the gateway over the fabric only.
 *
 * Verified API shapes inherited from run9 (v0.6-operator-https-e3, all
 * evidenced in its events.ndjson): TC3-HMAC-SHA256 signing; vpc
 * Describe/CreateVpc+Subnet+SecurityGroup (fresh SG has NO egress — explicit
 * Egress allow required); cvm DescribeImages / RunInstances (type x disk
 * matrix; SA5.MEDIUM2/CLOUD_BSSD known-good) / DescribeInstances /
 * TerminateInstances; tat CreateCommand -> InvokeCommand ->
 * DescribeInvocations -> DescribeInvocationTasks.
 *
 * Credentials: env or ~/i460-e3/var-private/creds.env (chmod 600), never argv.
 * State (instance ids, secrets-free) persists to var-private/sg-cell-state.json
 * for the driver/teardown; RESUME reuses a prior partial run.
 */
import { createHmac, createHash, randomBytes } from "node:crypto";
import { writeFileSync, mkdirSync, appendFileSync, readFileSync, chmodSync } from "node:fs";
import { execFileSync } from "node:child_process";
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
const REGION = "ap-singapore";
const ZONE = process.env.CJ6_ZONE ?? "ap-singapore-2";
const TAG = `cj6e3-${Date.now().toString(36)}`;
const PRIV = join(homedir(), "i460-e3", "var-private");
const HERE = join(homedir(), "i460-e3", "verify", "v0.6-cj6-restart-e3");
const EVENTS = join(HERE, "events.ndjson");
const STATE_FILE = join(PRIV, "sg-cell-state.json");
mkdirSync(PRIV, { recursive: true });
mkdirSync(HERE, { recursive: true });

const NODE_VER = "v24.21.0";
const NODE_TAR = `node-${NODE_VER}-linux-x64.tar.xz`;
const NODE_URL = `https://registry.npmmirror.com/-/binary/node/${NODE_VER}/${NODE_TAR}`;

function log(step, note, detail) {
  const e = { t: new Date().toISOString(), run: "sg-cell", proc: "sg-setup", step, note, detail };
  try { appendFileSync(EVENTS, JSON.stringify(e) + "\n"); } catch {}
  process.stdout.write(`[${e.t}] ${step}: ${note}\n`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sha256hex = (s) => createHash("sha256").update(s).digest("hex");

async function tencent(service, version, action, body) {
  if (!KEY_ID || !KEY_SECRET) throw new Error("TENCENT_CLOUD_ACCESS_KEY_ID/SECRET not set");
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
async function tRetry(service, version, action, body, tries = 5) {
  let last = null;
  for (let i = 0; i < tries; i++) { try { return await tencent(service, version, action, body); } catch (e) { last = e; await sleep(5_000); } }
  throw last;
}
async function waitUntil(check, { tries = 60, gapMs = 8_000 } = {}) {
  for (let i = 0; i < tries; i++) { const v = await check(); if (v != null) return v; await sleep(gapMs); }
  return null;
}

const state = { region: REGION, zone: ZONE, tag: TAG, provider: "tencent-cvm" };
const prior = (() => { try { return JSON.parse(readFileSync(STATE_FILE, "utf8")); } catch { return null; } })();
// Granular resume: reuse whatever a prior failed run already created (the
// fatal path saves state with error; a rerun must not stack duplicate
// networks/SGs).
const RESUME = prior != null && prior.error != null;
function saveState(extra = {}) {
  writeFileSync(STATE_FILE, JSON.stringify({ ...state, ...extra }, null, 2), { mode: 0o600 });
}

// ssh from THIS workstation (WSL) to the gateway.
const OPS_KEY = join(homedir(), ".ssh", "ops_key_v06");
function sshGw(script, timeoutMs = 60_000) {
  return execFileSync("ssh", ["-i", OPS_KEY, "-o", "StrictHostKeyChecking=accept-new",
    "-o", "ConnectTimeout=20", `ubuntu@${state.eip}`, script], { encoding: "utf8", timeout: timeoutMs });
}

try {
  if (RESUME) Object.assign(state, prior);
  const images = await tRetry("cvm", "2017-03-12", "DescribeImages", {
    Filters: [{ Name: "image-type", Values: ["PUBLIC_IMAGE"] }, { Name: "platform", Values: ["Ubuntu"] }],
    Limit: 100,
  });
  const img = (images.ImageSet ?? []).find((i) => /24\.04/.test(i.ImageName ?? "") && i.Architecture === "x86_64");
  if (img == null) throw new Error("no Ubuntu 24.04 public image");

  log("img", `${img.ImageId} ${img.ImageName}`);

  // Staged creation: each stage is skipped when a prior partial run already
  // produced it (state file carries the ids). Teardown is census-driven, so
  // anything created here is always reclaimable.
  if (state.vpcId == null || state.subnetId == null) {
    // Dedicated VPC+subnet: teardown owns the whole network, zero shared fate.
    const vpc = await tRetry("vpc", "2017-03-12", "CreateVpc", {
      VpcName: TAG, CidrBlock: "10.60.0.0/16",
    });
    state.vpcId = vpc.Vpc?.VpcId ?? vpc.VpcId;
    const sub = await tRetry("vpc", "2017-03-12", "CreateSubnet", {
      VpcId: state.vpcId, SubnetName: TAG, CidrBlock: "10.60.1.0/24", Zone: ZONE,
    });
    state.subnetId = sub.Subnet?.SubnetId ?? sub.SubnetId;
    saveState();
    log("net", `vpc=${state.vpcId} subnet=${state.subnetId}`);
  } else {
    log("net", `reusing vpc=${state.vpcId} subnet=${state.subnetId}`);
  }

  if (state.sgId == null) {
    const sg = await tRetry("vpc", "2017-03-12", "CreateSecurityGroup", {
      GroupName: TAG, GroupDescription: "cj6 restart e3 sg cell (#460 final)",
    });
    state.sgId = sg.SecurityGroupId ?? sg.SecurityGroup?.SecurityGroupId;
    if (state.sgId == null) throw new Error("CreateSecurityGroup returned no id");
    let workstation = process.env.CJ6_WORKSTATION_CIDR ?? null;
    if (workstation == null) {
      try { workstation = execFileSync("curl", ["-s", "--max-time", "10", "ifconfig.me"], { encoding: "utf8" }).trim() + "/32"; }
      catch { workstation = "45.192.138.123/32"; }
    }
    const mk = (port, cidr) => ({ Protocol: "TCP", Port: String(port), CidrBlock: cidr, Action: "ACCEPT", PolicyDescription: `cj6e3 ${port}` });
    await tRetry("vpc", "2017-03-12", "CreateSecurityGroupPolicies", {
      SecurityGroupId: state.sgId,
      SecurityGroupPolicySet: { Ingress: [
        mk(443, "0.0.0.0/0"), mk(80, "0.0.0.0/0"), mk(22, workstation),
        // VPC fabric: gateway <-> worker (worker has no public IP).
        { Protocol: "ALL", CidrBlock: "10.60.0.0/16", Action: "ACCEPT", PolicyDescription: "cj6e3 vpc fabric" },
      ] },
    });
    // A fresh custom SG has NO egress rules (default deny) — run9 evidence.
    await tRetry("vpc", "2017-03-12", "CreateSecurityGroupPolicies", {
      SecurityGroupId: state.sgId,
      SecurityGroupPolicySet: { Egress: [{ Protocol: "ALL", CidrBlock: "0.0.0.0/0", Action: "ACCEPT", PolicyDescription: "cj6e3 egress" }] },
    });
    saveState();
    log("sg", `${state.sgId} rules set (443,80 world; 22 ${workstation}; fabric 10.60/16; egress allow)`);
  } else {
    log("sg", `reusing ${state.sgId}`);
  }

  if (state.keyId == null) {
    // One ops key pair for both VMs (throwaway E3 key, deleted at teardown).
    let pub;
    try { pub = readFileSync(`${OPS_KEY}.pub`, "utf8").trim(); }
    catch { pub = execFileSync("ssh-keygen", ["-y", "-f", OPS_KEY], { encoding: "utf8" }).trim(); writeFileSync(`${OPS_KEY}.pub`, pub + "\n"); }
    // Tencent key pair names reject '-': alphanumeric-only variant of the tag.
    const KEY_NAME = (state.tag ?? TAG).replaceAll("-", "").replace(/^cj6e3/, "cj6e3k");
    try {
      const kp = await tRetry("cvm", "2017-03-12", "ImportKeyPair", { KeyName: KEY_NAME, ProjectId: 0, PublicKey: pub });
      state.keyId = kp.KeyId;
    } catch (e) {
      if (/Duplicate|AlreadyExists/i.test(String(e))) {
        const ks = await tRetry("cvm", "2017-03-12", "DescribeKeyPairs", { Filters: [{ Name: "key-name", Values: [KEY_NAME] }] });
        state.keyId = ks.KeyPairSet?.[0]?.KeyId;
      } else throw e;
    }
    if (state.keyId == null) throw new Error("key pair import failed");
    saveState();
    log("key", `key pair ${state.keyId}`);
  }

  async function runInstance(name, withPublicIp) {
    let lastErr = null;
    for (const charge of ["SPOTPAID", "POSTPAID_BY_HOUR"]) {
      for (const t of ["SA2.MEDIUM2", "SA5.MEDIUM2", "S5.MEDIUM2"]) {
        for (const disk of ["CLOUD_BSSD", "CLOUD_SSD", "CLOUD_PREMIUM"]) {
          await sleep(1_500); // cvm API rate limit: 10 req/s shared; stay well under
          try {
            const r = await tencent("cvm", "2017-03-12", "RunInstances", {
              Placement: { Zone: ZONE }, ImageId: img.ImageId, InstanceType: t,
              VirtualPrivateCloud: { VpcId: state.vpcId, SubnetId: state.subnetId, AsVpcGateway: false },
              SecurityGroupIds: [state.sgId], InstanceName: `${TAG}-${name}`,
              InstanceChargeType: charge,
              ...(charge === "SPOTPAID"
                // One-time spot requires a price cap; actual charge is the
                // market price (expected ~USD 0.01/h), the cap only bounds it.
                ? { InstanceMarketOptions: { MarketType: "spot", SpotOptions: { SpotInstanceType: "one-time", MaxPrice: "0.10" } } }
                : {}),
              InternetAccessible: withPublicIp
                ? { InternetChargeType: "TRAFFIC_POSTPAID_BY_HOUR", InternetMaxBandwidthOut: 5, PublicIpAssigned: true }
                : { PublicIpAssigned: false },
              SystemDisk: { DiskType: disk, DiskSize: 30 },
              LoginSettings: { KeyIds: [state.keyId] },
              TagSpecification: [{ ResourceType: "instance", Tags: [{ Key: "cj6", Value: "e3" }] }],
            });
            const id = r.InstanceIdSet?.[0];
            log("inst", `created ${name} ${id} (${t}/${disk}/${charge})`);
            return { id, shape: `${t}/${disk}/${charge}` };
          } catch (e) {
            lastErr = e; log("inst", `${name} ${t}/${disk}/${charge}: ${String(e).slice(0, 110)}`);
            // Parameter-shape errors will fail identically for every combo.
            if (/UnknownParameter|InvalidParameter\b|MissingParameter/i.test(String(e))) throw e;
          }
        }
      }
    }
    throw lastErr ?? new Error(`no instance type usable for ${name}`);
  }

  if (state.gatewayId == null || state.workerId == null) {
    const gw = await runInstance("gateway", true);
    state.gatewayId = gw.id; state.gatewayShape = gw.shape;
    saveState();
    const wk = await runInstance("worker", false);
    state.workerId = wk.id; state.workerShape = wk.shape;
    saveState();
    const desc = async (id) => {
      const d = await tRetry("cvm", "2017-03-12", "DescribeInstances", { InstanceIds: [id] }, 2);
      const i = d.InstanceSet?.[0];
      return { pub: i?.PublicIpAddresses?.[0] ?? null, priv: i?.PrivateIpAddresses?.[0] ?? null, status: i?.InstanceState ?? null };
    };
    const gwUp = await waitUntil(async () => { const p = await desc(state.gatewayId); return p.pub && p.status === "RUNNING" ? p : null; });
    if (gwUp == null) throw new Error("gateway never RUNNING with public IP");
    const wkUp = await waitUntil(async () => { const p = await desc(state.workerId); return p.priv && p.status === "RUNNING" ? p : null; });
    if (wkUp == null) throw new Error("worker never RUNNING");
    state.eip = gwUp.pub; state.gatewayPriv = gwUp.priv; state.workerPriv = wkUp.priv;
    state.createdAt = new Date().toISOString();
    saveState();
    log("eip", `gateway public ${state.eip} priv ${state.gatewayPriv}; worker priv ${state.workerPriv}`);
  } else {
    log("resume", `reusing gw=${state.gatewayId} (${state.eip}) worker=${state.workerId} (${state.workerPriv})`);
  }

  const HOST = `${state.eip.replaceAll(".", "-")}.sslip.io`;
  state.host = HOST;
  saveState();

  // ---- TAT channel (gateway) ------------------------------------------------
  async function tat(command, timeoutSec = 600) {
    const cmd = await tRetry("tat", "2020-10-28", "CreateCommand", {
      CommandType: "SHELL", Content: Buffer.from(command, "utf8").toString("base64"),
      CommandName: `${TAG}-c${Math.floor(Math.random() * 1e9)}`, WorkingDirectory: "/tmp",
    });
    const inv = await tRetry("tat", "2020-10-28", "InvokeCommand", {
      CommandId: cmd.CommandId, InstanceIds: [state.gatewayId], Timeout: timeoutSec,
    });
    if (inv.InvocationId == null) throw new Error("TAT invoke returned no invocation");
    for (let i = 0; i < 150; i++) {
      await sleep(6_000);
      const d = await tRetry("tat", "2020-10-28", "DescribeInvocations", { InvocationIds: [String(inv.InvocationId)] }, 2);
      const task = d.InvocationSet?.[0]?.InvocationTaskBasicInfoSet?.[0];
      const status = task?.TaskStatus ?? d.InvocationSet?.[0]?.InvocationStatus;
      if (["SUCCESS", "FAILED", "TIMEOUT", "CANCELLED"].includes(status)) {
        const td = await tRetry("tat", "2020-10-28", "DescribeInvocationTasks", { InvocationTaskIds: [String(task?.InvocationTaskId)] }, 3);
        const t = td.InvocationTaskSet?.[0];
        const out = Buffer.from(t?.TaskResult?.Output ?? "", "base64").toString("utf8");
        const exit = Number(t?.TaskResult?.ExitCode ?? -1);
        if (exit !== 0) throw new Error(`TAT exit=${exit}: ${out.slice(-500)}`);
        return out;
      }
    }
    throw new Error("TAT timeout");
  }
  for (let i = 0; i < 12; i++) {
    try { const c = await tat("echo tat-ready", 60); if (/tat-ready/.test(c)) break; }
    catch (e) { if (i === 11) throw e; await sleep(15_000); }
  }
  log("tat", "gateway cloud assistant canary ok");

  // ---- gateway software: node + nginx + real LE cert -------------------------
  // The ops private key is placed on the gateway for the gateway->worker ssh
  // leg (throwaway E3 keypair; both VMs die at teardown).
  const opsPriv = readFileSync(OPS_KEY, "utf8");
  const SETUP = [
    "set -x",
    "export DEBIAN_FRONTEND=noninteractive",
    "echo CP1-apt",
    "timeout 300 apt-get update -y >/tmp/apt.log 2>&1; echo apt_update=$?",
    "timeout 420 apt-get install -y nginx certbot curl rsync >/tmp/apt2.log 2>&1; echo apt_install=$?",
    "echo CP2-node",
    `if [ ! -x /usr/local/bin/node ]; then cd /opt && timeout 300 curl -fsSL -o ${NODE_TAR} ${NODE_URL} && tar xJf ${NODE_TAR} && ln -sfn /opt/node-${NODE_VER}-linux-x64/bin/node /usr/local/bin/node; fi`,
    "/usr/local/bin/node -v",
    "echo CP3-keys-dirs",
    "mkdir -p /home/ubuntu/.ssh && chmod 700 /home/ubuntu/.ssh",
    `cat > /home/ubuntu/.ssh/id_ed25519 <<'EOF'\n${opsPriv.trim()}\nEOF`,
    "chmod 600 /home/ubuntu/.ssh/id_ed25519 && chown -R ubuntu:ubuntu /home/ubuntu/.ssh",
    // TAT runs as root; the gateway->worker leg below uses root's key too.
    "mkdir -p /root/.ssh && chmod 700 /root/.ssh && cp /home/ubuntu/.ssh/id_ed25519 /root/.ssh/id_ed25519 && chmod 600 /root/.ssh/id_ed25519",
    "mkdir -p /opt/runx /opt/i460 && chown -R ubuntu:ubuntu /opt/runx /opt/i460",
    "echo CP4-nginx-base",
    "mkdir -p /var/www/letsencrypt",
    "cat > /etc/nginx/sites-available/cj6 <<'EOF'",
    "server {",
    "    listen 80 default_server;",
    "    server_name " + HOST + ";",
    "    location /.well-known/acme-challenge/ { root /var/www/letsencrypt; }",
    "    location / { return 404; }",
    "}",
    "EOF",
    "ln -sf /etc/nginx/sites-available/cj6 /etc/nginx/sites-enabled/cj6",
    "rm -f /etc/nginx/sites-enabled/default",
    "nginx -t && (systemctl restart nginx || nginx -s reload) && echo NGINX_UP",
    "echo CP5-certbot",
    `timeout 240 certbot certonly --webroot -w /var/www/letsencrypt -d ${HOST} --agree-tos --no-eff-email -m runx.i460.e3@gmail.com --non-interactive > /tmp/certbot.log 2>&1; echo certbot_rc=$?`,
    "tail -4 /tmp/certbot.log",
    "if [ ! -f /etc/letsencrypt/live/" + HOST + "/fullchain.pem ]; then echo RETRY_BUYPASS; timeout 240 certbot certonly --webroot -w /var/www/letsencrypt -d " + HOST + " --server https://api.buypass.com/acme/directory --agree-tos --no-eff-email -m runx.i460.e3@gmail.com --non-interactive > /tmp/certbot-bp.log 2>&1; echo buypass_rc=$?; tail -4 /tmp/certbot-bp.log; fi",
    "ls /etc/letsencrypt/live/" + HOST + "/fullchain.pem && echo CERT_ISSUED",
    "echo CP6-nginx-tls",
    "cat > /etc/nginx/sites-available/cj6 <<'EOF'",
    "server {",
    "    listen 80 default_server;",
    "    server_name " + HOST + ";",
    "    location /.well-known/acme-challenge/ { root /var/www/letsencrypt; }",
    "    location / { return 404; }",
    "}",
    "server {",
    "    listen 443 ssl default_server;",
    "    server_name " + HOST + ";",
    "    ssl_certificate /etc/letsencrypt/live/" + HOST + "/fullchain.pem;",
    "    ssl_certificate_key /etc/letsencrypt/live/" + HOST + "/privkey.pem;",
    "    ssl_protocols TLSv1.2 TLSv1.3;",
    "    proxy_http_version 1.1;",
    "    proxy_buffering off;",
    "    proxy_read_timeout 3600s;",
    "    proxy_send_timeout 3600s;",
    "    location / {",
    "        proxy_pass http://127.0.0.1:18100;",
    "        proxy_set_header Host $host;",
    "        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;",
    "    }",
    "    error_page 502 504 = @cell_unavailable;",
    "    location @cell_unavailable { return 503; }",
    "}",
    "EOF",
    "nginx -t && (systemctl restart nginx || nginx -s reload) && echo NGINX_TLS_UP",
    "echo SETUP_DONE",
  ].join("\n");
  const out = await tat(SETUP, 1500);
  log("host", "gateway setup output", out.slice(-2200));
  if (!/CERT_ISSUED/.test(out)) throw new Error("certificate not issued (LE and BuyPass)");
  if (!/NGINX_TLS_UP/.test(out)) throw new Error("nginx TLS edge not up");

  // ---- deploy the patched build (rsync from WSL; no git/creds on the VMs) ----
  const RSYNC_EXCLUDES = ["--exclude", "var-private", "--exclude", ".ecf", "--exclude", "verify/v0.6-operator-https-e3",
    "--exclude", "*.sqlite", "--exclude", "*.log", "--exclude", "events*.ndjson", "--exclude", "evidence-*"];
  execFileSync("rsync", ["-az", "--delete", ...RSYNC_EXCLUDES,
    "-e", `ssh -i ${OPS_KEY} -o StrictHostKeyChecking=accept-new -o ConnectTimeout=20`,
    `${homedir()}/i460-e3/`, `ubuntu@${state.eip}:/opt/runx/`],
    { stdio: "inherit", timeout: 600_000 });
  execFileSync("ssh", ["-i", OPS_KEY, "-o", "StrictHostKeyChecking=accept-new",
    `ubuntu@${state.eip}`, "find /opt/runx -name node_modules -prune -o -name '*.ts' -print | head -3 && /usr/local/bin/node -v"],
    { encoding: "utf8", timeout: 60_000 });
  log("deploy", "patched build rsynced to /opt/runx");

  // The WSL copy was pnpm-installed from a sibling worktree: 28 absolute
  // symlinks point into /mnt/c/.../runx-i362-final (valid on WSL, dangling on
  // the gateway). Rewrite that prefix to /opt/runx; everything else is
  // relative and survives rsync untouched.
  const FIX = await tat([
    "set -x",
    "cd /opt/runx",
    'find . -type l -lname "/mnt/c/*" | while read -r l; do t=$(readlink "$l"); ln -sfn "$(echo "$t" | sed "s|^/mnt/c/xDev/kAiCreator/runx/runx-i362-final|/opt/runx|")" "$l"; done',
    'echo "REMAINING_FOREIGN=$(find . -type l -lname "/mnt/c/*" | wc -l)"',
    "test -f packages/cli/node_modules/zod/package.json && test -f packages/cli/node_modules/@ecf/contracts/package.json && echo DEPS_OK",
  ].join("\n"), 300);
  log("deploy", "symlink rewrite", FIX.slice(-400));
  if (!/REMAINING_FOREIGN=0/.test(FIX) || !/DEPS_OK/.test(FIX)) throw new Error("gateway node_modules not self-consistent after rewrite");

  // ---- worker VM: node + worker units over the private fabric ----------------
  const WORKER_SETUP = [
    "set -ex",
    `ssh -o StrictHostKeyChecking=accept-new ubuntu@${state.workerPriv} 'sudo mkdir -p /opt/i460 && sudo chown ubuntu:ubuntu /opt/i460'`,
    `scp -o StrictHostKeyChecking=accept-new /opt/node-${NODE_VER}-linux-x64.tar.xz ubuntu@${state.workerPriv}:/opt/i460/`,
    `ssh -o StrictHostKeyChecking=accept-new ubuntu@${state.workerPriv} 'set -ex; ` +
      `if [ ! -x /usr/local/bin/node ]; then sudo cp /opt/i460/${NODE_TAR} /opt/ && cd /opt && sudo tar xJf ${NODE_TAR} && sudo ln -sfn /opt/node-${NODE_VER}-linux-x64/bin/node /usr/local/bin/node; fi; ` +
      "/usr/local/bin/node -v'",
    `scp -o StrictHostKeyChecking=accept-new /opt/runx/verify/v0.6-cj6-restart-e3/worker.js ubuntu@${state.workerPriv}:/opt/i460/worker.js`,
    `ssh -o StrictHostKeyChecking=accept-new ubuntu@${state.workerPriv} 'set -ex; ` +
      `for t in a b; do p=$([ $t = a ] && echo 18101 || echo 18102); T=$(echo $t | tr a-z A-Z); ` +
      `printf "[Unit]\\nDescription=cj6 e3 worker %s\\nAfter=network.target\\n[Service]\\nExecStart=/usr/local/bin/node /opt/i460/worker.js %s %s ${state.workerPriv}\\nRestart=always\\nUser=ubuntu\\n[Install]\\nWantedBy=multi-user.target\\n" $T $T $p | sudo tee /etc/systemd/system/i460-worker-$t.service >/dev/null; done; ` +
      "sudo systemctl daemon-reload; sudo systemctl enable --now i460-worker-a i460-worker-b; sleep 1; sudo systemctl is-active i460-worker-a i460-worker-b'",
    `curl -s --max-time 6 http://${state.workerPriv}:18101/__hits && echo && curl -s --max-time 6 http://${state.workerPriv}:18102/__hits && echo && echo WORKER_FABRIC_OK`,
  ].join("\n");
  const wout = await tat(WORKER_SETUP, 900);
  log("worker", "worker VM setup output", wout.slice(-1200));
  if (!/WORKER_FABRIC_OK/.test(wout)) throw new Error("worker fabric path not proven");

  state.topology = "sg-cell-nginx-direct";
  delete state.error; delete state.partial;
  saveState();
  log("done", `cell ready: https://${HOST} gw=${state.gatewayId} worker=${state.workerId} (${state.workerPriv})`);
} catch (e) {
  log("fatal", String(e).slice(0, 600));
  saveState({ partial: true, error: String(e).slice(0, 300) });
  process.exit(1);
}
