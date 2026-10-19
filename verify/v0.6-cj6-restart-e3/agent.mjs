/**
 * v0.6-cj6-restart-e3 — standalone Cell agent (worker-B side) for the stock
 * `ecf serve` restart leg.
 *
 * A real Cell agent outlives any single CP process: it survives the
 * cell-plane teardown AND the stock `ecf serve` restarts, polling whichever
 * CP currently listens on 127.0.0.1:18190. Its token is minted locally with
 * the stable operator agent secret (ECF_AGENT_SECRET discipline: the secret
 * is operator configuration, tokens derive from it) via the product's own
 * signAgentToken — exactly what the CP's gateway.issueToken produces for the
 * same (agent_id, lease_id, epoch).
 *
 * Harness-owned (disclosed): this minimal agent, worker unit restarts.
 *
 * Env: I460_AGENT_SECRET (stable), I460_FACTS (facts-b JSON written by the
 * cell-plane /setup-b), I460_RUN, I460_EVENTS, I460_API_PORT,
 * I460_WORKER_HOST (private worker VM address).
 */
import { createHash } from "node:crypto";
import { appendFileSync, readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..", "..");
const { signAgentToken } = await import(join(ROOT, "packages/contracts/src/agent.ts"));

const RUN = process.env.I460_RUN ?? "e3";
const EVENTS = process.env.I460_EVENTS ?? join(HERE, "events-remote.ndjson");
const API_PORT = Number(process.env.I460_API_PORT ?? 18190);
const WORKER_HOST = process.env.I460_WORKER_HOST ?? "127.0.0.1";
const SECRET = process.env.I460_AGENT_SECRET ?? "";
if (SECRET.length < 16) throw new Error("I460_AGENT_SECRET required");
const facts = JSON.parse(readFileSync(process.env.I460_FACTS, "utf8"));
const agent = { id: `agent-cj6e3-${facts.side}`, incarnation: `inc-cj6e3-${facts.side}` };
const token = signAgentToken({ agent_id: agent.id, lease_id: facts.lease_id, epoch: facts.epoch }, SECRET);

function ev(step, note, detail) {
  const e = { t: new Date().toISOString(), run: RUN, proc: `agent-${facts.side}`, step, note, detail };
  try { appendFileSync(EVENTS, JSON.stringify(e) + "\n"); } catch {}
  process.stdout.write(`[${e.t}] ${step}: ${note}\n`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function capability() {
  return {
    capability_id: `cap-cj6e3-${facts.side}`, protocol: "runx-environment", protocol_version: "1",
    workspace_contract_version: "0.4.0-workspace-r1", checkpoint_contract_version: "0.4.0-chk001-r1",
    tuples: [{ platform: "linux/amd64", network_enforcer: "n001-netns-nft", oci_runtime: "net001-gated-oci" }],
  };
}
function ensureWorker() {
  if (WORKER_HOST === "127.0.0.1") return;
  try {
    execFileSync("ssh", ["-o", "StrictHostKeyChecking=accept-new", "-o", "ConnectTimeout=8",
      `ubuntu@${WORKER_HOST}`, `sudo systemctl restart i460-worker-${facts.side}`],
      { stdio: "ignore", timeout: 20_000 });
    ev("worker", `worker ${facts.side} restarted on private worker VM`, {});
  } catch (e) { ev("worker", "remote restart failed", String(e).slice(0, 160)); }
}
async function reportRunning(executionId) {
  const proof = {
    service_id: "service-cj6e3", env_id: facts.env_id, execution_id: executionId,
    owner_id: facts.owner_id, generation: facts.generation, lease_id: facts.lease_id,
    epoch: facts.epoch, agent_incarnation_id: agent.incarnation,
    workload_container_id: `ctr-cj6e3-${facts.side}`, enforcer_id: "nft-cj6e3",
    checked_at: new Date().toISOString(), live_container_and_gate_verified: true,
  };
  const r = await fetch(`http://127.0.0.1:${API_PORT}/v1/agent/environment/service-running`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(proof), signal: AbortSignal.timeout(10_000),
  });
  const body = await r.json().catch(() => null);
  ev("report", "service-running reported", { status: r.status, body });
  return body;
}

let fails = 0;
ev("boot", "standalone agent up (token minted from stable operator secret)", {
  agent_id: agent.id, incarnation: agent.incarnation, lease_id: facts.lease_id, epoch: facts.epoch,
});
for (;;) {
  try {
    const r = await fetch(`http://127.0.0.1:${API_PORT}/v1/agent/environment/poll`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ agent_id: agent.id, agent_incarnation_id: agent.incarnation, capability: capability() }),
      signal: AbortSignal.timeout(10_000),
    });
    const body = await r.json().catch(() => null);
    if (!r.ok || body == null) {
      fails += 1;
      if (fails === 1 || fails % 50 === 0) ev("poll", "poll rejected", { status: r.status, body });
    } else {
      if (fails > 0) ev("poll", "poll recovered", { afterFails: fails });
      fails = 0;
      if (body.command != null) {
        ev("poll", "execute command received", { command_id: body.command.command_id, execution_id: body.command.execution_id });
        ensureWorker();
        await reportRunning(body.command.execution_id);
      }
    }
  } catch (e) {
    fails += 1;
    if (fails === 1 || fails % 50 === 0) ev("poll", "poll error", String(e).slice(0, 160));
  }
  await sleep(400);
}
