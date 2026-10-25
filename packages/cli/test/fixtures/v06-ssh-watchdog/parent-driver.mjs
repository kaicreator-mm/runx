/**
 * T07 process-independence driver: plays the serve/CP parent. Composes the
 * production watchdog supervisor (which forks the DETACHED watchdog child),
 * binds one fake SSH unit through the acknowledged handoff, then stays
 * alive until the test SIGKILLs it. The grandchild must survive, detect the
 * loss and fence its bound session by itself.
 */
import { existsSync, writeFileSync } from "node:fs";
import { createV06SshWatchdogSupervisor } from "../../../src/v06-ssh-watchdog-supervisor.ts";

const [statePath, runDir, markerPath, driverPath, triggerPath, fencedMarkerPath] = process.argv.slice(2);
const mode = process.env.WATCHDOG_DRIVER_MODE ?? "bind";
const fail = (reason) => {
  writeFileSync(markerPath, JSON.stringify({ ok: false, reason }));
  process.exit(1);
};

// The fake OS driver executes INSIDE the watchdog child process; it reads
// and writes the unit state file like a real systemd operator would.
writeFileSync(driverPath, `import { readFileSync, writeFileSync } from "node:fs";
const read = () => JSON.parse(readFileSync(${JSON.stringify(statePath)}, "utf8"));
const write = (s) => writeFileSync(${JSON.stringify(statePath)}, JSON.stringify(s));
export default {
  async attestUnit(s) {
    const u = read().units[s.unit];
    return u != null && u.alive === true && u.invocation_id === s.invocation_id;
  },
  async unitAlive(unit) {
    const u = read().units[unit];
    return u != null && u.alive === true;
  },
  async terminateUnit(unit) {
    const st = read();
    const u = st.units[unit];
    if (u == null || u.alive !== true) return "ALREADY_GONE";
    u.alive = false;
    write(st);
    return "TERMINATED";
  },
};
`);

const fp = (c) => "SHA256:" + c.repeat(43);
const grant = {
  grant_id: "grant-a", effective_tenant: "tenant-a",
  deployment_id: "deployment-a", principal_ref: "user-a",
  instance_id: "instance-a", owner_id: "owner-a", generation: 2,
  lease_id: "lease-a", epoch: 4, agent_incarnation_id: "inc-a",
  gateway_id: "gateway-a", gateway_key_fingerprint: fp("a"),
  client_gateway_key_fingerprint: fp("b"),
  target_private_ip: "10.20.0.15", target_ssh_port: 22,
  target_host_key_fingerprint: fp("c"),
  issued_at: new Date(Date.now() - 60_000).toISOString(),
  expires_at: new Date(Date.now() + 300_000).toISOString(),
  state: "ACTIVE", revision: 1,
};
const victim = {
  unit: "runx-ssh@victim.service",
  cgroup: "/system.slice/runx-ssh@victim.service",
  invocation_id: "a".repeat(32),
};
const victim2 = {
  unit: "runx-ssh@victim2.service",
  cgroup: "/system.slice/runx-ssh@victim2.service",
  invocation_id: "d".repeat(32),
};

const bindOnly = process.env.WATCHDOG_DRIVER_BIND_ONLY === "0";
const supervisor = createV06SshWatchdogSupervisor({
  run_id: "watchdog-process-test",
  run_dir: runDir,
  // A loaded CI box can stall the parent event loop for seconds; the
  // heartbeat timeout is 4x this value, and a false parent-lost
  // self-termination would break the controlled-restart scenario setup.
  heartbeat_ms: 2000,
  request_timeout_ms: 15000,
  sweep_interval_ms: 500,
  sweep_batch_limit: 8,
  driver_module_path: driverPath,
}, {
  readGrant: (id) => (id === grant.grant_id ? grant : null),
  admitGatewayKey: async () => true,
}, () => { /* supervisor events are not the evidence; the receipt is */ });

try {
  const started = await supervisor.start();
  if (started.state !== "READY") {
    fail("watchdog start: " + started.reason);
  }
  if (mode === "restart") {
    // Controlled-restart continuity proof: bind a fresh session on the
    // replacement watchdog, then fence it on trigger and record the result.
    const bound2 = await supervisor.bindSession(grant, victim2);
    if (bound2.state !== "BOUND") {
      fail("restart bind outcome: " + bound2.state + " " + (bound2.reason ?? ""));
    }
    writeFileSync(markerPath, JSON.stringify({
      ok: true, parent_pid: process.pid, watchdog_pid: started.pid,
    }));
    const triggerDeadline = Date.now() + 60_000;
    while (!existsSync(triggerPath) && Date.now() < triggerDeadline) {
      await new Promise((r) => setTimeout(r, 100));
    }
    const fenced = await supervisor.fenceGrant(grant.grant_id);
    writeFileSync(fencedMarkerPath, JSON.stringify({
      ok: Array.isArray(fenced) && fenced.some((o) => o.state === "FENCED"),
      outcomes: fenced,
    }));
    process.exit(0);
  }
  if (mode === "start-only") {
    // R6 cross-process restart race: prove ONLY readiness — no binding —
    // then keep the heartbeat alive so the winner's watchdog stays live
    // until the test shuts it down.
    if (started.state !== "READY") {
      fail("watchdog start: " + started.reason);
    }
    writeFileSync(markerPath, JSON.stringify({
      ok: true, parent_pid: process.pid, watchdog_pid: started.pid,
    }));
    setInterval(() => {}, 10_000);
  } else {
    if (!bindOnly) {
      const bound = await supervisor.bindSession(grant, victim);
      if (bound.state !== "BOUND") {
        fail("bind outcome: " + bound.state + " " + (bound.reason ?? ""));
      }
    }
    writeFileSync(markerPath, JSON.stringify({
      ok: true, parent_pid: process.pid, watchdog_pid: started.pid,
    }));
    // Keep the heartbeat flowing until the test SIGKILLs this process.
    setInterval(() => {}, 10_000);
  }
} catch (err) {
  fail(String(err));
}
