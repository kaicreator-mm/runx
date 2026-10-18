/**
 * CJ6 final — restart-path decisive probe at the PINNED SHA 7f38e782.
 *
 * Real product composition only (run9 patterns, zero SQL forgery, no mocked
 * readers): buildSystem(dev) + real SqliteStore FILE + real ENV002/ENV003/
 * ALLOC001 domain + real agent protocol over the real CP api + real operator
 * proxy (loopback vantage). Two compositions on the SAME DB file model the
 * `ecf serve` restart (the store plane is what the restart re-reads).
 *
 * Journey under test (the operator-prescribed restart path):
 *   P1  setup env-a / owner A / service READY(A) -> publish gen1 -> proxy 200(A)
 *   P2  real ALLOC001 releaseEnvironment (revoke A owner/lease) -> proxy 503
 *   P3  exposure record must be UNTOUCHED (lease-level revoke)
 *   P4  fresh env-b / owner B / lease B fully READY via real APIs (Worker B)
 *   P5  attempt to re-admit the PINNED service id onto env-b via every shipped
 *       product path (start API, authenticated running evidence)
 *   P6  "restart": NEW composition on the SAME DB with a gen+1 profile (fresh
 *       nonce, target worker B) -> publishApprovedV06Exposure() -> exact result
 *   P7  fences: gen1 replay (same nonce), gen3 skipped generation; record must
 *       stay unmutated; proxy must stay 503.
 *
 * Exit 0 = probe executed; verdict in probe-result.json.
 */
import { createServer as createHttpServer } from "node:http";
import { createHash, randomBytes } from "node:crypto";
import { appendFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const ROOT = "C:/xDev/kAiCreator/runx/runx-i460-cj6final";
const OUT = "C:/xDev/kAiCreator/runx/_tmp/cj6final";
const P = (rel) => pathToFileURL(join(ROOT, rel)).href;
const { loadConfig } = await import(P("packages/cli/src/config.ts"));
const { buildSystem } = await import(P("packages/cli/src/compose.ts"));
const { resolveV06OperatorBootstrap } = await import(P("packages/cli/src/v06-operator-loopback-env.ts"));
const { startV06ExistingEnvironmentService, createV06StoreServiceStartPorts } =
  await import(P("packages/control-plane/src/v06-service-start.ts"));
const { acceptV06AuthenticatedServiceRunning } =
  await import(P("packages/control-plane/src/v06-service-lifecycle.ts"));
const { RuntimeRevisionRecordSchema } = await import(P("packages/contracts/src/runtime-revision.ts"));

const TENANT = "tenant-cj6f";
const GUARD = "guard-cj6-final";
const EXPOSURE_ID = "exposure-cj6final";
const SERVICE_ID = "service-cj6final";
const SCRATCH_SERVICE_ID = "service-cj6final-b-scratch";
const TARGET_REF = "cell-private:service-cj6final";
const API_PORT = 28190, OP_PORT = 28100, WA_PORT = 28101, WB_PORT = 28102;
const DB_PATH = join(OUT, "cp-cj6final.sqlite");
const EVENTS = join(OUT, "probe-events.ndjson");
mkdirSync(OUT, { recursive: true });

function ev(phase, step, note, detail) {
  const e = { t: new Date().toISOString(), phase, step, note, detail };
  appendFileSync(EVENTS, JSON.stringify(e) + "\n");
  process.stdout.write(`[${e.t}] ${phase}/${step}: ${note}\n`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Composition teardown can reset sockets that a keep-alive fetch still holds;
// that is harness noise, not a product event — record and continue.
process.on("uncaughtException", (e) => {
  if (String(e?.cause?.code ?? e?.code ?? "") === "ECONNRESET") {
    ev("harness", "noise", "stale socket reset during composition swap", String(e).slice(0, 120));
    return;
  }
  throw e;
});
process.on("unhandledRejection", (e) => {
  ev("harness", "noise", "unhandled rejection (recorded)", String(e).slice(0, 200));
});

// ---- harness-owned loopback workers (counting + tagging) --------------------
const hits = { A: 0, B: 0 };
function spawnWorker(tag, port) {
  const srv = createHttpServer((req, res) => {
    if (req.url === "/__hits") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ tag, hits: hits[tag] }));
      return;
    }
    hits[tag] += 1;
    res.writeHead(200, { "content-type": "text/plain", "x-worker": tag });
    res.end(`worker-response-${tag} hits=${hits[tag]}`);
  });
  srv.listen(port, "127.0.0.1");
  return srv;
}
spawnWorker("A", WA_PORT);
spawnWorker("B", WB_PORT);

const OP_BEARER = randomBytes(24).toString("hex");
const NONCE_G1 = `nonce-g1-${randomBytes(6).toString("hex")}`;
function makeApproval(gen, nonce) {
  return {
    exposure_id: EXPOSURE_ID, service_id: SERVICE_ID,
    deployment_id: null, effective_tenant: TENANT,
    visibility: "authenticated", protocol: "https",
    public_visibility_approved: false, policy_revision: "operator-policy-cj6f-r1",
    approved_cell_ingress_identity: GUARD, private_target_ref: TARGET_REF,
    route_generation: gen, expires_at: new Date(Date.now() + 2 * 3600_000).toISOString(),
    receipt_nonce: nonce,
  };
}

const { config } = loadConfig("", {}, {
  tenant: TENANT, dbPath: DB_PATH,
  gate: {
    resolverIps: ["10.0.0.2"], proxyEndpoints: [], internalCidrs: ["10.0.0.0/8"],
    metadataEndpoints: [], enforcerId: "nft-cj6f", enforcerRevision: "r1",
    heartbeatTimeoutMs: 30000,
  },
  v06: {
    ingress: {
      enabled: true, provider: "operator_proxy", providerProfileRef: "operator-one",
      approvedCellIngressIdentityRef: GUARD, publicExposureEnabled: false,
    },
  },
});
const DEPLOYMENT = config.deployment;

// Which worker the operator-approved target currently resolves to (A or B).
let backendPort = WA_PORT;
function makeLoopbackBinding() {
  const bootstrap = resolveV06OperatorBootstrap(config, {
    ECF_V06_OPERATOR_LOOPBACK_PORT: String(OP_PORT),
    ECF_V06_OPERATOR_BEARER_SECRET: OP_BEARER,
    ECF_V06_APPROVED_TARGET_REF: TARGET_REF,
    ECF_V06_APPROVED_TARGET_IPV4: "127.0.0.1",
    ECF_V06_APPROVED_TARGET_PORT: String(backendPort),
  });
  if (bootstrap == null) throw new Error("operator bootstrap env contract failed");
  return {
    operator_bearer_secret: bootstrap.binding.operator_bearer_secret,
    resolveApprovedPrivateTarget: async (ref) =>
      (ref === TARGET_REF ? { address: "127.0.0.1", port: backendPort } : null),
    // Harness-owned operator caller-proof seam (disclosed, same as run9).
    verifiedCaller: async (req) => ({
      authenticated_principal: req.headers.authorization === `Bearer ${OP_BEARER}`,
      private_network: false,
    }),
  };
}

async function ensureVerifiedOperatorIngress(route) {
  let probe;
  try {
    const pr = await fetch(`http://127.0.0.1:${OP_PORT}/e/${route.exposure_id}/`, {
      headers: { authorization: `Bearer ${OP_BEARER}` }, signal: AbortSignal.timeout(10_000),
    });
    probe = { http_status: pr.status, reached: true };
  } catch (e) { probe = { reached: false, error: String(e).slice(0, 120) }; }
  ev("receipt", "provider-path probe", { probe, route_generation: route.route_generation });
  if (!probe.reached) return null;
  return {
    exposure_id: route.exposure_id, route_generation: route.route_generation,
    owner_id: route.owner_id, lease_id: route.lease_id, epoch: route.epoch,
    agent_incarnation_id: route.agent_incarnation_id,
    observed_cell_ingress_identity: route.approved_cell_ingress_identity,
    verified_target_ref: route.private_target_ref,
    active_until: route.expires_at, observed_health: "healthy",
  };
}

function compose(approval) {
  return buildSystem(config, {
    dev: true, env: {},
    v06OperatorLoopback: makeLoopbackBinding(),
    v06OperatorExposure: { approval: { ...approval, deployment_id: DEPLOYMENT }, ensureVerifiedOperatorIngress },
  });
}

// ---- minimal cell agent over the REAL CP agent routes ------------------------
function makeAgent(cp, incarnation) {
  const agent = { id: "agent-cj6f", incarnation, token: null };
  agent.capability = () => ({
    capability_id: `cap-${incarnation}`, protocol: "runx-environment", protocol_version: "1",
    workspace_contract_version: "0.4.0-workspace-r1", checkpoint_contract_version: "0.4.0-chk001-r1",
    tuples: [{ platform: "linux/amd64", network_enforcer: "n001-netns-nft", oci_runtime: "net001-gated-oci" }],
  });
  agent.pollOnce = async () => {
    const r = await fetch(`http://127.0.0.1:${API_PORT}/v1/agent/environment/poll`, {
      method: "POST",
      headers: { authorization: `Bearer ${agent.token}`, "content-type": "application/json" },
      body: JSON.stringify({ agent_id: agent.id, agent_incarnation_id: agent.incarnation, capability: agent.capability() }),
      signal: AbortSignal.timeout(10_000),
    });
    const body = await r.json().catch(() => null);
    if (!r.ok || body == null) return { error: { status: r.status, body } };
    return { command: body.command ?? null };
  };
  agent.reportRunning = async (facts, serviceId) => {
    const proof = {
      service_id: serviceId, env_id: facts.env_id, execution_id: facts.execution_id,
      owner_id: facts.owner_id, generation: facts.generation, lease_id: facts.lease_id,
      epoch: facts.epoch, agent_incarnation_id: agent.incarnation,
      workload_container_id: `ctr-${incarnation}`, enforcer_id: "nft-cj6f",
      checked_at: new Date().toISOString(), live_container_and_gate_verified: true,
    };
    const r = await fetch(`http://127.0.0.1:${API_PORT}/v1/agent/environment/service-running`, {
      method: "POST",
      headers: { authorization: `Bearer ${agent.token}`, "content-type": "application/json" },
      body: JSON.stringify(proof), signal: AbortSignal.timeout(10_000),
    });
    return r.json();
  };
  return agent;
}

// ---- real setup path (RT003 prebuilt + ENV002 + ALLOC001 + EXECUTE) ----------
async function setupEnv(cp, tag, serviceId) {
  const store = cp.store;
  const envs = cp.environmentDomain.environments;
  const manifest = { tag, oci: { image: "runx.io/cj6f-worker", tag: "v1" }, entry: "worker.js", at: new Date().toISOString() };
  const digest = "sha256:" + createHash("sha256").update(JSON.stringify(manifest)).digest("hex");
  const revisionId = `revision-cj6f-${tag}`;
  store.insertPrebuiltReady(RuntimeRevisionRecordSchema.parse({
    contract_version: "0.4.0-rt001-r1", revision_id: revisionId, tenant: TENANT,
    source_kind: "prebuilt", prebuilt_index: "0", platform: "linux/amd64",
    repository: "runx.io/cj6f/worker", manifest_digest: digest,
    manifest_media_type: "application/vnd.oci.image.manifest.v1+json",
    requirements: {}, created_at: new Date().toISOString(), state: "READY",
    publication: { complete: true, platform_verified: true },
  }));
  const principal = { tenant: TENANT, isAdmin: false };
  const created = await envs.create(principal, revisionId,
    { root: "/workspace", contract_version: "0.4.0-workspace-r1" },
    { cpu: 1, memory_gib: 1, disk_gib: 5, scratch_gib: 0, gpu: 0, arch: "x86_64",
      interruptible: true, max_seconds: 7200, isolation: "vm_or_trusted_pool",
      regions: ["fake-east"], provider: "", capabilities: [], billing: ["spot", "on_demand"] },
    { egress_class: "registries", max_mbps: null, max_external_bytes: null, max_external_cost: null, allowlist: [], budget_action: "deny" },
    `cj6f-env-${tag}`,
    { launchSpecFor: (lease, offer) => ({
        region: offer.region, zone: offer.zone ?? null, instance_type: offer.instance_type,
        billing: offer.billing, arch: offer.arch, isolation: offer.isolation ?? "vm",
        node_image: null, system_disk_gib: 20, network: {}, key_pair_name: null, ssh_key: null,
        user_data: `cj6final probe cell agent (lease ${lease.lease_id} epoch ${lease.epoch})`,
        ttl_minutes: 120,
        labels: { "ecf:managed": "true", "ecf:deployment": DEPLOYMENT,
          "ecf:lease": lease.lease_id, "ecf:tenant": TENANT, "ecf:purpose": "environment" },
      }) });
  if (created.kind !== "created") throw new Error("env create replayed");
  const env = created.environment;
  const fence = { envId: env.env_id, opId: created.operation.op_id, operationToken: created.operationToken,
    generation: env.generation, stateVersion: env.state_version, ownerId: null };
  envs.advancePhase(principal, fence);
  const ready = envs.commitReady(principal, fence, {
    owner: {
      owner_id: created.ownerId, env_id: env.env_id, generation: env.generation,
      allocation: { kind: "lease", lease_id: created.allocation.allocation.lease_id,
        epoch: created.allocation.allocation.lease_epoch },
      node_id: "agent-cj6f", agent_incarnation_id: `inc-cj6f-${tag}`,
      materialization_id: `mat-${tag}`, actual_digest: digest,
      workspace_instance: `ws-${tag}`, capability_id: `cap-cj6f-${tag}`, enforcer_id: "nft-cj6f",
    },
    revisionId, actualDigest: digest, rootMaterialized: true, enforcerReady: true,
  });
  ev("setup", `environment ${tag} READY committed`, { env_id: ready.env_id, owner_id: created.ownerId });
  const after = store.getEnvironment(env.env_id);
  const execClaim = envs.claimOperation(principal, env.env_id, "EXECUTE", `cj6f-exec-${tag}-${serviceId}`,
    createHash("sha256").update(`cj6f-exec-${tag}-${serviceId}`).digest("hex"), after.state_version);
  if (execClaim.kind !== "created" || execClaim.operationToken == null) throw new Error("EXECUTE claim failed");
  const liveAlloc = store.findLiveAllocation("environment", env.env_id, env.generation);
  const execEnv = store.getEnvironment(env.env_id);
  const outcome = await startV06ExistingEnvironmentService({
    service: { service_id: serviceId, environment_id: env.env_id, oci_runtime_revision_ref: revisionId,
      desired_state: "RUNNING", execution_id: null, owner_id: null, generation: null,
      admitted_owner_lease_id: null, admitted_owner_epoch: null, agent_incarnation_id: null,
      observed_health: "UNKNOWN" },
    tenant: TENANT, principal,
    fence: { envId: env.env_id, opId: execClaim.operation.op_id, operationToken: execClaim.operationToken,
      generation: execEnv.generation, stateVersion: execEnv.state_version, ownerId: execEnv.current_owner_id },
    allocation: { kind: "lease", lease_id: liveAlloc.lease_id, epoch: liveAlloc.lease_epoch },
    execution_spec: { command: ["node", "worker.js"], timeout_seconds: 7200, side_effects: "none", env: {}, workdir: null },
    expected_lease_id: liveAlloc.lease_id, expected_epoch: liveAlloc.lease_epoch,
    control_key: `cj6f-exec-${tag}-${serviceId}`, now: () => new Date().toISOString(),
  }, { registry: cp.environmentAgents, store, ports: createV06StoreServiceStartPorts(store, principal) });
  ev("setup", `service ${serviceId} start on env ${tag}`, { outcome });
  return { outcome, env, created, liveAlloc, revisionId, principal,
    execOpId: execClaim.operation.op_id, execToken: execClaim.operationToken,
    facts: { env_id: env.env_id, owner_id: created.ownerId, generation: env.generation,
      lease_id: liveAlloc.lease_id, epoch: liveAlloc.lease_epoch,
      allocation_id: liveAlloc.allocation_id } };
}

async function agentBindAndReport(cp, agent, facts, serviceId) {
  agent.token = cp.gateway.issueToken(agent.id, facts.lease_id, facts.epoch);
  let cmd = null;
  for (let i = 0; i < 60 && cmd == null; i++) {
    const r = await agent.pollOnce();
    if (r?.command) cmd = r.command;
    if (cmd == null) await sleep(250);
  }
  if (cmd == null) throw new Error(`agent never received execute command for ${serviceId}`);
  const running = await agent.reportRunning({ ...facts, execution_id: cmd.execution_id }, serviceId);
  ev("agent", "service-running reported", { serviceId, result: running });
  return { running, execution_id: cmd.execution_id };
}

async function proxyGet(token) {
  try {
    const r = await fetch(`http://127.0.0.1:${OP_PORT}/e/${EXPOSURE_ID}/`, {
      headers: token == null ? {} : { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(10_000),
    });
    return { status: r.status, body: (await r.text()).slice(0, 120) };
  } catch (e) { return { status: 0, body: String(e).slice(0, 120) }; }
}

const result = { at: new Date().toISOString(), source: "7f38e7825aca2e3bf462f93bf48d42d7d96d0755", steps: {} };

// ============================== PHASE 1: serve gen1 ===========================
const sys1 = compose(makeApproval(1, NONCE_G1));
const cp1 = sys1.cp;
await cp1.api.listen({ host: "127.0.0.1", port: API_PORT });
await cp1.v06OperatorIngress.listenLoopback(OP_PORT);
cp1.start();
ev("P1", "boot", "composition 1 up (gen1 approval -> worker A)", { api: API_PORT, op: OP_PORT });

const sA = await setupEnv(cp1, "a", SERVICE_ID);
if (sA.outcome.state !== "QUEUED") throw new Error("service A not queued: " + JSON.stringify(sA.outcome));
const agentA = makeAgent(cp1, "inc-cj6f-a");
const repA = await agentBindAndReport(cp1, agentA, sA.facts, SERVICE_ID);
if (repA.running?.state !== "READY") throw new Error("service A not READY: " + JSON.stringify(repA.running));
result.steps.setupA = { facts: sA.facts, running: repA.running };

const pub1 = await sys1.publishApprovedV06Exposure();
result.steps.publishGen1 = pub1;
ev("P1", "publish", "gen1 result", pub1);
if (pub1.state !== "HEALTHY") throw new Error("gen1 publish not HEALTHY: " + JSON.stringify(pub1));

const g1 = await proxyGet(OP_BEARER);
const g1b = await proxyGet(OP_BEARER);
result.steps.baselineA = { g1, g1b, hitsA: hits.A, hitsB: hits.B };
ev("P1", "oracle", "baseline A 200 via product proxy", { g1: g1.status, body: g1.body, hitsA: hits.A });

// P2: revoke A owner/lease (real ALLOC001 release)
const release = await cp1.environmentDomain.allocations.releaseEnvironment({
  consumer: { consumer_kind: "environment", env_id: sA.facts.env_id, owner_id: sA.facts.owner_id, generation: sA.facts.generation },
  allocationId: sA.facts.allocation_id, epoch: sA.facts.epoch, effectKey: "cj6f-release-a",
});
const g2 = await proxyGet(OP_BEARER);
result.steps.revokeA = { release: release.status, after: g2, hitsA: hits.A, hitsB: hits.B };
ev("P2", "oracle", "post-revoke proxy status", { release: release.status, after: g2.status });

// P3: durable state after revoke
const store1 = cp1.store;
const exposureRec1 = store1.getV06ProductRecord({ effective_tenant: TENANT, record_kind: "exposure", record_id: EXPOSURE_ID });
const envA1 = store1.getEnvironment(sA.facts.env_id);
result.steps.postRevokeState = {
  exposure: { state: exposureRec1?.state, revision: exposureRec1?.revision },
  envA: { state: envA1?.state, current_owner_id: envA1?.current_owner_id },
};
ev("P3", "state", "post-revoke durable state", result.steps.postRevokeState);

// P4: fresh env-b / owner B READY via real APIs (replacement Worker B env
// plane). The scratch EXECUTE intent on env-b is bound by agent-b's poll so
// env-b has a genuine ACCEPTED execution (deepest-gate evidence below).
const sB = await setupEnv(cp1, "b", SCRATCH_SERVICE_ID);
result.steps.setupB = { facts: sB.facts, outcome: sB.outcome };
ev("P4", "setup", "env-b READY with owner B (fresh allocation)", { env_id: sB.facts.env_id, owner: sB.facts.owner_id, outcome: sB.outcome });
const agentB1 = makeAgent(cp1, "inc-cj6f-b");
agentB1.token = cp1.gateway.issueToken(agentB1.id, sB.facts.lease_id, sB.facts.epoch);
let boundExecB = null;
for (let i = 0; i < 60 && boundExecB == null; i++) {
  const r = await agentB1.pollOnce();
  if (r?.command) boundExecB = r.command;
  if (boundExecB == null) await sleep(250);
}
ev("P4", "agent", "worker-B agent live + execution bound on env-b", { execution_id: boundExecB?.execution_id ?? null });

// P5: re-admit the PINNED service id onto env-b — every shipped product path.
// (b) authenticated running evidence with the exact B tuple first, while the
// env-b execution is genuinely live, so the deepest gate reason shows.
const attempts = {};
try {
  attempts.runningEvidence = acceptV06AuthenticatedServiceRunning({
    proof: { service_id: SERVICE_ID, env_id: sB.facts.env_id,
      execution_id: boundExecB?.execution_id ?? "exec-b-probe",
      owner_id: sB.facts.owner_id, generation: sB.facts.generation, lease_id: sB.facts.lease_id,
      epoch: sB.facts.epoch, agent_incarnation_id: "inc-cj6f-b",
      workload_container_id: "ctr-b", enforcer_id: "nft-cj6f",
      checked_at: new Date().toISOString(), live_container_and_gate_verified: true },
    token: { agent_id: "agent-cj6f", lease_id: sB.facts.lease_id, epoch: sB.facts.epoch },
    tenant: TENANT, now: () => new Date().toISOString(),
  }, { store: cp1.store, registry: cp1.environmentAgents });
} catch (e) { attempts.runningEvidence = { thrown: String(e?.message ?? e) }; }
ev("P5", "gate", "authenticated running evidence with exact live B tuple on pinned service", attempts.runningEvidence);

// (a) the sole admission path: close env-b's scratch EXECUTE op, then a real
// EXECUTE claim + startV06ExistingEnvironmentService for the pinned service.
{
  const principal = sB.principal;
  const envs = cp1.environmentDomain.environments;
  const cur0 = cp1.store.getEnvironment(sB.facts.env_id);
  if (cur0.active_operation_id != null) {
    envs.completeOperation(principal,
      { envId: sB.facts.env_id, opId: sB.execOpId, operationToken: sB.execToken,
        generation: cur0.generation, stateVersion: cur0.state_version, ownerId: cur0.current_owner_id },
      "FAILED", null, "scratch start superseded by pinned-service admission attempt");
  }
  const after = cp1.store.getEnvironment(sB.facts.env_id);
  let execClaim;
  try {
    execClaim = envs.claimOperation(principal, sB.facts.env_id, "EXECUTE", "cj6f-exec-b-pinned",
      createHash("sha256").update("cj6f-exec-b-pinned").digest("hex"), after.state_version);
  } catch (e) { execClaim = { thrown: String(e?.message ?? e) }; }
  if (execClaim.kind !== "created" || execClaim.operationToken == null) {
    attempts.startApi = { stage: "claimOperation", result: execClaim };
  } else {
    const liveAllocB = cp1.store.findLiveAllocation("environment", sB.facts.env_id, sB.facts.generation);
    const execEnvB = cp1.store.getEnvironment(sB.facts.env_id);
    try {
      attempts.startApi = { stage: "startV06ExistingEnvironmentService", result: await startV06ExistingEnvironmentService({
        service: { service_id: SERVICE_ID, environment_id: sB.facts.env_id,
          oci_runtime_revision_ref: sB.revisionId, desired_state: "RUNNING",
          execution_id: null, owner_id: null, generation: null,
          admitted_owner_lease_id: null, admitted_owner_epoch: null,
          agent_incarnation_id: null, observed_health: "UNKNOWN" },
        tenant: TENANT, principal,
        fence: { envId: sB.facts.env_id, opId: execClaim.operation.op_id, operationToken: execClaim.operationToken,
          generation: execEnvB.generation, stateVersion: execEnvB.state_version, ownerId: execEnvB.current_owner_id },
        allocation: { kind: "lease", lease_id: liveAllocB.lease_id, epoch: liveAllocB.lease_epoch },
        execution_spec: { command: ["node", "worker.js"], timeout_seconds: 7200, side_effects: "none", env: {}, workdir: null },
        expected_lease_id: liveAllocB.lease_id, expected_epoch: liveAllocB.lease_epoch,
        control_key: "cj6f-exec-b-pinned", now: () => new Date().toISOString(),
      }, { registry: cp1.environmentAgents, store: cp1.store, ports: createV06StoreServiceStartPorts(cp1.store, principal) }) };
    } catch (e) { attempts.startApi = { stage: "startV06ExistingEnvironmentService", thrown: String(e?.message ?? e) }; }
    // close the dangling EXECUTE op regardless of the admission outcome
    try {
      const cur = cp1.store.getEnvironment(sB.facts.env_id);
      if (cur.active_operation_id != null) {
        envs.completeOperation(principal,
          { envId: sB.facts.env_id, opId: execClaim.operation.op_id, operationToken: execClaim.operationToken,
            generation: cur.generation, stateVersion: cur.state_version, ownerId: cur.current_owner_id },
          "FAILED", null, "pinned-service admission attempt concluded");
      }
    } catch (e) { ev("P5", "cleanup", "completeOperation failed", String(e?.message ?? e)); }
  }
}
result.steps.readmitPinnedServiceOnB = attempts;
ev("P5", "gate", "pinned-service re-admission attempts on env-b", attempts);

// ============================== PHASE 2: "restart" ============================
// Dispose composition 1 entirely, then compose fresh on the SAME DB file with
// a gen+1 approval (fresh nonce, operator target re-aimed at worker B) — the
// exact store-plane semantics of restarting `ecf serve` with a new profile.
cp1.stop();
await sys1.dispose?.();
await sleep(800); // let old listeners/sockets fully drain before re-binding
ev("P6", "restart", "composition 1 disposed; composing gen2 on the same DB", { db: DB_PATH });

backendPort = WB_PORT; // operator re-aim: approved private target -> worker B
const NONCE_G2 = `nonce-g2-${randomBytes(6).toString("hex")}`;
const sys2 = compose(makeApproval(2, NONCE_G2));
const cp2 = sys2.cp;
await cp2.api.listen({ host: "127.0.0.1", port: API_PORT });
await cp2.v06OperatorIngress.listenLoopback(OP_PORT);
cp2.start();

// Worker B's agent reconnects to the restarted CP (same identity, new process
// in real life) and stays live; env-b/owner B/lease B are durably READY.
const agentB2 = makeAgent(cp2, "inc-cj6f-b");
agentB2.token = cp2.gateway.issueToken(agentB2.id, sB.facts.lease_id, sB.facts.epoch);
for (let i = 0; i < 3; i++) { await agentB2.pollOnce(); await sleep(200); }
ev("P6", "agent", "worker-B agent live on restarted CP", {
  live: cp2.environmentAgents.listLiveEnvironmentAgents(),
});

const pub2 = await sys2.publishApprovedV06Exposure();
result.steps.restartPublishGen2 = pub2;
ev("P6", "publish", "gen2 after restart — exact result", pub2);

// post-attempt diagnostics + route behavior
const store2 = cp2.store;
const exposureRec2 = store2.getV06ProductRecord({ effective_tenant: TENANT, record_kind: "exposure", record_id: EXPOSURE_ID });
const serviceRec2 = store2.getV06ProductRecord({ effective_tenant: TENANT, record_kind: "service", record_id: SERVICE_ID });
const g3 = await proxyGet(OP_BEARER);
result.steps.postRestart = {
  publish: pub2,
  exposure: { state: exposureRec2?.state, revision: exposureRec2?.revision,
    route_generation: exposureRec2?.payload?.route_generation },
  service: { state: serviceRec2?.state, revision: serviceRec2?.revision,
    owner_id: serviceRec2?.payload?.owner_id, env_id: serviceRec2?.payload?.environment_id },
  proxyAfter: g3, hitsA: hits.A, hitsB: hits.B,
};
ev("P6", "state", "post-restart durable state + proxy status", result.steps.postRestart);

// P7: fences on the SAME durable DB — each fence gets its own sequential
// composition (the store enforces single-active-process ownership).
cp2.stop();
await sys2.dispose?.();
await sleep(500);
const fences = {};
async function fenceAttempt(name, approval) {
  const sys = compose(approval);
  try {
    await sys.cp.v06OperatorIngress.listenLoopback(OP_PORT);
    sys.cp.start();
    fences[name] = await sys.publishApprovedV06Exposure();
  } finally { try { sys.cp.stop(); await sys.dispose?.(); } catch {} await sleep(300); }
  ev("P7", "fence", name, fences[name]);
}
await fenceAttempt("replayGen1", makeApproval(1, NONCE_G1)); // exact gen1 replay
await fenceAttempt("skippedGen3", makeApproval(3, `nonce-g3-${randomBytes(6).toString("hex")}`));
await fenceAttempt("foreignService", { ...makeApproval(2, `nonce-g2f-${randomBytes(6).toString("hex")}`), service_id: SCRATCH_SERVICE_ID });

// final immutability + route check on a fresh composition
const sysF = compose(makeApproval(2, NONCE_G2));
await sysF.cp.v06OperatorIngress.listenLoopback(OP_PORT);
sysF.cp.start();
const exposureRec3 = sysF.cp.store.getV06ProductRecord({ effective_tenant: TENANT, record_kind: "exposure", record_id: EXPOSURE_ID });
const g4 = await proxyGet(OP_BEARER);
result.steps.fences = { ...fences, exposureAfter: { state: exposureRec3?.state, revision: exposureRec3?.revision }, proxyAfter: g4 };
ev("P7", "fences", "replay/skipped/foreign publish attempts; record immutability", result.steps.fences);

// verdict
const worked = pub2.state === "HEALTHY" && g3.status === 200 && /worker-response-B/.test(g3.body);
result.verdict = worked ? "RESTART_PATH_WORKS" : "RESTART_PATH_BLOCKED";
result.verdictDetail = worked
  ? { note: "gen2 publish HEALTHY after restart; proxy 200 on worker B", hitsB: hits.B }
  : { gate: "gen2 publish after restart", result: pub2,
      readmitAttempts: attempts, note: "same service_id cannot reach READY on the replacement owner via shipped product APIs" };
writeFileSync(join(OUT, "probe-result.json"), JSON.stringify(result, null, 2));
ev("DONE", "verdict", result.verdict, result.verdictDetail);

sysF.cp.stop();
await sysF.dispose?.();
process.exit(0);
