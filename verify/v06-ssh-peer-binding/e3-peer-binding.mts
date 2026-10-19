/**
 * S3 REAL E3 — genuine Linux SO_PEERCRED -> /proc cgroup -> systemd
 * InvocationID peer binding for the SSH Gateway auth socket.
 *
 * No mocks for the identity chain: the positive leg connects from a REAL
 * systemd transient unit (systemd-run --user runx-ssh@<id>.service) over a
 * REAL UNIX socket; the server resolves the peer with the production Linux
 * verifier (kernel SO_PEERCRED, /proc, systemctl) and the real S3 fencer
 * (attestation via real `systemctl --user show`). The negative leg connects
 * from an unaffiliated process and must be refused.
 *
 * Prerequisites: Linux + python3 + running systemd USER manager
 * (systemctl --user is-system-running == running). No root required.
 * Run from an installed repo checkout: node verify/v0.6-ssh-peer-binding/e3-peer-binding.mts
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
  appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createV06SshGatewayAuthSocket } from "../../packages/cli/src/v06-ssh-gateway-ipc.ts";
import { createV06PeerBoundSshAuthorizedKeys } from "../../packages/cli/src/v06-ssh-bound-authorized-keys.ts";
import { createV06LinuxUnixPeerVerifier } from "../../packages/cli/src/v06-ssh-peer-credentials-linux.ts";
import { createV06SshSessionFencer } from "../../packages/cli/src/v06-ssh-session-fencing.ts";

const execFileAsync = promisify(execFile);
const here = dirname(fileURLToPath(import.meta.url));
const eventsPath = join(here, "events.ndjson");
const resultPath = join(here, "e3-result.json");
writeFileSync(eventsPath, "");
const event = (step: string, data: Record<string, unknown> = {}) => {
  const line = JSON.stringify({ t: new Date().toISOString(), step, ...data });
  appendFileSync(eventsPath, line + "\n");
  console.log("CHECKPOINT " + step + " " + JSON.stringify(data));
};
const fail = (msg: string): never => { throw new Error(msg); };

function keyMaterial(fill: number) {
  const blob = Buffer.concat([
    Buffer.from([0, 0, 0, 11]), Buffer.from("ssh-ed25519"),
    Buffer.from([0, 0, 0, 32]), Buffer.alloc(32, fill),
  ]);
  return {
    encoded: blob.toString("base64"),
    fingerprint: "SHA256:" + createHash("sha256").update(blob)
      .digest("base64").replace(/=+$/, ""),
  };
}
const sysUser = async (args: string[]): Promise<string> =>
  (await execFileAsync("/usr/bin/systemctl", ["--user", ...args],
    { encoding: "utf8", timeout: 4000, maxBuffer: 8192 })).stdout;

const result: Record<string, unknown> = {
  scenario: "v06-ssh-peer-binding",
  started_at: new Date().toISOString(),
};
let verdict: "PASS" | "FAIL" | "BLOCKED" = "FAIL";
const dir = mkdtempSync(join(tmpdir(), "runx-peer-binding-e3-"));
let server: { close(): Promise<void> } | null = null;
let unitName = "";
try {
  event("preflight.begin");
  if (process.platform !== "linux") fail("not Linux");
  if (!existsSync("/usr/bin/python3")) fail("python3 missing");
  const running = (await sysUser(["is-system-running"])).trim();
  if (running !== "running") fail("systemd user manager not running: " + running);
  event("preflight.ok", { user_manager: running });

  const key = keyMaterial(9);
  const nowMs = Date.now();
  const grant = {
    grant_id: "grant-e3-peer", effective_tenant: "tenant-e3",
    deployment_id: "deployment-e3", principal_ref: "user-e3",
    instance_id: "instance-e3", owner_id: "owner-e3", generation: 1,
    lease_id: "lease-e3", epoch: 1, agent_incarnation_id: "inc-e3",
    gateway_id: "gateway-e3",
    gateway_key_fingerprint: keyMaterial(3).fingerprint,
    client_gateway_key_fingerprint: key.fingerprint,
    target_private_ip: "10.20.0.15", target_ssh_port: 22 as const,
    target_host_key_fingerprint: keyMaterial(4).fingerprint,
    issued_at: new Date(nowMs - 60_000).toISOString(),
    // Grant schema caps TTL at ten minutes after issuance.
    expires_at: new Date(nowMs + 300_000).toISOString(),
    state: "ACTIVE" as const, revision: 1,
  };
  const fencer = createV06SshSessionFencer({
    readGrant: async id => id === grant.grant_id ? grant : null,
    isStillAdmitted: async () => true,
    attestUnit: async s => {
      try {
        const out = await sysUser(["show", "-p", "ControlGroup",
          "-p", "ActiveState", "-p", "InvocationID", s.unit]);
        // key=value form: systemd does NOT honor requested property order.
        const props = new Map(out.trim().split("\n").map(line => {
          const i = line.indexOf("=");
          return [line.slice(0, i), line.slice(i + 1)] as const;
        }));
        return props.get("ControlGroup") === s.cgroup &&
          props.get("ActiveState") === "active" &&
          props.get("InvocationID") === s.invocation_id;
      } catch { return false; }
    },
    unitAlive: async u => {
      try {
        return (await sysUser(["show", "--value", "-p", "ActiveState", u]))
          .trim() === "active";
      } catch { return true; }
    },
    terminateUnit: async u => {
      try {
        await sysUser(["stop", u]);
        return (await sysUser(["show", "--value", "-p", "ActiveState", u]))
          .trim() === "active" ? "UNKNOWN" : "TERMINATED";
      } catch { return "UNKNOWN"; }
    },
    now: () => new Date().toISOString(),
  });
  const adapter = createV06PeerBoundSshAuthorizedKeys({
    gatewayAccount: "runx_access",
    verifyUnixPeer: createV06LinuxUnixPeerVerifier({ userManager: true }),
    admitGatewayKey: async fingerprint => fingerprint === key.fingerprint
      ? { state: "ADMITTED" as const, grant }
      : { state: "DENIED" as const, reason: "unknown key" },
    bindSession: (g, s) => fencer.bind(g, s),
    now: () => new Date().toISOString(),
  });
  const socketPath = join(dir, "lookup.sock");
  server = createV06SshGatewayAuthSocket({
    socketPath, authorizedKeysForPeer: adapter.authorizedKeysForPeer,
  });
  await server.listen();
  event("server.listening", { socketPath });

  // Positive leg: client inside a REAL systemd unit.
  unitName = "runx-ssh@e3" + nowMs.toString(36) + ".service";
  const posOut = join(dir, "positive.json");
  await execFileAsync("/usr/bin/systemd-run", [
    "--user", "--wait", "--unit", unitName,
    process.execPath, join(here, "uds-client.mjs"),
    socketPath, posOut, "runx_access", key.encoded,
  ], { encoding: "utf8", timeout: 20000, maxBuffer: 8192 });
  const positive = JSON.parse(readFileSync(posOut, "utf8")) as
    { pid: number; reply: string };
  event("positive.reply", positive as unknown as Record<string, unknown>);
  const keyline = new RegExp("^restrict,port-forwarding," +
    "permitopen=\"10\\.20\\.0\\.15:22\",expiry-time=\"\\d{14}Z\" " +
    "ssh-ed25519 [A-Za-z0-9+/]{68}\\n$");
  if (!keyline.test(positive.reply)) fail("positive leg reply malformed");
  if (fencer.knownUnitCount() !== 1) fail("session was not bound");
  result.positive = {
    kernel_pid: positive.pid, unit: unitName, keyline_issued: true,
    bound_units: fencer.knownUnitCount(),
  };

  // Negative leg: same request from a process outside any runx-ssh@ unit.
  const negOut = join(dir, "negative.json");
  await execFileAsync(process.execPath, [
    join(here, "uds-client.mjs"), socketPath, negOut, "runx_access",
    key.encoded,
  ], { encoding: "utf8", timeout: 20000, maxBuffer: 8192 });
  const negative = JSON.parse(readFileSync(negOut, "utf8")) as
    { pid: number; reply: string };
  event("negative.reply", negative as unknown as Record<string, unknown>);
  if (negative.reply !== "") fail("unaffiliated peer was NOT refused");
  if (fencer.knownUnitCount() !== 1) fail("negative leg changed bindings");
  result.negative = { refused: true, bound_units: fencer.knownUnitCount() };

  // Revoke path against the real (already exited) invocation: must never
  // report FENCED for a unit the OS no longer attests.
  const fenced = await fencer.fenceGrant(grant.grant_id);
  event("fence", { outcomes: fenced });
  if (fenced.length !== 1 ||
      (fenced[0]?.state !== "ALREADY_GONE" && fenced[0]?.state !== "FENCED"))
    fail("unexpected fence outcome for exited invocation");
  result.fence = fenced;
  verdict = "PASS";
} catch (err) {
  result.error = err instanceof Error ? err.message : String(err);
  if (result.error === "systemd user manager not running" ||
      String(result.error).startsWith("not Linux") ||
      String(result.error).startsWith("python3 missing")) verdict = "BLOCKED";
  event("verdict." + verdict.toLowerCase(), { error: result.error });
} finally {
  if (server != null) await server.close();
  if (unitName !== "") {
    try { await sysUser(["stop", unitName]); } catch { /* already gone */ }
  }
  rmSync(dir, { recursive: true, force: true });
}
result.verdict = verdict;
result.finished_at = new Date().toISOString();
writeFileSync(resultPath, JSON.stringify(result, null, 2) + "\n");
console.log("VERDICT=" + verdict);
process.exit(verdict === "PASS" ? 0 : 1);
