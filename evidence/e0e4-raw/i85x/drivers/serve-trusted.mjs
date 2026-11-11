// Operator trusted-SSH composition entry for the i85x-hk host-key subleg.
//
// The product design (see packages/cli/test/v06-ssh-serve-composition.test.ts)
// keeps ordinary `ecf serve` SSH-disabled on purpose: SSH admission exists only
// through the trusted operator DI parameter. This wrapper IS that operator
// composition, bound to the REAL Linux systemd operator, the REAL Linux UNIX
// peer verifier and the REAL watchdog linux driver (default driver module).
//
// Lane semantics: the Worker SSH bridge (worker_ssh_info MCP tool) composes its
// OWN currentness reader + grant service inside the CP (createWorkerSshBridge)
// over the live store/leases/gateway host keys — nothing in this wrapper
// substitutes for that authority. The wrapper-supplied v06SshGateway resolver
// feeds only the CP's CJ6/Environment grant lane, which this deployment does
// not use: those callbacks fail closed (resolveTarget null / access false /
// principal not current). The gateway identity itself (id + host key
// fingerprint) must match the env-pinned identity serve validates.
import { exec } from "node:child_process";
import { promisify } from "node:util";
import { parseSshEd25519PublicKey } from "./packages/contracts/src/index.ts";
import { run as serveRun } from "./packages/cli/src/commands/serve.ts";
import { createV06LinuxSshSystemdOperator } from "./packages/cli/src/v06-ssh-systemd-operator.ts";
import { createV06LinuxUnixPeerVerifier } from "./packages/cli/src/v06-ssh-peer-credentials-linux.ts";

const run = promisify(exec);
const SYSTEMCTL = "/usr/bin/systemctl";
// systemd 255 cannot instantiate template Service= for Accept=yes sockets (the
// product's rendered socket artifact targets >=256). The operator composition
// here uses an equivalent connection dispatcher that spawns every connection's
// sshd -i inside a transient runx-ssh@<n>-<local>-<peer>.service unit — the
// same unit shape peer verification, admission and fencing verify.
const INTAKE_UNIT = "runx-gw-dispatch.service";

async function showProp(unit, prop) {
  const { stdout } = await run(`${SYSTEMCTL} show --value --property=${prop} "${unit}"`, { timeout: 4000 });
  return stdout.trim();
}

const env = process.env;
const gatewayHostKey = (env.ECF_SSH_GATEWAY_HOST_PUBLIC_KEY ?? "").trim();
const clientGatewayKey = (env.ECF_SSH_CLIENT_GATEWAY_PUBLIC_KEY ?? "").trim();
const gatewayHost = parseSshEd25519PublicKey(gatewayHostKey);
const clientKey = parseSshEd25519PublicKey(clientGatewayKey);
if (gatewayHost == null || clientKey == null) {
  console.error("[i85x-serve] gateway/client public keys missing or invalid");
  process.exit(2);
}

const systemdOps = createV06LinuxSshSystemdOperator();
const peerVerifier = createV06LinuxUnixPeerVerifier();

const control = {
  attestUnit: systemdOps.attestUnit,
  unitAlive: systemdOps.unitAlive,
  terminateUnit: systemdOps.terminateUnit,
  listLiveDedicatedUnits: async () => {
    const { stdout } = await run(
      `${SYSTEMCTL} list-units --plain --no-legend --all 'runx-ssh@*.service'`, { timeout: 4000 });
    const names = stdout.split("\n")
      .map(l => l.trim().split(/\s+/)[0] ?? "")
      .filter(u => u.startsWith("runx-ssh@") && u.endsWith(".service"));
    const out = [];
    for (const unit of names) {
      if ((await showProp(unit, "ActiveState")) !== "active") continue;
      out.push({
        unit,
        cgroup: await showProp(unit, "ControlGroup"),
        invocation_id: await showProp(unit, "InvocationID"),
      });
    }
    return out;
  },
  pauseAndVerifySshIntake: async () => {
    await run(`${SYSTEMCTL} stop ${INTAKE_UNIT} 2>/dev/null || true`, { timeout: 4000 });
    await run(`${SYSTEMCTL} reset-failed ${INTAKE_UNIT} 2>/dev/null || true`, { timeout: 4000 });
    // ground truth: no LISTEN socket on the intake port (ss prints a header
    // even with zero matches — an empty-string check can never be true)
    const { stdout } = await run(`ss -ltn 'sport = :22' || true`, { timeout: 4000 });
    return !stdout.split("\n").some(l => l.includes("LISTEN"));
  },
  resumeSshIntake: async () => {
    await run(`${SYSTEMCTL} reset-failed ${INTAKE_UNIT} 2>/dev/null || true`, { timeout: 4000 });
    await run(`${SYSTEMCTL} start ${INTAKE_UNIT}`, { timeout: 4000 });
    // Type=simple turns active before the listener binds — poll briefly
    for (let i = 0; i < 25; i++) {
      const { stdout } = await run(`ss -ltn 'sport = :22' || true`, { timeout: 4000 });
      if (stdout.split("\n").some(l => l.includes("LISTEN"))) return true;
      await new Promise(r => setTimeout(r, 200));
    }
    return false;
  },
  verifyUnixPeer: peerVerifier,
};

const v06SshGateway = {
  gateway: {
    id: env.ECF_SSH_GATEWAY_ID,
    host_key_fingerprint: gatewayHost.fingerprint,
    host_public_key: gatewayHostKey,
  },
  // CJ6/Environment lane: no environments exist in this deployment — fail closed.
  resolver: { resolveTarget: async () => null },
  canAccessInstance: async () => false,
  isClientGatewayKeyApproved: async ({ client_gateway_key_fingerprint }) =>
    client_gateway_key_fingerprint === clientKey.fingerprint,
  isPrincipalCurrent: async () => false,
};

const v06SshSessions = {
  gatewayAccount: env.ECF_SSH_GATEWAY_USERNAME,
  socketPath: "/run/runx-gw/auth.sock",
  runDir: "/run/runx-gw/watchdog",
  control,
  // watchdog: real Linux driver module by product default; default timings.
};

console.log(`[i85x-serve] composing trusted SSH: gateway=${env.ECF_SSH_GATEWAY_ID} account=${env.ECF_SSH_GATEWAY_USERNAME}`);

const code = await serveRun(
  ["--config", "/opt/runx85x/ecf85x.config.json", "--mcp-port", "8899"],
  {
    env: process.env,
    stdout: s => process.stdout.write(s.endsWith("\n") ? s : s + "\n"),
    stderr: s => process.stderr.write(s.endsWith("\n") ? s : s + "\n"),
  },
  {
    trustedSsh: { v06SshGateway, v06SshSessions },
    signalSource: process, // real SIGINT/SIGTERM lifecycle under systemd-run
  },
);
process.exit(code);
