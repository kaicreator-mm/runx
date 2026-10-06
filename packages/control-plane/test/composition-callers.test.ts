/**
 * Composition-Completion-2 (#225) — the production caller tests (§3c per seam).
 *
 *  - Build-commit loop: the composed build completion path invokes
 *    `verifyAndCommitReady` through the composed verifier when the backend
 *    completes — a REAL requestBuild build reaches a READY revision row with
 *    the digest chain intact. Negatives: a failed backend keeps the typed
 *    build-op failure with NO revision row; an independent-verification
 *    mismatch keeps PUBLICATION_AMBIGUOUS with NO revision row; without a
 *    build group the exact `manifest_verifier_unconfigured` disabled surface
 *    is preserved (admission disabled before any backend side effect).
 *  - Environment command loop: the ENV002 create/execute admission paths (the
 *    composed application gateway) dispatch queuePrepare/queueExecute through
 *    the ENV003 registry — a REAL environment reaches READY via
 *    prepare→execute observed by the polling agent (`command` non-null,
 *    incarnation-fenced). Negatives: a non-owning agent polls ⇒ the exact
 *    existing typed refusal (`command` null); a wrong-incarnation result ⇒
 *    the exact stale refusal, zero state regression.
 */
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  BuildRequestSchema,
  ManifestDigestSchema,
  ManifestMediaTypeSchema,
  RUNTIME_REVISION_CONTRACT_VERSION,
  RuntimeRevisionRecordSchema,
  buildInputFingerprint,
} from "@ecf/contracts";
import type { BuildBackendCapability, BuildRequest, Timestamp } from "@ecf/contracts";
import { applicationAssertionProof } from "../src/application-gateway.ts";
import type { ApplicationInvokeEnvelope } from "../src/application-gateway.ts";
import { ApplicationInvokeEnvelopeSchema } from "../src/application-gateway.ts";
import { ComposedBuildCommitRevisions, MANIFEST_VERIFIER_UNCONFIGURED } from "../src/composition.ts";
import type { RuntimeManifestVerificationInput, RuntimeManifestVerificationResult, RuntimeManifestVerifier, TrustedRuntimePrincipal } from "../src/runtime-revisions.ts";
import { RuntimeRevisionServiceError } from "../src/runtime-revisions.ts";
import { SqliteStore } from "../src/store/sqlite.ts";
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
// Build-loop fixtures (stub backend + stub verifier over the owner service
// contract — the composition caller is the seam under test).
// ---------------------------------------------------------------------------

const DIGEST = ManifestDigestSchema.parse(`sha256:${"1".repeat(64)}`);
const MEDIA = ManifestMediaTypeSchema.parse("application/vnd.oci.image.manifest.v1+json");
const REPOSITORY = "registry.example.test/runx/compg2";
const PLATFORM = "linux/amd64";
const TENANT = "tenant-a";
const NOW: Timestamp = "2026-10-06T08:00:00Z";

const CAPABILITY: BuildBackendCapability = {
  backend_id: "buildkit-test",
  backend_version: "0.26.0",
  frontend: "dockerfile.v1",
  secret_references: false,
  supported_platforms: [PLATFORM],
};

function buildRequest(): BuildRequest {
  return BuildRequestSchema.parse({
    request_id: "req-cc2-1",
    source: {
      source_id: "source-cc2",
      tenant: TENANT,
      context_ref: "contexts/source-cc2.tar",
      context_hash: `sha256:${"c".repeat(64)}`,
      dockerfile_path: "Dockerfile",
      uploaded_by: "user-a",
    },
    target: null,
    args: {},
    platform: PLATFORM,
    secrets: [],
  });
}

class StubBackend {
  mode: "success" | "failed" = "success";
  calls = 0;

  async execute(request: BuildRequest, capability: BuildBackendCapability): Promise<unknown> {
    this.calls += 1;
    if (this.mode === "failed") {
      return { kind: "FAILED", message: "backend failed safely", log_ref: "logs/failed.txt" };
    }
    return {
      kind: "SUCCEEDED_PUBLISHED",
      repository: REPOSITORY,
      manifest_digest: DIGEST,
      manifest_media_type: MEDIA,
      platform: request.platform,
      input_fingerprint: buildInputFingerprint({
        context_hash: request.source.context_hash,
        dockerfile_path: request.source.dockerfile_path,
        target: request.target ?? null,
        args: request.args,
        platform: request.platform,
        backend_id: capability.backend_id,
        frontend: capability.frontend,
      }),
      provenance_ref: "provenance/build-cc2.json",
      log_ref: "logs/success.txt",
    };
  }
}

class StubVerifier implements RuntimeManifestVerifier {
  calls = 0;
  outcome: "verified" | "unavailable" | "mismatch-platform" = "verified";

  async verify(input: RuntimeManifestVerificationInput): Promise<RuntimeManifestVerificationResult> {
    this.calls += 1;
    if (this.outcome === "unavailable") {
      return { verified: false, error: "registry unavailable", evidence_ref: "verify/unavailable.txt" };
    }
    if (this.outcome === "mismatch-platform") {
      return {
        verified: true,
        repository: input.repository,
        manifest_digest: input.manifest_digest,
        manifest_media_type: input.manifest_media_type,
        platform: "linux/arm64",
        evidence_ref: "verify/mismatch.txt",
      };
    }
    return {
      verified: true,
      repository: input.repository,
      manifest_digest: input.manifest_digest,
      manifest_media_type: input.manifest_media_type,
      platform: input.platform,
      evidence_ref: "oci-registry-manifest-verification",
    };
  }
}

let nextId = 1;

function buildFixture(): {
  store: SqliteStore;
  service: ComposedBuildCommitRevisions;
  backend: StubBackend;
  verifier: StubVerifier;
} {
  const store = new SqliteStore(":memory:");
  const backend = new StubBackend();
  const verifier = new StubVerifier();
  const service = new ComposedBuildCommitRevisions(
    {
      store,
      backend,
      capability: CAPABILITY,
      verifier,
      now: () => NOW,
      operationId: () => `op-cc2-${nextId++}`,
      operationToken: () => `token-cc2-${nextId++}`,
      revisionId: (operationId) => (operationId == null ? `rev-cc2-${nextId++}` : `runtime-${operationId}`),
    },
    store,
  );
  return { store, service, backend, verifier };
}

const BUILD_PRINCIPAL: TrustedRuntimePrincipal = { tenant: TENANT, isAdmin: true };

describe("Composition-Completion-2 — build-commit loop caller (§3c AC-CC2-1)", () => {
  it("CC2-BUILD-pos: a REAL requestBuild reaches a READY revision row with the digest chain intact", async () => {
    const f = buildFixture();
    const record = await f.service.requestBuild({
      principal: BUILD_PRINCIPAL,
      requestKey: "cc2-build-1",
      request: buildRequest(),
    });
    // The composed completion caller drove VERIFYING → READY inline.
    expect(record.state).toBe("READY");
    expect(record.error).toBeNull();
    expect(f.verifier.calls).toBe(1);
    const revisions = f.store.listRevisions();
    expect(revisions).toHaveLength(1);
    const revision = revisions[0];
    // Digest chain: the committed row binds the operation's immutable facts.
    expect(revision?.state).toBe("READY");
    expect(revision?.source_kind).toBe("dockerfile");
    expect(revision?.build_id).toBe(record.operation_id);
    expect(revision?.source_id).toBe("source-cc2");
    expect(revision?.repository).toBe(REPOSITORY);
    expect(revision?.manifest_digest).toBe(DIGEST);
    expect(revision?.manifest_media_type).toBe(MEDIA);
    expect(revision?.platform).toBe(PLATFORM);
    expect(revision?.input_fingerprint).toBe(record.input_hash);
    expect(revision?.build_token).toBe(record.operation_token);
    expect(revision?.evidence_ref).toBe("oci-registry-manifest-verification");
    // The durable build operation itself is READY (not parked at VERIFYING).
    expect(f.store.getBuildOperation(record.operation_id)?.state).toBe("READY");
    f.store.close();
  });

  it("CC2-BUILD-neg-backend: a failed backend keeps the typed build-op failure; NO revision row", async () => {
    const f = buildFixture();
    f.backend.mode = "failed";
    const record = await f.service.requestBuild({
      principal: BUILD_PRINCIPAL,
      requestKey: "cc2-build-2",
      request: buildRequest(),
    });
    expect(record.state).toBe("FAILED");
    expect(record.error).toBe("backend failed safely");
    // The composition caller never reaches verification without a backend
    // completion (VERIFYING) — the verifier is never consulted.
    expect(f.verifier.calls).toBe(0);
    expect(f.store.listRevisions()).toHaveLength(0);
    f.store.close();
  });

  it("CC2-BUILD-neg-verifier: an independent-verification mismatch keeps PUBLICATION_AMBIGUOUS; NO revision row", async () => {
    const f = buildFixture();
    f.verifier.outcome = "mismatch-platform";
    const record = await f.service.requestBuild({
      principal: BUILD_PRINCIPAL,
      requestKey: "cc2-build-3",
      request: buildRequest(),
    });
    expect(record.state).toBe("PUBLICATION_AMBIGUOUS");
    expect(record.error).toContain("mismatched immutable publication facts");
    expect(f.store.listRevisions()).toHaveLength(0);
    f.store.close();
  });

  it("CC2-BUILD-neg-unconfigured: no build group keeps the exact disabled surfaces (manifest_verifier_unconfigured preserved; admission refuses before any backend side effect)", async () => {
    // The composed production surface (makeHarness default: no build group).
    const h = makeHarness();
    const domain = h.cp.environmentDomain!;
    // The exact G1 disabled reason is preserved through the composition
    // caller wiring — registerPrebuilt still refuses with it verbatim.
    await expect(
      domain.runtimeRevisions.registerPrebuilt({
        principal: BUILD_PRINCIPAL,
        repository: REPOSITORY,
        manifestDigest: DIGEST,
        manifestMediaType: MEDIA,
        platform: PLATFORM,
        prebuiltIndex: "cc2-index",
      }),
    ).rejects.toMatchObject({ code: "verification", message: MANIFEST_VERIFIER_UNCONFIGURED });
    await expect(
      domain.runtimeRevisions.registerPrebuilt({
        principal: BUILD_PRINCIPAL,
        repository: REPOSITORY,
        manifestDigest: DIGEST,
        manifestMediaType: MEDIA,
        platform: PLATFORM,
        prebuiltIndex: "cc2-index",
      }),
    ).rejects.toBeInstanceOf(RuntimeRevisionServiceError);
    // A build admitted against the disabled capability descriptor hits the
    // disabled backend and fails with the stable reason; no VERIFYING state
    // is ever reached, so the composition caller verifies nothing.
    const record = await domain.runtimeRevisions.requestBuild({
      principal: BUILD_PRINCIPAL,
      requestKey: "cc2-build-neg",
      request: BuildRequestSchema.parse({
        request_id: "req-cc2-neg",
        source: {
          source_id: "source-cc2-neg",
          tenant: TENANT,
          context_ref: "contexts/source-cc2-neg.tar",
          context_hash: `sha256:${"d".repeat(64)}`,
          dockerfile_path: "Dockerfile",
          uploaded_by: "user-a",
        },
        target: null,
        args: {},
        platform: "unconfigured",
        secrets: [],
      }),
    });
    expect(record.state).toBe("FAILED");
    expect(record.error).toBe("build_backend_unconfigured");
    expect(h.store.listRevisions()).toHaveLength(0);
    h.cp.store.close();
  });
});

// ---------------------------------------------------------------------------
// Environment-loop fixtures (full harness composition; the application
// gateway drives create/execute, the registry is polled like the real agent).
// ---------------------------------------------------------------------------

const ENV_TENANT = "tenant-env-cc2";
const ENV_REVISION_ID = "runtime-cc2-env";
const AGENT_ID = "agent-cc2";
const ENV_NODE_ID = "node-cc2";
const ENV_EPOCH = 3;
const INCARNATION = "inc-cc2-1";
const ASSERTION_SECRET = "cc2-assertion-secret-value";

const ENV_CAPABILITY = EnvironmentAgentCapabilitySchema.parse({
  capability_id: "cap-cc2",
  protocol: "runx-environment",
  protocol_version: "1",
  // The gateway create path pins the frozen workspace contract version.
  workspace_contract_version: "0.4.0-workspace-r1",
  checkpoint_contract_version: "0.4.0-chk001-r1",
  tuples: [{ platform: "linux/amd64", network_enforcer: "n001-netns-nft", oci_runtime: "net001-gated-oci" }],
});

const ENV_GATE = {
  resolverIps: ["10.0.0.2"],
  proxyEndpoints: [],
  internalCidrs: ["10.0.0.0/8"],
  metadataEndpoints: [],
  enforcerId: "cc2-enforcer",
  enforcerRevision: "cc2-r1",
  heartbeatTimeoutMs: 3000,
};

const ENV_TOKEN = { agent_id: AGENT_ID, lease_id: ENV_NODE_ID, epoch: ENV_EPOCH };

function envPrincipal(): TrustedRuntimePrincipal {
  return { tenant: ENV_TENANT, isAdmin: false };
}

function envRevision() {
  return RuntimeRevisionRecordSchema.parse({
    contract_version: RUNTIME_REVISION_CONTRACT_VERSION,
    revision_id: ENV_REVISION_ID,
    tenant: ENV_TENANT,
    visibility: "tenant",
    source_kind: "prebuilt",
    source_id: null,
    build_id: null,
    prebuilt_index: `registry.example.test/cc2@${DIGEST}`,
    platform: "linux/amd64",
    repository: REPOSITORY,
    manifest_digest: DIGEST,
    manifest_media_type: MEDIA,
    config_image_id: null,
    requirements: { kernel_min: null, libc: null },
    provenance_ref: null,
    evidence_ref: "verify/cc2-env.txt",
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
    nonce: `nonce-cc2-${Math.random()}`,
    operation_key: input.operationKey,
  };
  return ApplicationInvokeEnvelopeSchema.parse({
    assertion: { key_id: "application-assertion-v1", payload, proof: applicationAssertionProof(ASSERTION_SECRET, payload) },
    principal: { tenant: ENV_TENANT, role: input.role ?? "operator" },
    request: { method, path: input.path, ...(input.body != null ? { body: input.body } : {}) },
  });
}

interface EnvFixture {
  harness: ReturnType<typeof makeHarness>;
  envId: string;
}

async function envFixture(): Promise<EnvFixture> {
  const h = makeHarness({ principalChannel: { secret: ASSERTION_SECRET }, gate: ENV_GATE });
  h.store.insertPrebuiltReady(envRevision());
  h.pool.registerNode(makeNode({ node_id: ENV_NODE_ID, name: "cc2 node", region: "cn-home" }));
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
    idempotency_key: "cc2-env-create-1",
    revision_id: ENV_REVISION_ID,
    workspace: { root: "/workspace", excluded_metadata: ["uid", "gid", "acl", "xattr", "timestamps", "hard_link_identity", "outside_root", "rootfs", "memory", "process", "foreign_mounts"] },
    compute: { cpu: 1, memory_gib: 2, max_seconds: 600 },
    network: {},
  });
  const outcome = await gateway.handle(signedEnvelope({ path: "/api/v1/environments", body, operationKey: "environment:create" }));
  if (!outcome.ok) throw new Error(`create failed: ${JSON.stringify(outcome.error)}`);
  const envId = h.store.listEnvironments(ENV_TENANT, 10)[0]?.env_id;
  if (envId == null) throw new Error("environment row missing after create");
  return { harness: h, envId };
}

async function agentPoll(h: ReturnType<typeof makeHarness>): Promise<EnvironmentAgentCommand | null> {
  return h.cp.environmentAgents!.poll(
    { agent_id: AGENT_ID, agent_incarnation_id: INCARNATION, capability: ENV_CAPABILITY },
    ENV_TOKEN,
  );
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
      materialization_id: "image-cc2",
      actual_digest: command.revision.manifest_digest,
      workspace_instance: "workspace-cc2",
      capability_id: ENV_CAPABILITY.capability_id,
      enforcer_id: command.enforcer_id,
    },
  });
}

function executeResult(command: Extract<EnvironmentAgentCommand, { command_kind: "execute" }>): EnvironmentAgentResult {
  return EnvironmentAgentResultSchema.parse({
    command_kind: "execute",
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
    outcome: { exit_code: 0, stdout_ref: "cc2/out", stderr_ref: "cc2/err" },
  });
}

describe("Composition-Completion-2 — environment command loop callers (§3c AC-CC2-2)", () => {
  it("CC2-ENV-loop: create → prepare (command non-null) → READY → execute (command non-null) → COMPLETED through the polling agent", async () => {
    const { harness: h, envId } = await envFixture();
    expect(h.store.getEnvironment(envId)?.state).toBe("CREATING");

    // The INT001 defect oracle: the real polling agent now receives a
    // NON-NULL prepare command (the ENV003 intent was queued by the
    // composition caller at create admission).
    const prepareCommand = await agentPoll(h);
    expect(prepareCommand?.command_kind).toBe("prepare");
    if (prepareCommand?.command_kind !== "prepare") throw new Error("prepare command missing");
    expect(prepareCommand.agent_incarnation_id).toBe(INCARNATION);
    const prepareAck = h.cp.environmentAgents!.handleResult(prepareResult(prepareCommand), ENV_TOKEN);
    expect(prepareAck.disposition).toBe("accepted");

    const ready = h.store.getEnvironment(envId);
    expect(ready?.state).toBe("READY");
    expect(ready?.current_owner_id).not.toBeNull();

    // The execute leg: the gateway claim dispatches queueExecute; the agent
    // receives a NON-NULL execute command.
    const body = JSON.stringify({
      api_version: "0.4.0-api001-r1",
      env_id: envId,
      idempotency_key: "cc2-env-execute-1",
      expected_generation: ready?.generation,
      expected_state_version: ready?.state_version,
      spec: { command: ["sh", "-c", "printf cc2"], timeout_seconds: 60, side_effects: "none", env: {} },
    });
    const outcome = await h.cp.environmentDomain!.applicationGateway.handle(
      signedEnvelope({ path: `/api/v1/environments/${envId}/execute`, body, operationKey: "environment:execute" }),
    );
    expect(outcome.ok).toBe(true);

    const executeCommand = await agentPoll(h);
    expect(executeCommand?.command_kind).toBe("execute");
    if (executeCommand?.command_kind !== "execute") throw new Error("execute command missing");
    expect(executeCommand.agent_incarnation_id).toBe(INCARNATION);
    const executeAck = h.cp.environmentAgents!.handleResult(executeResult(executeCommand), ENV_TOKEN);
    expect(executeAck.disposition).toBe("accepted");

    const operation = h.store.getEnvironmentOperation(executeCommand.op_id);
    expect(operation?.phase).toBe("COMPLETED");
    expect(h.store.getEnvironment(envId)?.state).toBe("READY");
    h.cp.store.close();
  });

  it("CC2-ENV-neg-no-authority: a non-owning agent polls ⇒ the exact existing typed refusal (command null); the intent stays queued for the owner", async () => {
    const { harness: h } = await envFixture();
    const registry = h.cp.environmentAgents!;
    // An agent that does not own the live fixed-pool allocation: the registry
    // refuses delivery (the exact pre-#225 wire surface: {"command":null}).
    const foreign = await registry.poll(
      { agent_id: "agent-foreign", agent_incarnation_id: "inc-foreign", capability: ENV_CAPABILITY },
      { agent_id: "agent-foreign", lease_id: "lease-foreign", epoch: 1 },
    );
    expect(foreign).toBeNull();
    // The owner still receives the command afterward.
    const owner = await agentPoll(h);
    expect(owner?.command_kind).toBe("prepare");
    h.cp.store.close();
  });

  it("CC2-ENV-neg-wrong-incarnation: a wrong-incarnation result ⇒ the exact stale refusal with zero state regression", async () => {
    const { harness: h, envId } = await envFixture();
    const registry = h.cp.environmentAgents!;
    const prepareCommand = await agentPoll(h);
    if (prepareCommand?.command_kind !== "prepare") throw new Error("prepare command missing");
    // A result claiming a DIFFERENT incarnation is the exact stale refusal.
    const forged = prepareResult(prepareCommand);
    forged.agent_incarnation_id = "inc-cc2-wrong";
    const ack = registry.handleResult(forged, ENV_TOKEN);
    expect(ack.disposition).toBe("stale");
    expect(ack.reason).toBe("full Environment result fence mismatch");
    // Zero state regression: the environment stays CREATING and the owner can
    // still submit the truthful result.
    expect(h.store.getEnvironment(envId)?.state).toBe("CREATING");
    const truthful = registry.handleResult(prepareResult(prepareCommand), ENV_TOKEN);
    expect(truthful.disposition).toBe("accepted");
    expect(h.store.getEnvironment(envId)?.state).toBe("READY");
    h.cp.store.close();
  });

  it("CC2-ENV-neg-replay: a create replay never re-dispatches (MUST_NOT_REPLAY_EFFECT)", async () => {
    const h = makeHarness({ principalChannel: { secret: ASSERTION_SECRET }, gate: ENV_GATE });
    h.store.insertPrebuiltReady(envRevision());
    h.pool.registerNode(makeNode({ node_id: ENV_NODE_ID, name: "cc2 node", region: "cn-home" }));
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
      idempotency_key: "cc2-env-replay",
      revision_id: ENV_REVISION_ID,
      workspace: { root: "/workspace", excluded_metadata: ["uid", "gid", "acl", "xattr", "timestamps", "hard_link_identity", "outside_root", "rootfs", "memory", "process", "foreign_mounts"] },
      compute: { cpu: 1, memory_gib: 2, max_seconds: 600 },
      network: {},
    });
    const first = await gateway.handle(signedEnvelope({ path: "/api/v1/environments", body, operationKey: "environment:create" }));
    expect(first.ok).toBe(true);
    // Deliver + complete the prepare so the CREATE op is terminal.
    const command = await agentPoll(h);
    if (command?.command_kind !== "prepare") throw new Error("prepare command missing");
    h.cp.environmentAgents!.handleResult(prepareResult(command), ENV_TOKEN);
    // The same idempotency key replays the durable operation; the replay
    // carries no writer token and must not dispatch any new intent — the
    // following agent poll has nothing pending.
    const replay = await gateway.handle(signedEnvelope({ path: "/api/v1/environments", body, operationKey: "environment:create" }));
    expect(replay.ok).toBe(true);
    const after = await agentPoll(h);
    expect(after).toBeNull();
    h.cp.store.close();
  });
});
