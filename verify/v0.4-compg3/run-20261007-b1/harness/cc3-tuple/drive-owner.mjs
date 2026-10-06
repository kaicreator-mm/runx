// COMP3 (#228) decisive-oracle driver. All application traffic goes through
// the PRODUCTION invoke route (signed assertions) — the real API002 channel.
//
// The INT001 R2 routed defect #3: the owned-environment view was typed
// `unavailable` (ownerProjection never composed), and the view is the ONLY
// generation/state_version source for CAS admission. This driver proves the
// fixed surface end to end:
//   1. a READY owned environment's VIEW projects its REAL generation /
//      state_version and the durable owner facts through the invoke route;
//   2. ONE execute admission whose CAS fence is taken EXACTLY from the view
//      succeeds (single attempt — no version probing; the compg2 oracle had
//      to probe 1..4 because the view was unavailable);
//   3. the mutation runs through the REAL polling agent to a terminal
//      COMPLETED op, and the post-mutation view still projects truthfully
//      (state_version advanced).
import path from "node:path";
import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";

const [CP, PHASE, ...rest] = process.argv.slice(2);
const root = process.env.CC3_ROOT;
const f = (p) => pathToFileURL(path.join(root, p)).href;
const { applicationAssertionProof, ApplicationInvokeEnvelopeSchema } = await import(f("packages/control-plane/src/application-gateway.ts"));

const SECRET = process.env.CC3_ASSERTION_SECRET;
const TENANT = "default";
const SUBJECT = { kind: "machine", subject_id: "compg3-driver", credential_name: "compg3-driver" };
const REVISION_ID = "runtime-compg3-env-busybox";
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
    nonce: `cc3-${Math.random()}`,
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

const results = [];
const check = (name, ok, detail) => {
  results.push({ name, ok });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function createEnvironment(key) {
  const body = JSON.stringify({
    api_version: "0.4.0-api001-r1",
    idempotency_key: key,
    revision_id: REVISION_ID,
    workspace: { root: "/workspace", excluded_metadata: EXCLUSIONS },
    compute: { cpu: 1, memory_gib: 2, max_seconds: 600 },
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

if (PHASE === "create") {
  const created = await createEnvironment("cc3-owner-1");
  const op = created.body?.operation ?? {};
  check("create admitted through the invoke route", created.status === 200 && created.raw?.ok === true && op.kind === "CREATE" && op.phase === "ADMITTED", `phase=${op.phase} op=${op.op_id}`);
  console.log(`ENV_ID=${op.env_id}`);
  console.log(`OP_ID=${op.op_id}`);
  process.exit(results.every((r) => r.ok) ? 0 : 1);
}

if (PHASE === "oracle") {
  const [envId, opId] = rest;
  // (1) the REAL agent completes the prepare -> the CREATE op turns terminal
  // with the environment READY (the #226 chain; supplementary here).
  const ready = await pollOperationTerminal(envId, opId, 180_000);
  check("READY commit landed through the REAL polling agent", ready?.outcome?.state === "succeeded" && ready?.environment_state === "READY", `outcome=${ready?.outcome?.state} env=${ready?.environment_state}`);

  // (2) THE DECISIVE VIEW: the owned-environment view through the real API002
  // channel (typed `unavailable` at the base — defect #3).
  const view = await invoke("GET", `/api/v1/environments/${envId}`, "environment:read", null);
  const v = view.body?.environment ?? {};
  const viewError = view.raw?.ok === false ? view.raw.error : null;
  check("ORACLE: the READY owned-environment VIEW projects through the real API002 channel (no typed unavailable)", view.status === 200 && view.raw?.ok === true && v.environment != null && viewError == null, viewError == null ? `state=${v.environment?.state}` : `error=${JSON.stringify(viewError)}`);
  check("ORACLE: the view projects the REAL generation/state_version", v.environment?.state === "READY" && Number.isInteger(v.environment?.generation) && Number.isInteger(v.environment?.state_version), `state=${v.environment?.state} gen=${v.environment?.generation} v=${v.environment?.state_version}`);
  check("ORACLE: the view projects the durable owner facts", v.owner != null && v.owner?.env_id === envId && v.owner?.owner_id === v.environment?.current_owner_id && v.owner?.ended_at == null, `owner_id=${v.owner?.owner_id} incarnation=${v.owner?.agent_incarnation_id} node=${v.owner?.node_id} digest=${String(v.owner?.actual_digest).slice(0, 19)}…`);
  check("ORACLE: the view reports the live allocation", v.allocation?.allocated === true, `allocation=${JSON.stringify(v.allocation?.allocation)}`);
  console.log("VIEW_FACTS " + JSON.stringify({
    env_id: envId,
    state: v.environment?.state,
    generation: v.environment?.generation,
    state_version: v.environment?.state_version,
    owner: v.owner == null ? null : {
      owner_id: v.owner.owner_id,
      env_id: v.owner.env_id,
      generation: v.owner.generation,
      node_id: v.owner.node_id,
      agent_incarnation_id: v.owner.agent_incarnation_id,
      materialization_id: v.owner.materialization_id,
      actual_digest: v.owner.actual_digest,
      workspace_instance: v.owner.workspace_instance,
      capability_id: v.owner.capability_id,
      enforcer_id: v.owner.enforcer_id,
      ended_at: v.owner.ended_at,
    },
    allocated: v.allocation?.allocated,
  }));

  // (3) ONE execute admission whose CAS fence is taken EXACTLY from the view
  // (single attempt — the previously blocked leg).
  const fence = { expected_generation: v.environment.generation, expected_state_version: v.environment.state_version };
  const claim = await invoke("POST", `/api/v1/environments/${envId}/execute`, "environment:execute", {
    api_version: "0.4.0-api001-r1",
    env_id: envId,
    idempotency_key: `cc3-exec-${envId.slice(-8)}`,
    expected_generation: fence.expected_generation,
    expected_state_version: fence.expected_state_version,
    spec: { command: ["sh", "-c", "printf CC3-OWNER-MARKER && printf CC3-OWNER-MARKER > /workspace/marker.txt"], timeout_seconds: 60, side_effects: "none", env: {} },
  });
  const claimOp = claim.body?.operation ?? {};
  check("ORACLE: ONE execute admission (CAS fence from the view) ADMITTED", claim.status === 200 && claim.raw?.ok === true && claimOp.kind === "EXECUTE" && claimOp.phase === "ADMITTED", `fence=${JSON.stringify(fence)} phase=${claimOp.phase} op=${claimOp.op_id} err=${claim.raw?.ok === false ? JSON.stringify(claim.raw.error) : "none"}`);

  // (4) the mutation runs through the REAL polling agent to terminal.
  const final = await pollOperationTerminal(envId, claimOp.op_id, 240_000);
  const outcome = final?.outcome ?? {};
  check("execute op terminal COMPLETED through the REAL agent", outcome.state === "succeeded" && final?.operation?.phase === "COMPLETED", `outcome=${outcome.state} phase=${final?.operation?.phase} env=${final?.environment_state}`);

  // (5) the post-mutation view STILL projects truthfully (the execution cycle
  // bumped state_version — claim + completion — so the durable truth moved
  // forward; the projection must follow it, never a stale cache).
  const post = await invoke("GET", `/api/v1/environments/${envId}`, "environment:read", null);
  const pv = post.body?.environment ?? {};
  check("ORACLE: the post-execution view still projects (state_version advanced, owner stable)", post.raw?.ok === true && pv.environment?.state === "READY" && pv.environment?.state_version > v.environment.state_version && pv.owner?.owner_id === v.owner?.owner_id, `state=${pv.environment?.state} v=${pv.environment?.state_version} (was ${v.environment.state_version}) owner=${pv.owner?.owner_id}`);
  console.log("POST_VIEW " + JSON.stringify({ state: pv.environment?.state, generation: pv.environment?.generation, state_version: pv.environment?.state_version, owner_id: pv.owner?.owner_id }));
  process.exit(results.every((r) => r.ok) ? 0 : 1);
}

console.error(`unknown phase ${PHASE}`);
process.exit(2);
