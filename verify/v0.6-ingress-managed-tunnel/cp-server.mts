/**
 * Q06P (#362 remediation #3 successor) E3 — P1: Control Plane currentness source.
 *
 * Real product code: createV06IngressCurrentnessReader over a REAL SqliteStore
 * (v0.6 exposure/service records) with environment/owner/execution/live-agent
 * projections supplied by the harness rig (same shape as the X01 suite rig).
 * Adapted from the #360 predecessor harness (verify/v0.6-service-ingress/) with
 * q06t_* resource names, a dynamic future expires_at, and a CP surface bound on
 * 0.0.0.0:18092 so the WINDOWS host client (the genuinely external compartment
 * of this diagnostic) can read counters and trigger rollover/outage.
 * Exposes:
 *   POST /currentness  {route} -> product readCurrent result (+ request counter)
 *   POST /roll         -> epoch rollover to the replacement owner
 *   POST /hits         -> how many currentness reads happened
 *   POST /fail         -> simulate CP store/registry outage (reader throws)
 * The HTTP surface is harness-owned (evidence dir), NOT product authority.
 */
import { createServer } from "node:http";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createV06IngressCurrentnessReader } from "../../packages/control-plane/src/v06-ingress-currentness.ts";
import { SqliteStore } from "../../packages/control-plane/src/store/sqlite.ts";

const PORT = Number(process.env.Q06T_CP_PORT ?? 18092);
const TENANT = "tenant-q06t";
const DEPLOY = "dep-q06t";
const EXPIRES_AT = process.env.Q06T_EXPIRES_AT ?? new Date(Date.now() + 2 * 3600_000).toISOString();

const db = new SqliteStore(join(tmpdir(), `q06t-cp-${Date.now()}.sqlite`));

let service = {
  service_id: "svc-q06t", desired_state: "RUNNING",
  environment_id: "env-q06t", oci_runtime_revision_ref: "oci-01",
  execution_id: "exec-01", owner_id: "owner-01", generation: 2,
  admitted_owner_lease_id: "lease-01", admitted_owner_epoch: 3,
  agent_incarnation_id: "inc-01", observed_health: "READY",
};
let env = {
  env_id: "env-q06t", tenant: TENANT, revision_id: "revision-01",
  workspace_contract: { root: "/workspace", contract_version: "1" },
  compute: { cpu: 1, memory_gib: 1, disk_gib: 5, scratch_gib: 0, gpu: 0, arch: "x86_64", interruptible: true, max_seconds: 3600, isolation: "vm_or_trusted_pool", regions: [], provider: "", capabilities: [], billing: ["spot", "on_demand"] },
  network: { egress_class: "registries", max_mbps: null, max_external_bytes: null, max_external_cost: null, allowlist: [], budget_action: "deny" },
  state: "READY", generation: 2, state_version: 4,
  current_owner_id: "owner-01", current_checkpoint_id: null, next_checkpoint_revision: 1, active_operation_id: "op-execute-01", deleted_at: null,
};
let owner = {
  owner_id: "owner-01", env_id: "env-q06t", generation: 2,
  allocation: { kind: "lease", lease_id: "lease-01", epoch: 3 },
  node_id: "agent-01", agent_incarnation_id: "inc-01",
  materialization_id: "mat-01", actual_digest: "sha256:abc",
  workspace_instance: "workspace-01", capability_id: "cap-01",
  enforcer_id: "nft-01", ended_at: null,
};
let execution = {
  execution_id: "exec-01", env_id: "env-q06t", owner_id: "owner-01",
  generation: 2, agent_incarnation_id: "inc-01", op_id: "op-execute-01",
  spec: { command: ["service"], timeout_seconds: 3600, side_effects: "none", env: {}, workdir: null },
  status: "STARTED", gate_id: "gate-01", stdout_ref: null, stderr_ref: null, result: null,
};
let route = {
  exposure_id: "exp-q06t", service_id: "svc-q06t", effective_tenant: TENANT, deployment_id: DEPLOY,
  visibility: "authenticated", protocol: "http", public_visibility_approved: false,
  policy_revision: "policy-01", generation: 2, lease_id: "lease-01", epoch: 3,
  owner_id: "owner-01", agent_incarnation_id: "inc-01", execution_id: "exec-01",
  route_target: "cell_ingress_guard", approved_cell_ingress_identity: "guard-q06t",
  private_target_ref: "cell-private:service-a", route_generation: 7,
  expires_at: EXPIRES_AT, receipt_nonce: "nonce-01",
};
let outage = false;
let live = true;
let reads = 0;

let exposureRev = 0;
let serviceRev = 0;
function writeRecords() {
  const now = new Date().toISOString();
  if (exposureRev === 0) {
    db.createV06ProductRecord({ effective_tenant: TENANT, record_kind: "exposure", record_id: route.exposure_id, state: "HEALTHY", payload: route, revision: 0, create_request_key: "exposure-key-1", create_input_hash: "h", created_at: now, updated_at: now });
    exposureRev = 1;
  } else {
    db.compareAndSwapV06ProductRecord({ effective_tenant: TENANT, record_kind: "exposure", record_id: route.exposure_id, expected_revision: exposureRev, next_state: "HEALTHY", next_payload: route, updated_at: now });
    exposureRev += 1;
  }
  if (serviceRev === 0) {
    db.createV06ProductRecord({ effective_tenant: TENANT, record_kind: "service", record_id: service.service_id, state: "READY", payload: service, revision: 0, create_request_key: "service-key-1", create_input_hash: "h", created_at: now, updated_at: now });
    serviceRev = 1;
  } else {
    db.compareAndSwapV06ProductRecord({ effective_tenant: TENANT, record_kind: "service", record_id: service.service_id, expected_revision: serviceRev, next_state: "READY", next_payload: service, updated_at: now });
    serviceRev += 1;
  }
}
writeRecords();

const store = {
  getV06ProductRecord: (input) => db.getV06ProductRecord(input),
  getEnvironment: () => env,
  getEnvironmentOwner: () => owner,
  listEnvironmentHistory: () => ({ executions: [execution], operations: [] }),
};
const registry = { listLiveEnvironmentAgents: () => (live ? [{ agent_id: owner.node_id, agent_incarnation_id: owner.agent_incarnation_id }] : []) };
const reader = createV06IngressCurrentnessReader({ domain: { tenant: TENANT, deployment_id: DEPLOY }, store, registry });

const server = createServer(async (req, res) => {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
  if (req.method === "POST" && req.url === "/currentness") {
    reads += 1;
    try {
      if (outage) throw new Error("simulated CP store outage");
      const result = await reader.readCurrent(body.route);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(result));
    } catch (err) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ available: false, reason: "INGRESS_UNAVAILABLE", error: String(err).slice(0, 120) }));
    }
    return;
  }
  if (req.method === "POST" && req.url === "/roll") {
    // Replacement owner: epoch 4, new lease/owner/exec/incarnation; the OLD
    // route stays pinned at the guard (old generation) — it must go stale.
    owner = { ...owner, owner_id: "owner-02", generation: 3, allocation: { kind: "lease", lease_id: "lease-02", epoch: 4 }, node_id: "agent-02", agent_incarnation_id: "inc-02", ended_at: null };
    execution = { ...execution, execution_id: "exec-02", owner_id: "owner-02", generation: 3, agent_incarnation_id: "inc-02", status: "STARTED" };
    env = { ...env, generation: 3, state_version: 5, current_owner_id: "owner-02" };
    service = { ...service, execution_id: "exec-02", owner_id: "owner-02", generation: 3, admitted_owner_lease_id: "lease-02", admitted_owner_epoch: 4, agent_incarnation_id: "inc-02" };
    route = { ...route, lease_id: "lease-02", epoch: 4, owner_id: "owner-02", agent_incarnation_id: "inc-02", execution_id: "exec-02", generation: 3, route_generation: 8, receipt_nonce: "nonce-02" };
    writeRecords();
    res.writeHead(200); res.end(JSON.stringify({ rolled: true, epoch: route.epoch, route_generation: route.route_generation }));
    return;
  }
  if (req.method === "POST" && req.url === "/hits") {
    res.writeHead(200); res.end(JSON.stringify({ reads }));
    return;
  }
  if (req.method === "POST" && req.url === "/fail") {
    outage = true;
    res.writeHead(200); res.end(JSON.stringify({ outage: true }));
    return;
  }
  if (req.method === "POST" && req.url === "/restore") {
    outage = false;
    res.writeHead(200); res.end(JSON.stringify({ outage: false }));
    return;
  }
  res.writeHead(404); res.end("{}");
});
server.listen(PORT, "127.0.0.1", () => {
  process.stdout.write(`q06t CP currentness source on 127.0.0.1:${PORT} (expires_at=${EXPIRES_AT})\n`);
});
