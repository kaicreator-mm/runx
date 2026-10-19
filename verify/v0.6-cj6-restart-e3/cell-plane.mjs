/**
 * v0.6-cj6-restart-e3 — private Cell plane for the #460 CJ6 restart oracle.
 *
 * REAL product composition (read-only imports, same pattern as run9 and the
 * local probe): CLI loadConfig + buildSystem (dev FakeProvider) +
 * resolveV06OperatorBootstrap -> real createControlPlane (real SqliteStore
 * FILE, real ENV003 domain, real operator proxy on loopback). Authoritative
 * state only through real product service/store APIs — no SQL forgery.
 *
 * Modes (I460_MODE):
 *   full  — boot + setup env-a/service READY(A) + publish gen1 (public).
 *           ctl: /release-allocation (real ALLOC001 revoke) /setup-b /rebind
 *           (the SHIPPED createV06ServiceStartCommand — the bounded
 *           replacement-owner re-admission repair) /evidence-stale /hits /state
 *   fence — ctl only; /fence-publish?gen=&nonce=&service= composes a fresh
 *           system per attempt on the SAME durable DB (single-active store:
 *           sequential, fully disposed between attempts), exactly mirroring
 *           the local probe's fenceAttempt.
 *
 * Harness-owned (disclosed): this ctl surface (127.0.0.1), the minimal agents,
 * the ensureVerifiedOperatorIngress callback bodies, worker unit restarts.
 */
import { createServer as createHttpServer } from "node:http";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { appendFileSync, writeFileSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..", "..");
const P = (rel) => join(ROOT, rel);
const { loadConfig } = await import(P("packages/cli/src/config.ts"));
const { buildSystem } = await import(P("packages/cli/src/compose.ts"));
const { resolveV06OperatorBootstrap } = await import(P("packages/cli/src/v06-operator-loopback-env.ts"));
const { startV06ExistingEnvironmentService, createV06StoreServiceStartPorts } =
  await import(P("packages/control-plane/src/v06-service-start.ts"));
const { createV06ServiceStartCommand } =
  await import(P("packages/control-plane/src/v06-service-command-owner.ts"));
const { RuntimeRevisionRecordSchema } = await import(P("packages/contracts/src/runtime-revision.ts"));

const RUN = process.env.I460_RUN ?? "e3";
const MODE = process.env.I460_MODE ?? "full"; // full | fence
const TENANT = "tenant-cj6e3";
const DEPLOYMENT = "deployment-cj6e3";
const GUARD = "guard-cj6-e3";
const EXPOSURE_ID = "exposure-cj6e3";
const SERVICE_ID = "service-cj6e3";
const SCRATCH_SERVICE_ID = "service-cj6e3-scratch";
const TARGET_REF = "cell-private:service-cj6e3";
const API_PORT = Number(process.env.I460_API_PORT ?? 18190);
const OP_PORT = Number(process.env.I460_OP_PORT ?? 18100);
const CTL_PORT = Number(process.env.I460_CTL_PORT ?? 18199);
const WORKER_A_PORT = 18101;
const WORKER_B_PORT = 18102;
const WORKER_HOST = process.env.I460_WORKER_HOST ?? "127.0.0.1";
const DB_PATH = process.env.I460_DB ?? join(HERE, "var", `cp-${RUN}.sqlite`);
const EVENTS = process.env.I460_EVENTS ?? join(HERE, "events-remote.ndjson");
const PUBLIC_URL = (process.env.I460_PUBLIC_URL ?? "").replace(/\/$/, "");
const EIP = process.env.I460_EIP ?? "";
// Stable agent secret shared with the later stock `ecf serve` leg and the
// standalone agent (token equivalence across process restarts).
const AGENT_SECRET = process.env.I460_AGENT_SECRET ?? "";
if (AGENT_SECRET.length < 16) throw new Error("I460_AGENT_SECRET (stable, >=16 chars) required");

mkdirSync(dirname(DB_PATH), { recursive: true });
function ev(step, note, detail) {
  const e = { t: new Date().toISOString(), run: RUN, proc: "cell-plane", mode: MODE, step, note, detail };
  appendFileSync(EVENTS, JSON.stringify(e) + "\n");
  process.stdout.write(`[${e.t}] ${RUN} ${step}: ${note}\n`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const NONCE_G1 = process.env.I460_NONCE_G1 ?? `nonce-g1-${randomBytes(6).toString("hex")}`;
function makeApproval(gen, nonce, serviceId = SERVICE_ID) {
  return {
    exposure_id: EXPOSURE_ID, service_id: serviceId,
    deployment_id: DEPLOYMENT, effective_tenant: TENANT,
    visibility: "public", protocol: "https",
    public_visibility_approved: true, policy_revision: "operator-policy-cj6e3-r1",
    approved_cell_ingress_identity: GUARD, private_target_ref: TARGET_REF,
    route_generation: gen, expires_at: new Date(Date.now() + 2 * 3600_000).toISOString(),
    receipt_nonce: nonce,
  };
}

const GATE = {
  resolverIps: ["10.0.0.2"], proxyEndpoints: [], internalCidrs: ["10.0.0.0/8"],
  metadataEndpoints: [], enforcerId: "nft-cj6e3", enforcerRevision: "r1",
  heartbeatTimeoutMs: 30000,
};

const { config } = loadConfig("", {}, {
  tenant: TENANT, deployment: DEPLOYMENT, dbPath: DB_PATH, agentSecret: AGENT_SECRET,
  gate: GATE,
  v06: {
    ingress: {
      enabled: true, provider: "operator_proxy", providerProfileRef: "operator-one",
      approvedCellIngressIdentityRef: GUARD, publicExposureEnabled: true,
    },
  },
});

// Which worker the operator-approved private target currently resolves to.
let backendPort = WORKER_A_PORT;
function makeLoopbackBinding() {
  const bootstrap = resolveV06OperatorBootstrap(config, {
    ECF_V06_OPERATOR_LOOPBACK_PORT: String(OP_PORT),
    ECF_V06_OPERATOR_BEARER_SECRET: randomBytes(24).toString("hex"),
    ECF_V06_APPROVED_TARGET_REF: TARGET_REF,
    ECF_V06_APPROVED_TARGET_IPV4: WORKER_HOST,
    ECF_V06_APPROVED_TARGET_PORT: String(backendPort),
  });
  if (bootstrap == null) throw new Error("operator bootstrap env contract failed");
  return {
    operator_bearer_secret: bootstrap.binding.operator_bearer_secret,
    resolveApprovedPrivateTarget: async (ref) =>
      (ref === TARGET_REF ? { address: WORKER_HOST, port: backendPort } : null),
  };
}

// Physically-sourced operator ingress receipt (SG topology: nginx TLS edge on
// THIS gateway in front of the product operator proxy; public probe through
// the real https path — a 503 during INSTALLING still proves the path).
async function ensureVerifiedOperatorIngress(route) {
  const checks = {};
  try {
    checks.nginx = execFileSync("systemctl", ["is-active", "nginx"], { encoding: "utf8" }).trim();
    checks.listen443 = /:443\b/.test(execFileSync("bash", ["-lc", "ss -tln | grep ':443 ' || true"], { encoding: "utf8" }));
  } catch (e) { checks.nginx = `error:${String(e).slice(0, 60)}`; }
  if (checks.nginx !== "active" || !checks.listen443) {
    ev("receipt", "edge not live", checks); return null;
  }
  let probe = null;
  try {
    const pr = await fetch(`${PUBLIC_URL}/e/${route.exposure_id}/`, { signal: AbortSignal.timeout(20_000) });
    probe = { http_status: pr.status, reached: true };
  } catch (e) { probe = { reached: false, error: String(e).slice(0, 160) }; }
  checks.public_probe = probe;
  checks.pinned_eip = EIP;
  ev("receipt", "provider-owned evidence gathered", {
    checks, exposure_id: route.exposure_id, route_generation: route.route_generation,
  });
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
  const loopback = makeLoopbackBinding();
  // The public client carries this operator bearer end-to-end through nginx to
  // the product loopback proxy (tokenless public requests MUST 403 — that is
  // the product's fail-closed admission, verified as a fence in the driver).
  state.operatorBearer = loopback.operator_bearer_secret;
  return buildSystem(config, {
    dev: true, env: {},
    v06OperatorLoopback: loopback,
    v06OperatorExposure: { approval, ensureVerifiedOperatorIngress },
  });
}

// ---- workers (systemd units on the private Worker VM) -----------------------
function ensureWorker(tag, port) {
  if (WORKER_HOST === "127.0.0.1") return;
  try {
    execFileSync("ssh", ["-o", "StrictHostKeyChecking=accept-new", "-o", "ConnectTimeout=8",
      `ubuntu@${WORKER_HOST}`, `sudo systemctl restart i460-worker-${tag.toLowerCase()}`],
      { stdio: "ignore", timeout: 20_000 });
    ev("worker", `${tag} restarted on private worker VM`, { host: WORKER_HOST, port });
  } catch (e) {
    ev("worker", `${tag} remote restart failed`, String(e).slice(0, 160));
  }
}
async function workerHits(tag, port) {
  try {
    const r = await fetch(`http://${WORKER_HOST}:${port}/__hits`, { signal: AbortSignal.timeout(5_000) });
    return await r.json();
  } catch { return null; }
}

// ---- minimal cell agents over the REAL CP agent routes ----------------------
function makeAgent(cp, side) {
  const agent = { id: `agent-cj6e3-${side}`, incarnation: `inc-cj6e3-${side}`, token: null };
  agent.capability = () => ({
    capability_id: `cap-cj6e3-${side}`, protocol: "runx-environment", protocol_version: "1",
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
  agent.reportRunning = async (facts, executionId, serviceId = SERVICE_ID) => {
    const proof = {
      service_id: serviceId, env_id: facts.env_id, execution_id: executionId,
      owner_id: facts.owner_id, generation: facts.generation, lease_id: facts.lease_id,
      epoch: facts.epoch, agent_incarnation_id: agent.incarnation,
      workload_container_id: `ctr-cj6e3-${side}`, enforcer_id: "nft-cj6e3",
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
async function agentBindAndReport(cp, agent, facts, workerPort) {
  agent.token = cp.gateway.issueToken(agent.id, facts.lease_id, facts.epoch);
  let cmd = null;
  for (let i = 0; i < 60 && cmd == null; i++) {
    const r = await agent.pollOnce();
    if (r?.command) cmd = r.command;
    if (cmd == null) await sleep(250);
  }
  if (cmd == null) throw new Error(`agent ${agent.id} never received execute command`);
  ensureWorker(facts.side, workerPort);
  const running = await agent.reportRunning(facts, cmd.execution_id);
  ev("agent", `service-running reported (${facts.side})`, { result: running });
  return { running, execution_id: cmd.execution_id };
}

// ---- real setup path (RT003 prebuilt + ENV002 + ALLOC001 + EXECUTE) ---------
async function setupEnv(cp, side, { startService = true } = {}) {
  const store = cp.store;
  const envs = cp.environmentDomain.environments;
  const manifest = { side, oci: { image: "runx.io/cj6e3-worker", tag: "v1" }, entry: "worker.js", at: new Date().toISOString() };
  const digest = "sha256:" + createHash("sha256").update(JSON.stringify(manifest)).digest("hex");
  const revisionId = `revision-cj6e3-${side}`;
  store.insertPrebuiltReady(RuntimeRevisionRecordSchema.parse({
    contract_version: "0.4.0-rt001-r1", revision_id: revisionId, tenant: TENANT,
    source_kind: "prebuilt", prebuilt_index: "0", platform: "linux/amd64",
    repository: "runx.io/cj6e3/worker", manifest_digest: digest,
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
    `cj6e3-env-${side}`,
    { launchSpecFor: (lease, offer) => ({
        region: offer.region, zone: offer.zone ?? null, instance_type: offer.instance_type,
        billing: offer.billing, arch: offer.arch, isolation: offer.isolation ?? "vm",
        node_image: null, system_disk_gib: 20, network: {}, key_pair_name: null, ssh_key: null,
        user_data: `cj6e3 cell agent (lease ${lease.lease_id} epoch ${lease.epoch})`,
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
      node_id: `agent-cj6e3-${side}`, agent_incarnation_id: `inc-cj6e3-${side}`,
      materialization_id: `mat-${side}`, actual_digest: digest,
      workspace_instance: `ws-${side}`, capability_id: `cap-cj6e3-${side}`, enforcer_id: "nft-cj6e3",
    },
    revisionId, actualDigest: digest, rootMaterialized: true, enforcerReady: true,
  });
  ev("setup", `environment ${side} READY committed`, { env_id: ready.env_id, owner_id: created.ownerId });
  const liveAlloc = store.findLiveAllocation("environment", env.env_id, env.generation);
  const facts = { env_id: env.env_id, owner_id: created.ownerId, generation: env.generation,
    lease_id: liveAlloc.lease_id, epoch: liveAlloc.lease_epoch,
    allocation_id: liveAlloc.allocation_id, side, revision_id: revisionId };
  if (!startService) return { facts, principal };
  const after = store.getEnvironment(env.env_id);
  const execClaim = envs.claimOperation(principal, env.env_id, "EXECUTE", `cj6e3-exec-${side}`,
    createHash("sha256").update(`cj6e3-exec-${side}`).digest("hex"), after.state_version);
  if (execClaim.kind !== "created" || execClaim.operationToken == null) throw new Error("EXECUTE claim failed");
  const execEnv = store.getEnvironment(env.env_id);
  const outcome = await startV06ExistingEnvironmentService({
    service: { service_id: SERVICE_ID, environment_id: env.env_id, oci_runtime_revision_ref: revisionId,
      desired_state: "RUNNING", execution_id: null, owner_id: null, generation: null,
      admitted_owner_lease_id: null, admitted_owner_epoch: null, agent_incarnation_id: null,
      observed_health: "UNKNOWN" },
    tenant: TENANT, principal,
    fence: { envId: env.env_id, opId: execClaim.operation.op_id, operationToken: execClaim.operationToken,
      generation: execEnv.generation, stateVersion: execEnv.state_version, ownerId: execEnv.current_owner_id },
    allocation: { kind: "lease", lease_id: liveAlloc.lease_id, epoch: liveAlloc.lease_epoch },
    execution_spec: { command: ["node", "worker.js"], timeout_seconds: 7200, side_effects: "none", env: {}, workdir: null },
    expected_lease_id: liveAlloc.lease_id, expected_epoch: liveAlloc.lease_epoch,
    control_key: `cj6e3-exec-${side}`, now: () => new Date().toISOString(),
  }, { registry: cp.environmentAgents, store, ports: createV06StoreServiceStartPorts(store, principal) });
  ev("setup", `service start on env ${side}`, { outcome });
  if (outcome.state !== "QUEUED") throw new Error("service start not queued: " + JSON.stringify(outcome));
  return { facts, principal, outcome };
}

// ---- full mode: composition at boot ------------------------------------------
let sys = null;
let cp = null;
const state = { factsA: null, factsB: null, published: null };
if (MODE === "full") {
  sys = compose(makeApproval(1, NONCE_G1));
  cp = sys.cp;
}
const ctl = createHttpServer(async (req, res) => {
  const url = new URL(req.url, "http://ctl.invalid");
  const send = (code, body) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
  try {
    if (url.pathname === "/state" && req.method === "GET") {
      const store = cp?.store;
      if (store == null) { send(200, { ok: true, mode: MODE, note: "fence mode: per-attempt state is in fence-publish responses" }); return; }
      const exposure = store?.getV06ProductRecord({ effective_tenant: TENANT, record_kind: "exposure", record_id: EXPOSURE_ID }) ?? null;
      const service = store?.getV06ProductRecord({ effective_tenant: TENANT, record_kind: "service", record_id: SERVICE_ID }) ?? null;
      send(200, {
        ok: true, mode: MODE, factsA: state.factsA, factsB: state.factsB,
        deployment: DEPLOYMENT, tenant: TENANT, exposure_id: EXPOSURE_ID, service_id: SERVICE_ID,
        nonce_g1: NONCE_G1,
        operator_bearer: state.operatorBearer ?? null,
        exposure: exposure == null ? null : { state: exposure.state, revision: exposure.revision,
          route_generation: exposure.payload?.route_generation ?? null },
        service: service == null ? null : { state: service.state, revision: service.revision,
          owner_id: service.payload?.owner_id ?? null, environment_id: service.payload?.environment_id ?? null },
        live_agents: cp?.environmentAgents?.listLiveEnvironmentAgents?.() ?? [],
      });
      return;
    }
    if (url.pathname === "/hits" && req.method === "GET") {
      send(200, { ok: true, a: await workerHits("A", WORKER_A_PORT), b: await workerHits("B", WORKER_B_PORT) });
      return;
    }
    if (MODE === "full" && url.pathname === "/release-allocation" && req.method === "POST") {
      const f = state.factsA;
      const result = await cp.environmentDomain.allocations.releaseEnvironment({
        consumer: { consumer_kind: "environment", env_id: f.env_id, owner_id: f.owner_id, generation: f.generation },
        allocationId: f.allocation_id, epoch: f.epoch, effectKey: `cj6e3-release-${RUN}`,
      });
      ev("release", "allocation releaseEnvironment (real ALLOC001 revoke of owner A)", { status: result.status });
      send(200, { ok: true, status: result.status }); return;
    }
    if (MODE === "full" && url.pathname === "/setup-b" && req.method === "POST") {
      // Replacement capacity: env-b / owner B READY, NO service occupying it —
      // the bounded re-admission command claims EXECUTE and queues the intent.
      const sB = await setupEnv(cp, "b", { startService: false });
      state.factsB = sB.facts;
      writeFileSync(join(HERE, "var", `facts-b-${RUN}.json`), JSON.stringify(sB.facts, null, 2));
      ev("setup", "env-b READY with owner B (fresh allocation, idle)", { env_id: sB.facts.env_id, owner: sB.facts.owner_id });
      send(200, { ok: true, facts: sB.facts }); return;
    }
    if (MODE === "full" && url.pathname === "/rebind" && req.method === "POST") {
      // The SHIPPED service.setDesired command surface (the exact handler
      // server.ts wires): bounded re-admission of the pinned service id onto
      // the replacement owner B, then the real authenticated running-evidence
      // bridge marks READY(B).
      const envBNow = cp.store.getEnvironment(state.factsB.env_id);
      const handler = createV06ServiceStartCommand({
        store: cp.store, environments: cp.environmentDomain.environments,
        registry: cp.environmentAgents,
        approvedProfile: async () => ({ command: ["node", "worker.js"], timeout_seconds: 7200, side_effects: "none", env: {}, workdir: null }),
        now: () => new Date().toISOString(),
      });
      const rebindKey = `cj6e3-rebind-${randomBytes(4).toString("hex")}`;
      const readmit = await handler({
        input: { service_id: SERVICE_ID, environment_id: state.factsB.env_id,
          revision_id: state.factsB.revision_id, profile_ref: "approved-service-command" },
        expected_revision: String(envBNow.state_version),
        context: { principal_id: "operator-cj6e3", role: "operator", deployment_id: DEPLOYMENT,
          effective_tenant: TENANT, tenant_source: "deployment",
          request_id: `req-${rebindKey}`, idempotency_key: rebindKey },
        input_fingerprint: createHash("sha256").update(rebindKey).digest("hex"),
      });
      ev("rebind", "bounded re-admission via shipped service.setDesired command", readmit);
      if (readmit.phase !== "ADMITTED") { send(200, { ok: false, readmit }); return; }
      const agentB = makeAgent(cp, "b");
      const repB = await agentBindAndReport(cp, agentB, state.factsB, WORKER_B_PORT);
      ev("rebind", "worker-B authenticated running evidence", repB.running);
      // Operator re-aim of the approved private target to worker B (config
      // transition of the SAME approved ref; the restart leg pins it via env).
      backendPort = WORKER_B_PORT;
      send(200, { ok: repB.running?.state === "READY", readmit, runningB: repB.running, execution_id: repB.execution_id }); return;
    }
    if (MODE === "full" && url.pathname === "/evidence-stale" && req.method === "POST") {
      // Fence: the OLD owner's evidence must never re-mark the Service.
      const agentAstale = makeAgent(cp, "a");
      agentAstale.token = cp.gateway.issueToken(agentAstale.id, state.factsA.lease_id, state.factsA.epoch);
      const stale = await agentAstale.reportRunning(state.factsA, state.execIdA ?? "exec-stale");
      ev("fence", "old owner A running evidence replay", stale);
      send(200, { ok: true, stale }); return;
    }
    if (MODE === "fence" && url.pathname === "/fence-publish" && req.method === "POST") {
      // One fresh composition per attempt on the SAME durable DB (the store
      // enforces single-active-process ownership; sequential + disposed).
      const gen = Number(url.searchParams.get("gen"));
      const nonce = url.searchParams.get("nonce");
      const serviceId = url.searchParams.get("service") ?? SERVICE_ID;
      const factsB = JSON.parse(readFileSync(join(HERE, "var", `facts-b-${RUN}.json`), "utf8"));
      const sysF = compose(makeApproval(gen, nonce, serviceId));
      let result = null;
      let before = null, after = null;
      try {
        await sysF.cp.api.listen({ host: "127.0.0.1", port: API_PORT });
        await sysF.cp.v06OperatorIngress.listenLoopback(OP_PORT);
        sysF.cp.start();
        // Worker-B agent re-observed live so each fence reaches the
        // publisher's replacement-branch guards, not an earlier currentness
        // refusal.
        const agent = makeAgent(sysF.cp, "b");
        agent.token = sysF.cp.gateway.issueToken(agent.id, factsB.lease_id, factsB.epoch);
        await agent.pollOnce();
        const sel = { effective_tenant: TENANT, record_kind: "exposure", record_id: EXPOSURE_ID };
        const recBefore = sysF.cp.store.getV06ProductRecord(sel);
        before = recBefore == null ? null : { state: recBefore.state, revision: recBefore.revision,
          route_generation: recBefore.payload?.route_generation ?? null };
        result = await sysF.publishApprovedV06Exposure();
        const recAfter = sysF.cp.store.getV06ProductRecord(sel);
        after = recAfter == null ? null : { state: recAfter.state, revision: recAfter.revision,
          route_generation: recAfter.payload?.route_generation ?? null };
      } finally {
        try { sysF.cp.stop(); await sysF.dispose?.(); } catch {}
        await sleep(300);
      }
      ev("fence", `publish attempt gen=${gen} nonce=${nonce} service=${serviceId}`, { result, before, after });
      send(200, { ok: true, result, before, after }); return;
    }
    send(404, { ok: false });
  } catch (e) {
    ev("ctl", "error", String(e?.stack ?? e).slice(0, 500));
    send(500, { ok: false, error: String(e?.message ?? e) });
  }
});

async function main() {
  if (MODE === "full") {
    await cp.api.listen({ host: "127.0.0.1", port: API_PORT });
    ev("boot", "CP api listening (real createControlPlane)", { port: API_PORT });
    if (cp.v06OperatorIngress == null) throw new Error("operator ingress not composed");
    const bound = await cp.v06OperatorIngress.listenLoopback(OP_PORT);
    ev("boot", "product operator proxy bound loopback-only", { requested: OP_PORT, bound });
    cp.start();
    ensureWorker("A", WORKER_A_PORT);
    ensureWorker("B", WORKER_B_PORT);
  }
  await new Promise((resolve) => ctl.listen(CTL_PORT, "127.0.0.1", resolve));
  ev("boot", "control surface listening (harness-owned)", { port: CTL_PORT, mode: MODE });
  if (MODE === "full") {
    const sA = await setupEnv(cp, "a", { startService: true });
    state.factsA = sA.facts;
    const agentA = makeAgent(cp, "a");
    const repA = await agentBindAndReport(cp, agentA, sA.facts, WORKER_A_PORT);
    if (repA.running?.state !== "READY") throw new Error("service A not READY: " + JSON.stringify(repA.running));
    state.execIdA = repA.execution_id;
    writeFileSync(join(HERE, "var", `facts-a-${RUN}.json`), JSON.stringify({ ...sA.facts, execution_id: repA.execution_id }, null, 2));
    ev("setup", "service READY(A) via authenticated running evidence", { facts: sA.facts });
    const pub = await sys.publishApprovedV06Exposure();
    state.published = pub;
    ev("publish", "gen1 publishApprovedV06Exposure() result", pub);
    if (pub.state !== "HEALTHY") throw new Error("gen1 publish not HEALTHY: " + JSON.stringify(pub));
  }
  writeFileSync(join(HERE, "var", `cell-plane-${RUN}.ready`), JSON.stringify({
    run: RUN, mode: MODE, api_port: API_PORT, op_port: OP_PORT, ctl_port: CTL_PORT,
    boot_nonce: process.env.I460_BOOT_NONCE ?? null,
  }));
  ev("boot", "ready", { mode: MODE });
}
process.on("SIGTERM", () => { ev("boot", "SIGTERM", {}); process.exit(0); });
process.on("SIGINT", () => { ev("boot", "SIGINT", {}); process.exit(0); });
main().catch((e) => { ev("boot", "fatal", String(e?.stack ?? e).slice(0, 800)); process.exit(1); });
