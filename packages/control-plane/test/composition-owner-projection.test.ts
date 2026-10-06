/**
 * Composition-Completion-3 (#228) — the live-owner projection tests (§3c per
 * seam).
 *
 * The INT001 R2 routed defect #3: `ApplicationGatewayDeps.ownerProjection`
 * was never composed (application-gateway.ts:515-518 declares the injected
 * port; :718-725 fail-closes with the typed `unavailable` outcome), so every
 * owned-environment view was typed `unavailable` — and the view is the ONLY
 * `generation`/`state_version` source for CAS admission, blocking every
 * post-READY lifecycle leg.
 *
 *  - Positive: through the REAL production composition
 *    (createControlPlane → composeEnvironmentDomainServices), a READY owned
 *    environment's view projects its real generation/state_version and the
 *    full durable owner facts through the real API002 gateway channel; ONE
 *    execute admission (CAS fence taken from the view) succeeds.
 *  - Negative (absent key): the gateway port seam stays optional — a directly
 *    constructed gateway WITHOUT the projection key keeps the exact
 *    `unavailable` "environment owner projection is not configured" surface.
 *  - Negative (forged/stale inputs): the composed derivation refuses to
 *    project anything but the bound live durable row (foreign env binding,
 *    unknown owner id ⇒ `undefined`), and the gateway's own typed fence
 *    translates a refused/mismatched/ended projection into the exact
 *    `unavailable` "environment owner projection is not available" outcome.
 *  - No caller-input derivation: the projected facts deep-equal the durable
 *    ENV002 owner store row — every owner fact comes from the store row, the
 *    gateway's (env_id, owner_id) input only SELECTS it.
 */
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  ManifestDigestSchema,
  ManifestMediaTypeSchema,
  RUNTIME_REVISION_CONTRACT_VERSION,
  RuntimeRevisionRecordSchema,
} from "@ecf/contracts";
import type { RuntimeOwner, Timestamp } from "@ecf/contracts";
import { applicationAssertionProof, ApplicationInvokeEnvelopeSchema, createApplicationGateway, createHmacApplicationAssertionVerifier } from "../src/application-gateway.ts";
import type { ApplicationInvokeEnvelope } from "../src/application-gateway.ts";
import {
  EnvironmentAgentCapabilitySchema,
  EnvironmentAgentResultSchema,
} from "../../contracts/src/environment-command.ts";
import type {
  EnvironmentAgentCommand,
  EnvironmentAgentResult,
} from "../../contracts/src/environment-command.ts";
import { makeHarness, makeNode } from "./fakes.ts";

// ---------------------------------------------------------------------------
// Fixtures (composition-callers.test.ts precedent: the full harness
// composition drives create/execute through the application gateway, the
// registry is polled like the real agent).
// ---------------------------------------------------------------------------

const DIGEST = ManifestDigestSchema.parse(`sha256:${"3".repeat(64)}`);
const MEDIA = ManifestMediaTypeSchema.parse("application/vnd.oci.image.manifest.v1+json");
const REPOSITORY = "registry.example.test/runx/compg3";
const ENV_TENANT = "tenant-env-cc3";
const ENV_REVISION_ID = "runtime-cc3-env";
const AGENT_ID = "agent-cc3";
const ENV_NODE_ID = "node-cc3";
const ENV_EPOCH = 5;
const INCARNATION = "inc-cc3-1";
const ASSERTION_SECRET = "cc3-assertion-secret-value";
const NOW: Timestamp = "2026-10-07T08:00:00Z";

const ENV_CAPABILITY = EnvironmentAgentCapabilitySchema.parse({
  capability_id: "cap-cc3",
  protocol: "runx-environment",
  protocol_version: "1",
  workspace_contract_version: "0.4.0-workspace-r1",
  checkpoint_contract_version: "0.4.0-chk001-r1",
  tuples: [{ platform: "linux/amd64", network_enforcer: "n001-netns-nft", oci_runtime: "net001-gated-oci" }],
});

const ENV_GATE = {
  resolverIps: ["10.0.0.2"],
  proxyEndpoints: [],
  internalCidrs: ["10.0.0.0/8"],
  metadataEndpoints: [],
  enforcerId: "cc3-enforcer",
  enforcerRevision: "cc3-r1",
  heartbeatTimeoutMs: 3000,
};

const ENV_TOKEN = { agent_id: AGENT_ID, lease_id: ENV_NODE_ID, epoch: ENV_EPOCH };

function envRevision() {
  return RuntimeRevisionRecordSchema.parse({
    contract_version: RUNTIME_REVISION_CONTRACT_VERSION,
    revision_id: ENV_REVISION_ID,
    tenant: ENV_TENANT,
    visibility: "tenant",
    source_kind: "prebuilt",
    source_id: null,
    build_id: null,
    prebuilt_index: `registry.example.test/cc3@${DIGEST}`,
    platform: "linux/amd64",
    repository: REPOSITORY,
    manifest_digest: DIGEST,
    manifest_media_type: MEDIA,
    config_image_id: null,
    requirements: { kernel_min: null, libc: null },
    provenance_ref: null,
    evidence_ref: "verify/cc3-env.txt",
    created_at: NOW,
    state: "READY",
    publication: { complete: true, platform_verified: true, verified_at: NOW },
    build_token: null,
    input_fingerprint: null,
    error: null,
  });
}

function sha256Hex(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/** Mirror signer (composition.test.ts precedent). */
function signedEnvelope(input: {
  path: string;
  method?: "GET" | "POST";
  role?: "viewer" | "operator" | "admin";
  operationKey: string;
  body?: string;
}): ApplicationInvokeEnvelope {
  const method = input.method ?? "POST";
  const issuedAt = new Date().toISOString();
  const payload = {
    method,
    path: input.path,
    body_sha256: sha256Hex(input.body ?? ""),
    tenant: ENV_TENANT,
    role: input.role ?? "operator",
    issued_at: issuedAt,
    expires_at: new Date(Date.parse(issuedAt) + 60_000).toISOString(),
    nonce: `nonce-cc3-${Math.random()}`,
    operation_key: input.operationKey,
  };
  return ApplicationInvokeEnvelopeSchema.parse({
    assertion: { key_id: "application-assertion-v1", payload, proof: applicationAssertionProof(ASSERTION_SECRET, payload) },
    principal: { tenant: ENV_TENANT, role: input.role ?? "operator" },
    request: { method, path: input.path, ...(input.body != null ? { body: input.body } : {}) },
  });
}

interface OwnedFixture {
  harness: ReturnType<typeof makeHarness>;
  envId: string;
}

/**
 * A READY owned environment through the REAL production composition: create
 * admission (gateway) → ENV003 prepare intent (the #225 dispatch caller) →
 * polling agent takes the command → truthful prepare result → READY commit
 * with the durable owner row. Returns the harness plus the env id.
 */
async function ownedEnvironment(): Promise<OwnedFixture> {
  const h = makeHarness({ principalChannel: { secret: ASSERTION_SECRET }, gate: ENV_GATE });
  h.store.insertPrebuiltReady(envRevision());
  h.pool.registerNode(makeNode({ node_id: ENV_NODE_ID, name: "cc3 node", region: "cn-home" }));
  h.store.upsertAgent({
    agent_id: AGENT_ID,
    lease_id: ENV_NODE_ID,
    epoch: ENV_EPOCH,
    token_hash: null,
    last_seen: NOW,
    state: "idle",
    idle_since: NOW,
  });
  const gateway = h.cp.environmentDomain!.applicationGateway;
  const body = JSON.stringify({
    api_version: "0.4.0-api001-r1",
    idempotency_key: "cc3-env-create-1",
    revision_id: ENV_REVISION_ID,
    workspace: { root: "/workspace", excluded_metadata: ["uid", "gid", "acl", "xattr", "timestamps", "hard_link_identity", "outside_root", "rootfs", "memory", "process", "foreign_mounts"] },
    compute: { cpu: 1, memory_gib: 2, max_seconds: 600 },
    network: {},
  });
  const outcome = await gateway.handle(signedEnvelope({ path: "/api/v1/environments", body, operationKey: "environment:create" }));
  if (!outcome.ok) throw new Error(`create failed: ${JSON.stringify(outcome.error)}`);
  const envId = h.store.listEnvironments(ENV_TENANT, 10)[0]?.env_id;
  if (envId == null) throw new Error("environment row missing after create");

  const prepareCommand = await h.cp.environmentAgents!.poll(
    { agent_id: AGENT_ID, agent_incarnation_id: INCARNATION, capability: ENV_CAPABILITY },
    ENV_TOKEN,
  );
  if (prepareCommand?.command_kind !== "prepare") throw new Error("prepare command missing");
  const ack = h.cp.environmentAgents!.handleResult(prepareResult(prepareCommand), ENV_TOKEN);
  if (ack.disposition !== "accepted") throw new Error(`prepare not accepted: ${JSON.stringify(ack)}`);
  const ready = h.store.getEnvironment(envId);
  if (ready?.state !== "READY" || ready.current_owner_id == null) {
    throw new Error(`environment not READY-owned: ${JSON.stringify(ready)}`);
  }
  return { harness: h, envId };
}

function prepareResult(command: Extract<EnvironmentAgentCommand, { command_kind: "prepare" }>): EnvironmentAgentResult {
  return EnvironmentAgentResultSchema.parse({
    command_kind: "prepare",
    command_id: command.command_id,
    env_id: command.env_id,
    generation: command.generation,
    owner_id: command.owner_id,
    agent_incarnation_id: command.agent_incarnation_id,
    op_id: command.op_id,
    execution_id: command.execution_id,
    allocation: command.allocation,
    status: "TERMINAL",
    idle: { owned_descendants_reaped: true, owned_container_reaped: true, gate_torn_down: true },
    prepare: {
      node_id: command.node_id,
      materialization_id: "image-cc3",
      actual_digest: command.revision.manifest_digest,
      workspace_instance: "workspace-cc3",
      capability_id: ENV_CAPABILITY.capability_id,
      enforcer_id: command.enforcer_id,
    },
  });
}

function errorOf(result: { ok: boolean; error?: unknown }): { code: string; message: string } {
  if (result.ok) throw new Error("expected error outcome");
  return result.error as { code: string; message: string };
}

interface EnvironmentViewShape {
  environment: { env_id: string; generation: number; state_version: number; state: string; current_owner_id: string | null };
  owner: {
    owner_id: string;
    env_id: string;
    generation: number;
    node_id: string;
    agent_incarnation_id: string;
    materialization_id: string;
    actual_digest: string;
    workspace_instance: string;
    capability_id: string;
  } | null;
  allocation: { allocated: boolean; allocation: unknown };
}

describe("Composition-Completion-3 — live-owner projection (§3c AC-CP3-1/2)", () => {
  it("CC3-OWNER-pos: a READY owned environment's view projects its real generation/state_version + durable owner facts; ONE execute admission (CAS) succeeds", async () => {
    const { harness: h, envId } = await ownedEnvironment();
    const gateway = h.cp.environmentDomain!.applicationGateway;
    const durable = h.store.getEnvironment(envId);
    if (durable == null || durable.current_owner_id == null) throw new Error("durable READY row missing");
    const durableOwner = h.store.getEnvironmentOwner(durable.current_owner_id);
    if (durableOwner == null) throw new Error("durable owner row missing");

    // The previously blocked surface: the owned-environment view through the
    // real API002 channel (typed `unavailable` before the composition).
    const view = await gateway.handle(
      signedEnvelope({ method: "GET", path: `/api/v1/environments/${envId}`, operationKey: "environment:read" }),
    );
    if (!view.ok) throw new Error(`view failed: ${JSON.stringify(view.error)}`);
    const payload = view.result as { environment: EnvironmentViewShape };
    const projected = payload.environment;
    expect(projected.environment.state).toBe("READY");
    expect(projected.environment.generation).toBe(durable.generation);
    expect(projected.environment.state_version).toBe(durable.state_version);
    // The owner facts are the durable row verbatim (never fabricated, never
    // caller-derived — the projection only SELECTED the row).
    expect(projected.owner).toEqual(durableOwner);
    expect(projected.owner?.owner_id).toBe(durable.current_owner_id);
    expect(projected.allocation.allocated).toBe(true);

    // The decisive admission: the CAS fence taken FROM the view succeeds.
    const body = JSON.stringify({
      api_version: "0.4.0-api001-r1",
      env_id: envId,
      idempotency_key: "cc3-env-execute-1",
      expected_generation: projected.environment.generation,
      expected_state_version: projected.environment.state_version,
      spec: { command: ["sh", "-c", "printf cc3"], timeout_seconds: 60, side_effects: "none", env: {} },
    });
    const admission = await gateway.handle(
      signedEnvelope({ path: `/api/v1/environments/${envId}/execute`, body, operationKey: "environment:execute" }),
    );
    if (!admission.ok) throw new Error(`execute admission failed: ${JSON.stringify(admission.error)}`);
    // The queued ENV003 execute intent is the #225 dispatch caller's surface;
    // it is not this seam's oracle — the ADMITTED operation is.
    expect(admission.ok).toBe(true);
    h.cp.store.close();
  });

  it("CC3-OWNER-neg-absent: the port seam stays optional — a gateway without the projection keeps the exact `unavailable` surface", async () => {
    const { harness: h, envId } = await ownedEnvironment();
    const domain = h.cp.environmentDomain!;
    // Direct-construction adversarial negative: the same composed domain
    // facts, but the gateway built WITHOUT the ownerProjection key (the exact
    // pre-#228 production shape).
    const unconfigured = createApplicationGateway({
      verifier: createHmacApplicationAssertionVerifier({ secret: ASSERTION_SECRET }),
      store: h.store,
      environments: domain.environments,
      revisions: domain.runtimeRevisions,
    });
    const result = await unconfigured.handle(
      signedEnvelope({ method: "GET", path: `/api/v1/environments/${envId}`, operationKey: "environment:read" }),
    );
    expect(result.ok).toBe(false);
    const error = errorOf(result);
    expect(error.code).toBe("unavailable");
    expect(error.message).toBe("environment owner projection is not configured");
    h.cp.store.close();
  });

  it("CC3-OWNER-neg-forged: foreign env binding / unknown owner id ⇒ the derivation refuses (undefined; never a fabricated owner)", async () => {
    const { harness: h, envId } = await ownedEnvironment();
    const projection = h.cp.environmentDomain!.ownerProjection;
    const durable = h.store.getEnvironment(envId);
    const ownerId = durable?.current_owner_id;
    if (ownerId == null) throw new Error("live owner missing");

    // The bound live owner projects truthfully.
    expect(projection({ env_id: envId, owner_id: ownerId })).toEqual(h.store.getEnvironmentOwner(ownerId));
    // A foreign env binding must not project the owner row (cross-env
    // authority fabrication refused).
    expect(projection({ env_id: "env-cc3-foreign", owner_id: ownerId })).toBeUndefined();
    // An unknown owner id has no durable authority.
    expect(projection({ env_id: envId, owner_id: "own-cc3-unknown" })).toBeUndefined();
    h.cp.store.close();
  });

  it("CC3-OWNER-neg-stale: a refused/mismatched/ended projection ⇒ the gateway's exact typed `unavailable` fence", async () => {
    const { harness: h, envId } = await ownedEnvironment();
    const domain = h.cp.environmentDomain!;
    const durable = h.store.getEnvironment(envId);
    const ownerId = durable?.current_owner_id;
    if (ownerId == null) throw new Error("live owner missing");
    const durableOwner = h.store.getEnvironmentOwner(ownerId);
    if (durableOwner == null) throw new Error("durable owner row missing");

    const fenceGateway = (ownerProjection: (input: { env_id: string; owner_id: string }) => RuntimeOwner | undefined) =>
      createApplicationGateway({
        verifier: createHmacApplicationAssertionVerifier({ secret: ASSERTION_SECRET }),
        store: h.store,
        environments: domain.environments,
        revisions: domain.runtimeRevisions,
        ownerProjection,
      });

    // (a) The composed derivation's refusal shape (undefined — exactly what
    // the composed projection returns for forged/stale inputs).
    const refused = await fenceGateway(() => undefined).handle(
      signedEnvelope({ method: "GET", path: `/api/v1/environments/${envId}`, operationKey: "environment:read" }),
    );
    expect(refused.ok).toBe(false);
    expect(errorOf(refused).code).toBe("unavailable");
    expect(errorOf(refused).message).toBe("environment owner projection is not available");

    // (b) An ended durable row shape (the stale-generation row after an exact
    // ownership release) — never projected as a live owner.
    const ended = await fenceGateway(() => ({ ...durableOwner, ended_at: NOW })).handle(
      signedEnvelope({ method: "GET", path: `/api/v1/environments/${envId}`, operationKey: "environment:read" }),
    );
    expect(ended.ok).toBe(false);
    expect(errorOf(ended).code).toBe("unavailable");
    expect(errorOf(ended).message).toBe("environment owner projection is not available");

    // (c) A mismatched env binding in the projected row (a foreign owner row)
    // — refused by the same fence.
    const foreign = await fenceGateway(() => ({ ...durableOwner, env_id: "env-cc3-other" })).handle(
      signedEnvelope({ method: "GET", path: `/api/v1/environments/${envId}`, operationKey: "environment:read" }),
    );
    expect(foreign.ok).toBe(false);
    expect(errorOf(foreign).code).toBe("unavailable");
    expect(errorOf(foreign).message).toBe("environment owner projection is not available");
    h.cp.store.close();
  });
});
