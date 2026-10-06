// COMP2 oracle (b) driver (phased; the run script sequences the phases around
// the REAL node agent lifecycle). All application traffic goes through the
// PRODUCTION invoke route (signed assertions); the wire probes use the
// agent-token authenticated ENV003 poll/result routes — the INT001 s5 method.
import path from "node:path";
import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";

const [CP, PHASE, ...rest] = process.argv.slice(2);
const root = process.env.CC2_ROOT;
const f = (p) => pathToFileURL(path.join(root, p)).href;
const { applicationAssertionProof, ApplicationInvokeEnvelopeSchema } = await import(f("packages/control-plane/src/application-gateway.ts"));
const contracts = await import(f("packages/contracts/src/index.ts"));

const SECRET = process.env.CC2_ASSERTION_SECRET;
const AGENT_SECRET = process.env.CC2_AGENT_SECRET;
const TENANT = "default";
const SUBJECT = { kind: "machine", subject_id: "compg2-driver", credential_name: "compg2-driver" };
const REVISION_ID = "runtime-compg2-env-busybox";
const REAL_AGENT = process.env.CC2_AGENT_ID || "compg2-env-agent";
const REAL_NODE = process.env.CC2_NODE_ID || "compg2-env-node";
const sha256Hex = (t) => createHash("sha256").update(t).digest("hex");

const EXCLUSIONS = ["uid", "gid", "acl", "xattr", "timestamps", "hard_link_identity", "outside_root", "rootfs", "memory", "process", "foreign_mounts"];

function envelope(method, apiPath, operationKey, body) {
  const bodyText = body == null ? "" : JSON.stringify(body);
  const issuedAt = new Date().toISOString();
  const payload = {
    method,
    path: apiPath,
    body_sha256: sha256Hex(bodyText),
    tenant: TENANT,
    role: "operator",
    issued_at: issuedAt,
    expires_at: new Date(Date.parse(issuedAt) + 60_000).toISOString(),
    nonce: `cc2-${Math.random()}`,
    operation_key: operationKey,
  };
  return ApplicationInvokeEnvelopeSchema.parse({
    assertion: { key_id: "application-assertion-v1", payload, proof: applicationAssertionProof(SECRET, payload, SUBJECT) },
    principal: { tenant: TENANT, role: "operator", subject: SUBJECT },
    request: { method, path: apiPath, ...(bodyText !== "" ? { body: bodyText } : {}) },
  });
}

async function invoke(method, apiPath, operationKey, body) {
  const res = await fetch(`${CP}/v1/application/invoke`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(envelope(method, apiPath, operationKey, body)),
  });
  const text = await res.text();
  const parsed = text === "" ? null : JSON.parse(text);
  return { status: res.status, body: parsed?.result ?? parsed, raw: parsed };
}

function agentToken(agentId, leaseId, epoch) {
  return contracts.signAgentToken({ agent_id: agentId, lease_id: leaseId, epoch }, AGENT_SECRET);
}

async function wirePoll(token, agentId, incarnation, capability) {
  const res = await fetch(`${CP}/v1/agent/environment/poll`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ agent_id: agentId, agent_incarnation_id: incarnation, capability }),
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}

async function wireResult(token, result) {
  const res = await fetch(`${CP}/v1/agent/environment/results`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(result),
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}

// A capability that SATISFIES the required derivation for a gateway-created
// environment (workspace contract pinned by API002 = the CHK001 canonical).
const SATISFYING_CAPABILITY = {
  capability_id: "cap-cc2-diag",
  protocol: "runx-environment",
  protocol_version: "1",
  workspace_contract_version: "0.4.0-workspace-r1",
  checkpoint_contract_version: "0.4.0-chk001-r1",
  tuples: [{ platform: "linux/amd64", network_enforcer: "n001-netns-nft", oci_runtime: "net001-gated-oci" }],
};

const results = [];
const check = (name, ok, detail) => {
  results.push({ name, ok });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function createEnvironment(key) {
  const body = JSON.stringify({
    api_version: "0.4.0-api001-r1",
    idempotency_key: key,
    revision_id: REVISION_ID,
    workspace: { root: "/workspace", excluded_metadata: EXCLUSIONS },
    compute: { cpu: 1, memory_gib: 2, max_seconds: 600 },
    // egress_class "none" (COMP-G P3 binding): the gated lane compiler requires
    // a scoped proxy endpoint for "registries" and this tuple has no proxy
    // fixture (NET001 owns the proxy legs).
    network: { egress_class: "none", budget_action: "deny" },
  });
  return invoke("POST", "/api/v1/environments", "environment:create", JSON.parse(body));
}

async function pollOperationTerminal(envId, opId, deadlineMs) {
  const deadline = Date.now() + deadlineMs;
  for (;;) {
    const poll = await invoke("GET", `/api/v1/environments/${envId}/operations/${opId}`, "operation:poll", null);
    const outcome = poll.body?.outcome;
    if (outcome?.terminal) return poll.body;
    if (Date.now() > deadline) return poll.body;
    await sleep(500);
  }
}

// ---------------------------------------------------------------------------
if (PHASE === "negative1") {
  // NEGATIVE (no owning live agent): the CREATE admits durably and the
  // composition queues the ENV003 intent, but a NON-OWNING agent observes the
  // exact pre-#225 wire surface: {"command":null}.
  const created = await createEnvironment("cc2-env-1");
  const op = created.body?.operation ?? {};
  const early = await invoke("GET", `/api/v1/environments/${op.env_id}/operations/${op.op_id}`, "operation:poll", null);
  check("NEG no-owning-agent: create admitted (CREATE op ADMITTED, env CREATING)", op.kind === "CREATE" && op.phase === "ADMITTED" && early.body?.environment_state === "CREATING", `phase=${op.phase} env=${early.body?.environment_state} op=${op.op_id}`);
  const foreignToken = agentToken("compg2-foreign-agent", "compg2-foreign-lease", 1);
  const probe = await wirePoll(foreignToken, "compg2-foreign-agent", "inc-foreign-1", SATISFYING_CAPABILITY);
  check("NEG no-owning-agent: foreign poll observes the exact {\"command\":null} refusal", probe.status === 200 && probe.body?.command === null, `HTTP ${probe.status} body=${JSON.stringify(probe.body)}`);
  console.log(`ENV1_OP=${op.op_id}`);
  console.log(`ENV1_ID=${op.env_id}`);
  process.exit(results.every((r) => r.ok) ? 0 : 1);
}

if (PHASE === "wait-ready") {
  const [envId, opId] = rest;
  const final = await pollOperationTerminal(envId, opId, 240_000);
  const outcome = final?.outcome ?? {};
  check(`ORACLE-B: environment ${envId} reached READY through the REAL polling agent`, outcome.state === "succeeded" && final?.environment_state === "READY", `outcome=${outcome.state} env=${final?.environment_state}`);
  process.exit(results.every((r) => r.ok) ? 0 : 1);
}

if (PHASE === "execute") {
  const [envId] = rest;
  // The READY commit leaves state_version at the deterministic post-create
  // value; probe 1..4 (typed conflict narrows the truth if the derivation
  // ever changes).
  let accepted = null;
  for (const version of [1, 2, 3, 0]) {
    const claim = await invoke("POST", `/api/v1/environments/${envId}/execute`, "environment:execute", {
      api_version: "0.4.0-api001-r1",
      env_id: envId,
      idempotency_key: `cc2-exec-${envId.slice(-8)}`,
      expected_generation: 1,
      expected_state_version: version,
      spec: { command: ["sh", "-c", "printf CC2-ENV-LOOP-MARKER && printf CC2-ENV-LOOP-MARKER > /workspace/marker.txt"], timeout_seconds: 60, side_effects: "none", env: {} },
    });
    if (claim.status === 200 && claim.raw?.ok === true) { accepted = claim; break; }
  }
  const op = accepted?.body?.operation ?? {};
  check("execute claim accepted through the invoke route", accepted != null && op.kind === "EXECUTE" && op.phase === "ADMITTED", `phase=${op.phase} op=${op.op_id}`);
  const final = await pollOperationTerminal(envId, op.op_id, 240_000);
  const outcome = final?.outcome ?? {};
  check(`ORACLE-B: EXECUTE ran through the REAL polling agent to a terminal COMPLETED op`, outcome.state === "succeeded" && final?.operation?.phase === "COMPLETED", `outcome=${outcome.state} phase=${final?.operation?.phase} env=${final?.environment_state}`);
  // The execution outcome facts (durable): exit code 0 recorded by the node result.
  const execs = await invoke("GET", `/api/v1/environments/${envId}/executions`, "execution:read", null);
  const terminal = (execs.body?.executions ?? []).find((e) => e.op_id === op.op_id);
  check("ORACLE-B: execution row terminal with exit code 0", terminal != null && terminal.status !== "ACCEPTED" && terminal.status !== "STARTED" && terminal.result?.exitCode === 0, `status=${terminal?.status} result=${JSON.stringify(terminal?.result)}`);
  process.exit(results.every((r) => r.ok) ? 0 : 1);
}

if (PHASE === "negative2") {
  // WIRE POSITIVE + WRONG-INCARNATION NEGATIVE: a probe poll with the REAL
  // agent token (forged incarnation) RECEIVES the queued prepare command
  // (command non-null — the INT001 s5 surface, mirrored positive), and a
  // wrong-incarnation result for that delivery gets the exact stale refusal
  // with zero state regression; the REAL agent then revokes the stale
  // delivery (incarnation fence) and drives env2 to READY.
  const created = await createEnvironment("cc2-env-2");
  const op = created.body?.operation ?? {};
  check("NEG wrong-incarnation: env2 create admitted", op.kind === "CREATE" && op.phase === "ADMITTED", `phase=${op.phase}`);
  const realToken = agentToken(REAL_AGENT, REAL_NODE, 1);
  const probe = await wirePoll(realToken, REAL_AGENT, "cc2-diag-inc", SATISFYING_CAPABILITY);
  const command = probe.body?.command;
  check("WIRE-POS: the REAL-agent-token poll receives a NON-NULL prepare command (intent queued by the composition caller)", command != null && command.command_kind === "prepare", `command=${command == null ? "null" : command.command_kind} id=${command?.command_id}`);
  if (command?.command_kind === "prepare") {
    const forged = {
      command_kind: "prepare",
      command_id: command.command_id,
      env_id: command.env_id,
      generation: command.generation,
      owner_id: command.owner_id,
      agent_incarnation_id: "cc2-wrong-incarnation",
      op_id: command.op_id,
      execution_id: command.execution_id,
      allocation: command.allocation,
      status: "TERMINAL",
      idle: { owned_descendants_reaped: true, owned_container_reaped: true, gate_torn_down: true },
      prepare: {
        node_id: command.node_id,
        materialization_id: "image-diag",
        actual_digest: command.revision.manifest_digest,
        workspace_instance: "workspace-diag",
        capability_id: SATISFYING_CAPABILITY.capability_id,
        enforcer_id: command.enforcer_id,
      },
    };
    const ack = await wireResult(realToken, forged);
    check("NEG wrong-incarnation: the exact stale refusal (full fence mismatch), no acceptance", ack.body?.disposition === "stale" && ack.body?.ack === true, `ack=${JSON.stringify(ack.body)}`);
    const still = await invoke("GET", `/api/v1/environments/${op.env_id}/operations/${op.op_id}`, "operation:poll", null);
    check("NEG wrong-incarnation: zero state regression (env2 still CREATING, op nonterminal)", still.body?.environment_state === "CREATING" && still.body?.outcome?.terminal === false, `env=${still.body?.environment_state} terminal=${still.body?.outcome?.terminal}`);
  }
  // OBSERVATION (bounded grace, not an AC gate): the REAL agent's next poll
  // revokes the forged delivery (the ENV003 incarnation fence — captured in
  // the CP registry evidence). At this base the revoke DELETES the prepare
  // intent without a re-queue or terminal failure, so a superseded
  // incarnation strands the environment in CREATING — an ENV003 owner-module
  // follow-up recorded in the evidence (pre-existing, unreachable before the
  // composition callers existed). The AC negative (the exact stale refusal +
  // zero regression) is already proven above.
  const grace = await pollOperationTerminal(op.env_id, op.op_id, 30_000);
  if (grace?.outcome?.state === "succeeded" && grace?.environment_state === "READY") {
    console.log("OBSERVATION: env2 recovered to READY after the incarnation revoke");
  } else {
    console.log("OBSERVATION: env2 remains CREATING after the incarnation revoke (ENV003 revoke deletes the intent with no re-queue — recorded follow-up, not an AC gate)");
  }
  process.exit(results.every((r) => r.ok) ? 0 : 1);
}

console.error(`unknown phase ${PHASE}`);
process.exit(2);
