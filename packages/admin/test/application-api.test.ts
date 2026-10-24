/**
 * API002 authenticated Application API — admin-side route oracles
 * (dispatch v0.4-API002-B1, #127).
 *
 * Every test names its bound TEST_MATRIX oracle ID. The stack is a real
 * two-process topology even in this suite: the control-plane application
 * gateway listens on a real loopback HTTP port and the admin service reaches
 * it with the real transport (fetch). API002-P4 records the dedicated
 * operator-session + machine-Bearer run with process identities.
 *
 * Test-only cross-package fixture wiring (relative imports into the
 * control-plane sources) implements the bound fixture note "in-process admin
 * Fastify app + CP services over real service instances" without any package
 * manifest change (S5/WIR001 stays untouched).
 *
 * Oracles here: API002-P1 (operator lifecycle), P2 (machine Bearer
 * equivalence), P3 (cross-tenant selection denied pre-sign, S01 #275),
 * N1 (viewer read-only),
 * N3 (machine scope ceiling), N4 (forged scope inputs), N6 (fail-closed
 * configuration), N7 (CSRF), N8 (error safety), F2 (idempotency), F3
 * (legacy regression) and the route-level DC/MN narrowings.
 */
import { rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";
import type { FastifyInstance } from "fastify";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  ApplicationEnvironmentListResponseSchema,
  ApplicationOperationPollResponseSchema,
  ComputeRequirementSchema,
  ManifestDigestSchema,
  ManifestMediaTypeSchema,
  NetworkSpecSchema,
  RUNTIME_REVISION_CONTRACT_VERSION,
  RuntimeOwnerSchema,
  RuntimeRevisionRecordSchema,
  sha256Hex,
} from "@ecf/contracts";
import type { BuildBackendCapability, BuildRequest, RuntimeOwner, RuntimeRevisionRecord } from "@ecf/contracts";
import { createAdminServer } from "../src/server.ts";
import type { AdminServerConfig } from "../src/server.ts";
import { APPLICATION_ASSERTION_KEY_ID, resolveApplicationPrincipal } from "../src/application-api.ts";
import type { ApplicationAuthContext } from "../src/application-api.ts";
import { AllocationManager } from "../../control-plane/src/allocation.ts";
import type { EnvironmentAcquireInput, EnvironmentAcquireResult, EnvironmentReleaseInput, EnvironmentReleaseResult } from "../../control-plane/src/allocation.ts";
import { CheckpointSaveService } from "../../control-plane/src/checkpoint-save.ts";
import {
  createApplicationGateway,
  createHmacApplicationAssertionVerifier,
  registerApplicationRoutes,
} from "../../control-plane/src/application-gateway.ts";
import { EnvironmentAgentRegistry } from "../../control-plane/src/environment-agent-registry.ts";
import { EnvironmentService } from "../../control-plane/src/environments.ts";
import { ReleaseOrchestrationService } from "../../control-plane/src/release-orchestration.ts";
import { ResumeOrchestrationService } from "../../control-plane/src/resume-orchestration.ts";
import { RuntimeRevisionService } from "../../control-plane/src/runtime-revisions.ts";
import type { RuntimeManifestVerificationInput, RuntimeManifestVerificationResult, RuntimeManifestVerifier } from "../../control-plane/src/runtime-revisions.ts";
import { SqliteStore } from "../../control-plane/src/store/sqlite.ts";

const TENANT_A = "tenant-alpha";
const TENANT_B = "tenant-beta";
const SECRET = "api002-admin-suite-shared-secret-0123456789abcdef";
const BOOTSTRAP_PW = "bootstrap-pw-api002-123";
const INC = "agent-inc-api002-worker";
/** Deployment gate fixture (resume-orchestration.test.ts GATE shape). */
const GATE = {
  resolverIps: ["10.0.0.2"],
  proxyEndpoints: [],
  internalCidrs: ["10.0.0.0/8"],
  metadataEndpoints: [],
  enforcerId: "env003-enforcer",
  enforcerRevision: "n001-r1",
  heartbeatTimeoutMs: 3000,
};
const API_VERSION = "0.4.0-api001-r1";
const DIGEST = ManifestDigestSchema.parse(`sha256:${"d".repeat(64)}`);
const MEDIA = ManifestMediaTypeSchema.parse("application/vnd.oci.image.manifest.v1+json");
const CAPABILITY: BuildBackendCapability = {
  backend_id: "buildkit-admin-test",
  backend_version: "0.26.0",
  frontend: "dockerfile.v1",
  secret_references: true,
  supported_platforms: ["linux/amd64"],
};

let seq = 0;
function nextId(prefix: string): string {
  seq += 1;
  return `${prefix}-${seq.toString(36).padStart(4, "0")}`;
}

// ---------------------------------------------------------------------------
// CP-side fakes (copies of the control-plane harness seams; test-only).
// ---------------------------------------------------------------------------

class FakeAllocator {
  private readonly store: SqliteStore;
  constructor(store: SqliteStore) {
    this.store = store;
  }
  async acquireEnvironment(input: EnvironmentAcquireInput): Promise<EnvironmentAcquireResult> {
    const allocationId = `pool-${input.consumer.owner_id}`;
    this.store.claimAllocationIntent({
      allocation_id: allocationId,
      consumer_kind: "environment",
      consumer_id: input.consumer.env_id,
      generation: input.consumer.generation,
      owner_id: input.consumer.owner_id,
      acquire_effect_key: input.effectKey,
      input_hash: `sha256:${"2".repeat(64)}`,
      resource_kind: "fixed_pool",
      node_id: "node-api002-1",
      cpu: input.requirement.cpu,
      memory_gib: input.requirement.memory_gib,
      lease_id: null,
      lease_epoch: null,
      state: "live",
      release_effect_key: null,
      release_outcome: null,
      last_error: null,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    });
    const record = this.store.getAllocation(allocationId);
    if (record == null) throw new Error("fixture allocation missing after claim");
    return { status: "allocated", allocation: record };
  }
  async releaseEnvironment(input: EnvironmentReleaseInput): Promise<EnvironmentReleaseResult> {
    const record = this.store.getAllocation(input.allocationId);
    if (record == null) throw new Error("fixture allocation missing for release");
    const updated = this.store.updateAllocation(
      input.allocationId,
      { state: "released", release_effect_key: input.effectKey, release_outcome: "RELEASED" },
      new Date().toISOString(),
    );
    if (updated == null) throw new Error("fixture allocation missing after release");
    return { status: "RELEASED", allocation: updated };
  }
}

class MapStorage {
  readonly scheme = "oss" as const;
  readonly objects = new Map<string, Uint8Array>();
  signCalls = 0;
  async put(key: string, data: Uint8Array): Promise<{ size_bytes: number }> {
    this.objects.set(key, data);
    return { size_bytes: data.byteLength };
  }
  async getBytes(key: string): Promise<Uint8Array | undefined> {
    return this.objects.get(key);
  }
  async head(): Promise<undefined> {
    return undefined;
  }
  async delete(key: string): Promise<void> {
    this.objects.delete(key);
  }
  async list(): Promise<string[]> {
    return [...this.objects.keys()];
  }
  async getSignedUrl(key: string, _ttlSeconds: number, _mode: "read" | "write"): Promise<string | undefined> {
    this.signCalls += 1;
    return `https://oss.example.test/api002/${encodeURIComponent(key)}?signature=SUITEFAKE&expires=300`;
  }
}

const fakeVerifier: RuntimeManifestVerifier = {
  verify(_input: RuntimeManifestVerificationInput): RuntimeManifestVerificationResult {
    return {
      verified: true,
      repository: "registry.example.test/runx/runtime",
      manifest_digest: DIGEST,
      manifest_media_type: MEDIA,
      platform: "linux/amd64",
      evidence_ref: "evidence/api002-verify.json",
    };
  },
};

class FakeBuildBackend {
  async execute(request: BuildRequest, _capability: BuildBackendCapability): Promise<unknown> {
    return {
      kind: "SUCCEEDED_PUBLISHED",
      repository: "registry.example.test/runx/runtime",
      manifest_digest: DIGEST,
      manifest_media_type: MEDIA,
      platform: request.platform,
      input_fingerprint: `sha256:${request.source.context_hash}`,
      provenance_ref: "evidence/api002-provenance.json",
      log_ref: "evidence/api002-build.log",
    };
  }
}

interface Stack {
  admin: FastifyInstance;
  adminStore: ReturnType<typeof createAdminServer>["store"];
  cpApp: FastifyInstance;
  cpStore: SqliteStore;
  environments: EnvironmentService;
  checkpointSave: CheckpointSaveService;
  revisions: RuntimeRevisionService;
  storage: MapStorage;
  gatewayCalls: Map<string, number>;
  cpUrl: string;
  owners: Map<string, RuntimeOwner>;
  close: () => Promise<void>;
}

function makeRevision(tenant: string): RuntimeRevisionRecord {
  seq += 1;
  return RuntimeRevisionRecordSchema.parse({
    contract_version: RUNTIME_REVISION_CONTRACT_VERSION,
    revision_id: `rev-api002-${seq}`,
    tenant,
    source_kind: "prebuilt",
    prebuilt_index: `index-${tenant}`,
    platform: "linux/amd64",
    repository: "registry.example.test/runx/runtime",
    manifest_digest: DIGEST,
    manifest_media_type: MEDIA,
    state: "READY",
    publication: { complete: true, platform_verified: true, verified_at: new Date().toISOString() },
    created_at: new Date().toISOString(),
  });
}

function makeOwner(envId: string, generation: number, ownerId = nextId("own"), allocationId = `pool-${ownerId}`): RuntimeOwner {
  return RuntimeOwnerSchema.parse({
    owner_id: ownerId,
    env_id: envId,
    generation,
    allocation: { kind: "fixed_pool", allocation_id: allocationId },
    node_id: "node-api002-1",
    agent_incarnation_id: INC,
    materialization_id: `mat-${ownerId}`,
    actual_digest: DIGEST,
    workspace_instance: `ws-${ownerId}`,
    capability_id: "env-cap-api002",
    enforcer_id: "enforcer-api002",
    ended_at: null,
  });
}

/** RES002 node seams (resume-orchestration.test.ts pattern). */
function installResumeSeams(registry: EnvironmentAgentRegistry): void {
  registry.registerResumePrepareHandler({ agent_incarnation_id: INC }, async (command) => {
    if (command.command_kind !== "prepare") throw new Error("resume prepare seam requires a prepare command");
    return {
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
        materialization_id: `mat-${command.owner_id}`,
        actual_digest: command.revision.manifest_digest,
        workspace_instance: `ws-${command.owner_id}`,
        capability_id: "env-cap-api002",
        enforcer_id: command.enforcer_id,
      },
    };
  });
  registry.registerCheckpointRestoreInstallHandler({ agent_incarnation_id: INC }, async (command) => {
    return { status: "INSTALLED", checkpoint_id: command.checkpoint_id, target_root: `/wksp/restored-${command.owner_id}` };
  });
}

/**
 * Build the full two-process stack: CP application gateway on a real loopback
 * listener + admin Fastify app pointed at it with the shared assertion secret.
 */
async function buildStack(options: { secret?: string } = {}): Promise<Stack> {
  const cpStore = new SqliteStore(":memory:");
  const backend = new FakeBuildBackend();
  const revisions = new RuntimeRevisionService({ store: cpStore, backend, capability: CAPABILITY, verifier: fakeVerifier });
  const allocator = new FakeAllocator(cpStore) as unknown as AllocationManager;
  const environments = new EnvironmentService({ store: cpStore, revisions, allocations: allocator });
  const registry = new EnvironmentAgentRegistry({ store: cpStore, environments, gate: GATE });
  const release = new ReleaseOrchestrationService({ store: cpStore, registry, environments, allocator });
  const checkpointSave = new CheckpointSaveService({ store: cpStore, registry });
  const resume = new ResumeOrchestrationService({ store: cpStore, registry, environments, allocator });
  installResumeSeams(registry);
  // RES001 release-internal capture seam: the scripted node returns CAPTURED.
  registry.registerReleaseCheckpointCaptureHandler(async (command) => {
    const archiveSha = sha256Hex(`archive:${command.command_id}`);
    const manifestSha = sha256Hex(`manifest:${command.command_id}`);
    return {
      disposition: "CAPTURED",
      checkpoint_id: command.checkpoint_id,
      manifest_identity_sha256: manifestSha,
      entry_count: 2,
      archive: { sha256: archiveSha, size_bytes: 128 },
      manifest_object: { sha256: manifestSha, size_bytes: 64 },
      archive_object_ref: { storage_key: `${command.storage.op_prefix}archive.pax` },
      manifest_object_ref: { storage_key: `${command.storage.op_prefix}manifest.json` },
      backing: {
        object_present: true,
        put_completed: true,
        readback_completed: true,
        expected_archive_sha256: archiveSha,
        observed_archive_sha256: archiveSha,
        expected_archive_size_bytes: 128,
        observed_archive_size_bytes: 128,
        expected_manifest_sha256: manifestSha,
        observed_manifest_sha256: manifestSha,
        expected_manifest_size_bytes: 64,
        observed_manifest_size_bytes: 64,
      },
    };
  });
  const storage = new MapStorage();
  const owners = new Map<string, RuntimeOwner>();
  const gateway = createApplicationGateway({
    verifier: options.secret == null ? undefined : createHmacApplicationAssertionVerifier({ secret: options.secret }),
    store: cpStore,
    environments,
    revisions,
    release,
    checkpointSave,
    resume,
    resumeWorker: () => ({ agent_incarnation_id: INC }),
    ownerProjection: (input) => owners.get(`${input.env_id}:${input.owner_id}`),
    storage,
    buildCapability: CAPABILITY,
  });
  const gatewayCalls = new Map<string, number>();
  const countedGateway = new Proxy(gateway, {
    get(target, property, receiver) {
      if (property === "handle") {
        return async (envelope: unknown) => {
          gatewayCalls.set("handle", (gatewayCalls.get("handle") ?? 0) + 1);
          return target.handle(envelope);
        };
      }
      return Reflect.get(target, property, receiver);
    },
  });
  const cpApp = Fastify({ logger: false });
  registerApplicationRoutes(cpApp, countedGateway);
  await cpApp.listen({ host: "127.0.0.1", port: 0 });
  const address = cpApp.server.address() as AddressInfo;
  const cpUrl = `http://127.0.0.1:${address.port}`;

  const config: Record<string, unknown> = {
    dbPath: ":memory:",
    controlPlaneUrl: cpUrl,
    bootstrapPassword: BOOTSTRAP_PW,
  };
  if (options.secret !== undefined) config.applicationAssertionSecret = options.secret;
  const admin = createAdminServer(config as AdminServerConfig);
  return {
    admin: admin.app,
    adminStore: admin.store,
    cpApp,
    cpStore,
    environments,
    checkpointSave,
    revisions,
    storage,
    gatewayCalls,
    cpUrl,
    owners,
    close: async () => {
      await cpApp.close();
      admin.store.close();
      await admin.app.close();
      cpStore.close();
    },
  };
}

// Session helper: create the per-session token + CSRF directly through the
// AdminStore (the same machinery the /login route uses; some role-gated pages
// are not renderable for every role under test).
function sessionFor(stack: Stack, username: string): { cookie: string; csrf: string } {
  const user = stack.adminStore.findUser(username);
  if (user == null) throw new Error(`fixture user ${username} missing`);
  const session = stack.adminStore.createSession(user.id);
  return { cookie: `ecf_session=${encodeURIComponent(session.token)}`, csrf: session.csrf };
}

interface Actor {
  session?: { cookie: string; csrf: string };
  bearer?: string;
}

async function injectJson(
  stack: Stack,
  actor: Actor,
  method: "GET" | "POST",
  url: string,
  payload?: Record<string, unknown>,
  extraHeaders: Record<string, string> = {},
): Promise<{ statusCode: number; body: string; json: () => any }> {
  const headers: Record<string, string> = { ...extraHeaders };
  if (actor.bearer != null) headers.authorization = `Bearer ${actor.bearer}`;
  if (actor.session != null) headers.cookie = actor.session.cookie;
  const finalPayload =
    actor.session != null && method === "POST"
      ? { ...(payload ?? {}), _csrf: actor.session.csrf }
      : payload;
  const response = await stack.admin.inject({
    method,
    url,
    payload: finalPayload == null ? undefined : JSON.stringify(finalPayload),
    headers: { ...headers, "content-type": "application/json" },
  });
  return { statusCode: response.statusCode, body: response.body, json: () => response.json() };
}

async function seedReadyEnvironmentViaApi(
  stack: Stack,
  actor: Actor,
  tenant: string,
  keyPrefix: string,
): Promise<{ envId: string; opId: string; owner: RuntimeOwner; revisionId: string; allocationId: string }> {
  const revision = makeRevision(tenant);
  stack.cpStore.insertPrebuiltReady(revision);
  const created = await injectJson(stack, actor, "POST", "/api/v1/environments", {
    api_version: API_VERSION,
    idempotency_key: `${keyPrefix}-create`,
    revision_id: revision.revision_id,
    workspace: {
      root: "/workspace",
      excluded_metadata: ["uid", "gid", "acl", "xattr", "timestamps", "hard_link_identity", "outside_root", "rootfs", "memory", "process", "foreign_mounts"],
    },
    compute: { cpu: 1, memory_gib: 2, max_seconds: 600 },
    network: {},
  });
  expect(created.statusCode, JSON.stringify(created.json())).toBe(200);
  const createdBody = created.json() as { operation: { op_id: string; env_id: string } };
  const envId = createdBody.operation.env_id;
  const opId = createdBody.operation.op_id;
  // The service-internal CREATE owner is the one the live allocation row
  // carries; the fixture owner must mirror the durable authority exactly.
  const live = stack.cpStore.findLiveAllocation("environment", envId, 1);
  if (live == null) throw new Error("fixture live allocation missing after create");
  const owner = makeOwner(envId, 1, live.owner_id, live.allocation_id);
  const allocationId = live.allocation_id;
  stack.owners.set(`${envId}:${owner.owner_id}`, owner);
  const opToken = stack.cpStore.getEnvironmentOperationToken(opId);
  if (opToken == null) throw new Error("fixture op token missing");
  const environment = stack.cpStore.getEnvironment(envId);
  if (environment == null) throw new Error("fixture environment missing");
  const ready = stack.environments.commitReady(
    { tenant, isAdmin: false },
    { envId, opId, operationToken: opToken, generation: 1, ownerId: null, stateVersion: environment.state_version },
    {
      owner,
      revisionId: revision.revision_id,
      actualDigest: DIGEST,
      rootMaterialized: true,
      enforcerReady: true,
    },
  );
  if (ready.state !== "READY") throw new Error(`fixture environment did not become READY: ${ready.state}`);
  return { envId, opId, owner, revisionId: revision.revision_id, allocationId };
}

const WORKSPACE = {
  root: "/workspace" as const,
  excluded_metadata: ["uid", "gid", "acl", "xattr", "timestamps", "hard_link_identity", "outside_root", "rootfs", "memory", "process", "foreign_mounts"] as string[],
};

function createBodyFor(stack: Stack, key: string): Record<string, unknown> {
  const revision = makeRevision(TENANT_A);
  stack.cpStore.insertPrebuiltReady(revision);
  return {
    api_version: API_VERSION,
    idempotency_key: key,
    revision_id: revision.revision_id,
    workspace: WORKSPACE,
    compute: { cpu: 1, memory_gib: 2, max_seconds: 600 },
    network: {},
  };
}

// ---------------------------------------------------------------------------
// Suite.
// ---------------------------------------------------------------------------

let stack: Stack;
let operator: Actor;
let viewer: Actor;
let adminActor: Actor;
let operatorToken: string;
let viewerToken: string;
let envA: Awaited<ReturnType<typeof seedReadyEnvironmentViaApi>>;

beforeAll(async () => {
  stack = await buildStack({ secret: SECRET });
  stack.adminStore.createUser("operator-a", "operator-pw-api002", "operator", TENANT_A);
  stack.adminStore.createUser("viewer-a", "viewer-pw-api002", "viewer", TENANT_A);
  operator = { session: sessionFor(stack, "operator-a") };
  viewer = { session: sessionFor(stack, "viewer-a") };
  adminActor = { session: sessionFor(stack, "admin") };
  operatorToken = stack.adminStore.createApiToken("ci-bot", "operator", TENANT_A).token;
  viewerToken = stack.adminStore.createApiToken("ci-readonly", "viewer", TENANT_A).token;
  envA = await seedReadyEnvironmentViaApi(stack, operator, TENANT_A, "enva");
});

afterAll(async () => {
  await stack.close();
  rmSync(join(tmpdir(), "api002-admin-unused"), { recursive: true, force: true });
});

// -- API002-P1 ---------------------------------------------------------------

describe("API002-P1 operator_lifecycle", () => {
  it("drives create → poll → execute → history/logs → save terminal via polling → checkpoint truth → release terminal via polling → resume from current → delete tombstone hidden", async () => {
    // 1. create — pollable durable op, never optimistic success
    const created = await injectJson(stack, operator, "POST", "/api/v1/environments", createBodyFor(stack, "p1-create"));
    expect(created.statusCode, JSON.stringify(created.json())).toBe(200);
    const accepted = created.json() as { operation: { op_id: string; env_id: string; phase: string; kind: string }; outcome: { state: string; terminal: boolean } };
    expect(accepted.operation.kind).toBe("CREATE");
    expect(accepted.operation.phase).toBe("ADMITTED");
    expect(accepted.outcome.terminal).toBe(false);

    // 2. poll the create op of the seeded READY environment (truthful projection)
    const poll = await injectJson(stack, operator, "GET", `/api/v1/environments/${envA.envId}/operations/${envA.opId}`);
    expect(poll.statusCode).toBe(200);
    const pollBody = ApplicationOperationPollResponseSchema.parse(poll.json());

    // 3. detail shows the READY environment with owner + allocation + absent checkpoint
    const detail = await injectJson(stack, operator, "GET", `/api/v1/environments/${envA.envId}`);
    expect(detail.statusCode).toBe(200);
    const detailBody = detail.json() as {
      environment: {
        environment: { state: string; state_version: number };
        allocation: { allocated: boolean };
        checkpoint: { status: string };
        owner: { owner_id: string } | null;
      };
    };
    expect(detailBody.environment.environment.state).toBe("READY");
    expect(detailBody.environment.allocation.allocated).toBe(true);
    expect(detailBody.environment.owner?.owner_id).toBe(envA.owner.owner_id);
    expect(detailBody.environment.checkpoint.status).toBe("absent");

    // 4. execute (admission only; ENV003 agent machinery drives the result)
    const execute = await injectJson(stack, operator, "POST", `/api/v1/environments/${envA.envId}/execute`, {
      api_version: API_VERSION,
      env_id: envA.envId,
      idempotency_key: "p1-execute",
      expected_generation: 1,
      expected_state_version: detailBody.environment.environment.state_version,
      spec: { command: ["echo", "hi"], timeout_seconds: 60 },
    });
    expect(execute.statusCode).toBe(200);
    const executed = execute.json() as { operation: { op_id: string; kind: string } };
    expect(executed.operation.kind).toBe("EXECUTE");

    // drive the execution through the ENV003 service surface (agent-side)
    const executeToken = stack.cpStore.getEnvironmentOperationToken(executed.operation.op_id);
    if (executeToken == null) throw new Error("fixture execute token missing");
    const envAfterExecute = stack.cpStore.getEnvironment(envA.envId);
    if (envAfterExecute == null) throw new Error("fixture environment missing");
    const fence = {
      envId: envA.envId,
      opId: executed.operation.op_id,
      operationToken: executeToken,
      generation: 1,
      ownerId: envA.owner.owner_id,
      stateVersion: envAfterExecute.state_version,
    };
    const execution = stack.environments.admitExecution({ tenant: TENANT_A, isAdmin: false }, fence, {
      agentIncarnationId: INC,
      spec: { command: ["echo", "hi"], timeout_seconds: 60, side_effects: "none", env: {} },
    });
    stack.environments.recordExecutionOutcome({ tenant: TENANT_A, isAdmin: false }, fence, execution.execution_id, {
      status: "TERMINAL",
      stdoutRef: "evidence/api002-stdout.log",
      stderrRef: "evidence/api002-stderr.log",
      result: { exitCode: 0 },
    });
    await stack.storage.put("evidence/api002-stdout.log", new TextEncoder().encode("hello from api002\n"));
    stack.environments.completeOperation({ tenant: TENANT_A, isAdmin: false }, fence, "COMPLETED", { executionId: execution.execution_id });

    // 5. history + result + logs are visible to the tenant principal
    const history = await injectJson(stack, operator, "GET", `/api/v1/environments/${envA.envId}/executions`);
    expect(history.statusCode).toBe(200);
    const historyBody = history.json() as { executions: { execution_id: string; status: string }[] };
    expect(historyBody.executions.length).toBe(1);
    expect(historyBody.executions[0]?.status).toBe("TERMINAL");
    const result = await injectJson(stack, operator, "GET", `/api/v1/environments/${envA.envId}/executions/${execution.execution_id}`);
    expect(result.statusCode).toBe(200);
    const resultBody = result.json() as { outcome: { state: string; terminal: boolean } };
    expect(resultBody.outcome.state).toBe("succeeded");
    expect(resultBody.outcome.terminal).toBe(true);
    const logs = await injectJson(stack, operator, "GET", `/api/v1/environments/${envA.envId}/executions/${execution.execution_id}/logs`);
    expect(logs.statusCode).toBe(200);
    const logsBody = logs.json() as { entries: { stream: string; text: string }[] };
    expect(logsBody.entries.some((entry) => entry.text.includes("hello from api002"))).toBe(true);

    // 6. save — accepted nonterminal; a later capture failure is observed via
    // polling, never assumed (save_terminal_observed_not_assumed)
    const save = await injectJson(stack, operator, "POST", `/api/v1/environments/${envA.envId}/save`, {
      api_version: API_VERSION,
      action: "save",
      env_id: envA.envId,
      idempotency_key: "p1-save",
      expected_generation: 1,
      expected_state_version: stack.cpStore.getEnvironment(envA.envId)?.state_version ?? 0,
    });
    expect(save.statusCode).toBe(200);
    const saveBody = save.json() as { operation: { op_id: string; phase: string }; outcome: { terminal: boolean } };
    expect(saveBody.outcome.terminal).toBe(false);
    const saveToken = stack.cpStore.getEnvironmentOperationToken(saveBody.operation.op_id);
    if (saveToken == null) throw new Error("fixture save token missing");
    stack.checkpointSave.fail({
      env_id: envA.envId,
      op_id: saveBody.operation.op_id,
      operation_token: saveToken,
      generation: 1,
      state_version: stack.cpStore.getEnvironment(envA.envId)?.state_version ?? 0,
      error_text: "capture failed at the node seam",
    });
    const savePoll = await injectJson(stack, operator, "GET", `/api/v1/environments/${envA.envId}/operations/${saveBody.operation.op_id}`);
    expect(savePoll.statusCode).toBe(200);
    const savePollBody = savePoll.json() as { outcome: { state: string; terminal: boolean; error: { code: string } | null }; environment_state: string };
    expect(savePollBody.outcome.state).toBe("failed");
    expect(savePollBody.outcome.terminal).toBe(true);
    expect(savePollBody.outcome.error?.code).toBe("operation_failure");
    expect(savePollBody.environment_state).toBe("READY");

    // 7. release (save_then_release) — the domain converges in-process; the
    // response reports the durable terminal truth and polling observes the same
    const release = await injectJson(stack, operator, "POST", `/api/v1/environments/${envA.envId}/release`, {
      api_version: API_VERSION,
      action: "save_then_release",
      env_id: envA.envId,
      idempotency_key: "p1-release",
      expected_generation: 1,
      expected_state_version: stack.cpStore.getEnvironment(envA.envId)?.state_version ?? 0,
    });
    expect(release.statusCode).toBe(200);
    const releaseBody = release.json() as { operation: { op_id: string; phase: string }; outcome: { state: string; terminal: boolean }; environment_state: string };
    expect(releaseBody.operation.phase).toBe("COMPLETED");
    expect(releaseBody.outcome.terminal).toBe(true);
    expect(releaseBody.environment_state).toBe("RELEASED");
    const releasePoll = await injectJson(stack, operator, "GET", `/api/v1/environments/${envA.envId}/operations/${releaseBody.operation.op_id}`);
    expect(releasePoll.statusCode).toBe(200);
    expect((releasePoll.json() as { environment_state: string }).environment_state).toBe("RELEASED");

    // 7.5 checkpoint truth after release: current + typed transient evidence access
    const checkpoint = await injectJson(stack, operator, "GET", `/api/v1/environments/${envA.envId}/checkpoint`);
    expect(checkpoint.statusCode).toBe(200);
    expect((checkpoint.json() as { checkpoint: { status: string } }).checkpoint.status).toBe("current");
    const artifact = await injectJson(stack, operator, "GET", `/api/v1/environments/${envA.envId}/checkpoint/artifact`);
    expect(artifact.statusCode).toBe(200);
    const artifactBody = artifact.json() as { durable_ref: string; signed_url: string; expires_at: string };
    expect(artifactBody.signed_url).toMatch(/^https:\/\//);
    expect(artifactBody.durable_ref.startsWith("checkpoint:")).toBe(true);
    expect(artifactBody.durable_ref).not.toMatch(/https?:\/\//);

    // 8. resume from the current checkpoint on the RELEASED environment
    const resume = await injectJson(stack, operator, "POST", `/api/v1/environments/${envA.envId}/resume`, {
      api_version: API_VERSION,
      action: "resume_current",
      env_id: envA.envId,
      idempotency_key: "p1-resume",
      expected_generation: 1,
      expected_state_version: stack.cpStore.getEnvironment(envA.envId)?.state_version ?? 0,
    });
    expect(resume.statusCode, resume.body).toBe(200);
    const resumeBody = resume.json() as { operation: { op_id: string; kind: string; phase: string }; outcome: { state: string; terminal: boolean }; environment_state: string };
    expect(resumeBody.operation.kind, resume.body).toBe("RESUME");
    if (resumeBody.operation.phase !== "COMPLETED") {
      writeFileSync(join(tmpdir(), "api002-resume-dbg.json"), JSON.stringify(resumeBody));
    }
    expect(resumeBody.operation.phase, resume.body).toBe("COMPLETED");
    expect(resumeBody.outcome.terminal).toBe(true);
    expect(resumeBody.environment_state).toBe("READY");

    // 9. delete — tombstone hides the environment from list and polling
    // (resume advanced the generation; read the current authority dynamically)
    const envBeforeDelete = stack.cpStore.getEnvironment(envA.envId);
    if (envBeforeDelete == null) throw new Error("fixture environment missing before delete");
    const del = await injectJson(stack, operator, "POST", `/api/v1/environments/${envA.envId}/delete`, {
      api_version: API_VERSION,
      action: "delete",
      env_id: envA.envId,
      idempotency_key: "p1-delete",
      expected_generation: envBeforeDelete.generation,
      expected_state_version: envBeforeDelete.state_version,
    });
    expect(del.statusCode, del.body).toBe(200);
    const delBody = del.json() as { operation: { op_id: string; phase: string }; outcome: { terminal: boolean } };
    expect(delBody.outcome.terminal).toBe(false);
    const envNow = stack.cpStore.getEnvironment(envA.envId);
    if (envNow == null) throw new Error("fixture environment missing");
    // the resume replaced the allocation: close the CURRENT live allocation
    const liveForDelete = stack.cpStore.findLiveAllocation("environment", envA.envId, envNow.generation);
    if (liveForDelete == null) throw new Error("fixture live allocation missing before delete");
    stack.cpStore.updateAllocation(liveForDelete.allocation_id, { state: "released", release_outcome: "RELEASED" }, new Date().toISOString());
    const deleteToken = stack.cpStore.getEnvironmentOperationToken(delBody.operation.op_id);
    if (deleteToken == null) throw new Error("fixture delete token missing");
    stack.environments.finalizeDelete(
      { tenant: TENANT_A, isAdmin: false },
      {
        envId: envA.envId,
        opId: delBody.operation.op_id,
        operationToken: deleteToken,
        generation: envNow.generation,
        ownerId: envNow.current_owner_id ?? null,
        stateVersion: envNow.state_version,
      },
      { kind: "allocation_released", allocationId: liveForDelete.allocation_id },
      "PENDING",
    );
    const listAfter = await injectJson(stack, operator, "GET", "/api/v1/environments");
    expect(listAfter.statusCode).toBe(200);
    const listBody = ApplicationEnvironmentListResponseSchema.parse(listAfter.json());
    expect(listBody.environments.some((view) => view.environment.env_id === envA.envId)).toBe(false);
    const deletedPoll = await injectJson(stack, operator, "GET", `/api/v1/environments/${envA.envId}/operations/${delBody.operation.op_id}`);
    expect(deletedPoll.statusCode).toBe(404);
    expect((deletedPoll.json() as { error: { code: string } }).error.code).toBe("not_visible");
    void pollBody;
  });
});

// -- API002-P2 ---------------------------------------------------------------

describe("API002-P2 machine_bearer_equivalence", () => {
  it("machine Bearer drives the same lifecycle outcomes with no CSRF challenge (machine_subject_kind_machine, token_role_tenant_inherited)", async () => {
    const bearer: Actor = { bearer: operatorToken };
    const created = await injectJson(stack, bearer, "POST", "/api/v1/environments", createBodyFor(stack, "p2-create"));
    expect(created.statusCode).toBe(200);
    const createdBody = created.json() as { operation: { phase: string }; outcome: { terminal: boolean } };
    expect(createdBody.operation.phase).toBe("ADMITTED");
    expect(createdBody.outcome.terminal).toBe(false);
    const list = await injectJson(stack, bearer, "GET", "/api/v1/environments");
    expect(list.statusCode).toBe(200);
    const listBody = ApplicationEnvironmentListResponseSchema.parse(list.json());
    expect(listBody.environments.length).toBeGreaterThan(0);
    // machine principal resolution inherits role+tenant (PRD §3.2)
    const principal = resolveApplicationPrincipal({
      user: { id: -1, username: "token:ci-bot", role: "operator", tenant: TENANT_A },
      via: "token",
    });
    expect(principal.subject.kind).toBe("machine");
    expect(principal.role).toBe("operator");
    expect(principal.tenant).toBe(TENANT_A);
  });
});

// -- API002-P3 ---------------------------------------------------------------

describe("API002-P3 admin_audited_cross_tenant", () => {
  it("foreign read without selection is not_visible; any cross-tenant selection (even audited) is denied pre-sign with zero CP calls and no audit row", async () => {
    // Seed a tenant-beta environment through the CP services (the tenant-beta
    // principal has no admin user in this suite). The create already makes the
    // live allocation; the fixture owner must mirror the durable authority.
    const revisionB = makeRevision(TENANT_B);
    stack.cpStore.insertPrebuiltReady(revisionB);
    const createdB = await stack.environments.create(
      { tenant: TENANT_B, isAdmin: false },
      revisionB.revision_id,
      { root: "/workspace", contract_version: "0.4.0-workspace-r1" },
      ComputeRequirementSchema.parse({ cpu: 1, memory_gib: 2, max_seconds: 600 }),
      NetworkSpecSchema.parse({}),
      `envb-${nextId("idem")}`,
    );
    const liveB = stack.cpStore.findLiveAllocation("environment", createdB.environment.env_id, 1);
    if (liveB == null) throw new Error("fixture tenant-beta live allocation missing");
    const ownerB = makeOwner(createdB.environment.env_id, 1, liveB.owner_id, liveB.allocation_id);
    stack.owners.set(`${createdB.environment.env_id}:${ownerB.owner_id}`, ownerB);
    const opTokenB = stack.cpStore.getEnvironmentOperationToken(createdB.operation.op_id);
    if (opTokenB == null) throw new Error("fixture tenant-beta op token missing");
    const envBNow = stack.cpStore.getEnvironment(createdB.environment.env_id);
    if (envBNow == null) throw new Error("fixture tenant-beta environment missing");
    const readyB = stack.environments.commitReady(
      { tenant: TENANT_B, isAdmin: false },
      {
        envId: createdB.environment.env_id,
        opId: createdB.operation.op_id,
        operationToken: opTokenB,
        generation: 1,
        ownerId: null,
        stateVersion: envBNow.state_version,
      },
      {
        owner: ownerB,
        revisionId: revisionB.revision_id,
        actualDigest: DIGEST,
        rootMaterialized: true,
        enforcerReady: true,
      },
    );
    if (readyB.state !== "READY") throw new Error(`fixture tenant-beta env not READY: ${readyB.state}`);

    // missing selection => not_visible (indistinguishable from absent)
    const noSelection = await injectJson(stack, adminActor, "GET", `/api/v1/environments/${createdB.environment.env_id}`);
    expect(noSelection.statusCode).toBe(404);
    expect((noSelection.json() as { error: { code: string } }).error.code).toBe("not_visible");

    // selection without a reason => forbidden, no CP call, no audit row
    const auditsBefore = stack.adminStore.listAudit(200).length;
    const callsBefore = stack.gatewayCalls.get("handle") ?? 0;
    const noReason = await injectJson(stack, adminActor, "GET", `/api/v1/environments/${createdB.environment.env_id}?tenant=${TENANT_B}`);
    expect(noReason.statusCode).toBe(403);
    expect((noReason.json() as { error: { code: string } }).error.code).toBe("forbidden");
    expect(stack.adminStore.listAudit(200).length).toBe(auditsBefore);
    expect((stack.gatewayCalls.get("handle") ?? 0) - callsBefore).toBe(0);

    // S01 (#275) pre-sign effective-tenant scope: even WITH an audit reason the
    // cross-tenant selection is denied BEFORE signing — no readable row, no
    // audit row, zero gateway calls (single-tenant deployment; the frozen S0
    // deriveApplicationTenant cross-tenant arm is unreachable from the admin
    // plane).
    const audited = await injectJson(stack, adminActor, "GET", `/api/v1/environments/${createdB.environment.env_id}?tenant=${TENANT_B}&audit_reason=${encodeURIComponent("API002-P3 audited inspection")}`);
    expect(audited.statusCode).toBe(403);
    expect((audited.json() as { error: { code: string } }).error.code).toBe("forbidden");
    expect((stack.gatewayCalls.get("handle") ?? 0) - callsBefore).toBe(0);
    expect(stack.adminStore.listAudit(200).some((entry) => entry.action === "application.cross_tenant")).toBe(false);
    void envBNow;
  });

  it("a same-tenant selection never records an application.cross_tenant row (the tenant marker is only written for a true cross-tenant hit)", async () => {
    const auditsBefore = stack.adminStore.listAudit(200).length;
    // The bootstrap admin's own tenant: an explicit selection of the SAME
    // tenant (frozen deriveApplicationTenant => audit_required false) must not
    // leave a misleading cross-tenant marker in the audit log.
    const ownTenant = await injectJson(stack, adminActor, "GET", `/api/v1/environments?tenant=default&audit_reason=${encodeURIComponent("API002-P3 own-tenant listing")}`);
    expect(ownTenant.statusCode).toBe(200);
    expect(stack.adminStore.listAudit(200).length).toBe(auditsBefore);
    // A plain same-tenant read without any selection: also zero audit rows.
    const plain = await injectJson(stack, adminActor, "GET", "/api/v1/environments");
    expect(plain.statusCode).toBe(200);
    expect(stack.adminStore.listAudit(200).length).toBe(auditsBefore);
  });
});

// -- API002-N1 / N3 / N4 -------------------------------------------------------

describe("API002-N1 viewer_readonly", () => {
  it("denies every mutating route for a viewer session with zero CP domain calls; reads still work (viewer_post_403_forbidden_on_every_mutation)", async () => {
    const mutations: { url: string; body: Record<string, unknown> }[] = [
      { url: "/api/v1/environments", body: createBodyFor(stack, "n1-create") },
      { url: `/api/v1/environments/${envA.envId}/execute`, body: { api_version: API_VERSION, env_id: envA.envId, idempotency_key: "n1-exec", expected_generation: 1, expected_state_version: 0, spec: { command: ["x"], timeout_seconds: 1 } } },
      { url: `/api/v1/environments/${envA.envId}/save`, body: { api_version: API_VERSION, action: "save", env_id: envA.envId, idempotency_key: "n1-save", expected_generation: 1, expected_state_version: 0 } },
      { url: `/api/v1/environments/${envA.envId}/release`, body: { api_version: API_VERSION, action: "save_then_release", env_id: envA.envId, idempotency_key: "n1-release", expected_generation: 1, expected_state_version: 0 } },
      { url: `/api/v1/environments/${envA.envId}/resume`, body: { api_version: API_VERSION, action: "resume_current", env_id: envA.envId, idempotency_key: "n1-resume", expected_generation: 1, expected_state_version: 0 } },
      { url: `/api/v1/environments/${envA.envId}/delete`, body: { api_version: API_VERSION, action: "delete", env_id: envA.envId, idempotency_key: "n1-delete", expected_generation: 1, expected_state_version: 0 } },
      { url: "/api/v1/builds", body: { api_version: API_VERSION, idempotency_key: "n1-build", build: { request_id: "n1-req", source: { source_id: "n1-src", tenant: TENANT_A, context_ref: "contexts/n1.tar", context_hash: "hash-n1", dockerfile_path: "Dockerfile", uploaded_by: "viewer" }, platform: "linux/amd64" } } },
    ];
    const before = stack.gatewayCalls.get("handle") ?? 0;
    for (const mutation of mutations) {
      const response = await injectJson(stack, viewer, "POST", mutation.url, mutation.body);
      expect(response.statusCode, mutation.url).toBe(403);
    }
    expect((stack.gatewayCalls.get("handle") ?? 0) - before).toBe(0);
    const read = await injectJson(stack, viewer, "GET", "/api/v1/environments");
    expect(read.statusCode).toBe(200);
  });

  it("denies a viewer machine token on mutations too (route-level DC-K3-viewer-mutation-matrix)", async () => {
    const viewerBearer: Actor = { bearer: viewerToken };
    const response = await injectJson(stack, viewerBearer, "POST", "/api/v1/environments", createBodyFor(stack, "n1-viewer-token"));
    expect(response.statusCode).toBe(403);
  });
});

describe("API002-N3 machine_scope_ceiling", () => {
  it("an operator token cannot widen tenant or act beyond its stored role+tenant", async () => {
    const bearer: Actor = { bearer: operatorToken };
    const foreign = await injectJson(stack, bearer, "GET", "/api/v1/environments");
    expect(foreign.statusCode).toBe(200);
    const listBody = ApplicationEnvironmentListResponseSchema.parse(foreign.json());
    for (const view of listBody.environments) {
      expect(view.environment.tenant).toBe(TENANT_A);
    }
    // unknown token => 401
    const unknown = await injectJson(stack, { bearer: "ecf-unknown-token" }, "GET", "/api/v1/environments");
    expect(unknown.statusCode).toBe(401);
  });
});

describe("API002-N4 forged_scope_inputs", () => {
  it("ignores X-Tenant / X-Role headers; effective tenant stays the principal tenant (headers_never_read_by_api002_code)", async () => {
    const response = await injectJson(stack, operator, "GET", "/api/v1/environments", undefined, {
      "x-tenant": TENANT_B,
      "x-role": "admin",
    });
    expect(response.statusCode).toBe(200);
    const listBody = ApplicationEnvironmentListResponseSchema.parse(response.json());
    for (const view of listBody.environments) {
      expect(view.environment.tenant).toBe(TENANT_A);
    }
  });

  it("rejects a body tenant divergence for non-admins at the S0 strict schema (divergent_body_tenant_forbidden_non_admin)", async () => {
    const response = await injectJson(stack, operator, "POST", "/api/v1/environments", {
      ...createBodyFor(stack, "n4-body-tenant"),
      tenant: TENANT_B,
    });
    expect(response.statusCode).toBe(400);
    expect((response.json() as { error: { code: string } }).error.code).toBe("invalid");
  });

  it("an operator requesting a foreign tenant is forbidden before any CP call (selection_denied_presign_for_every_role_s01)", async () => {
    const callsBefore = stack.gatewayCalls.get("handle") ?? 0;
    const response = await injectJson(stack, operator, "GET", `/api/v1/environments?tenant=${TENANT_B}&audit_reason=operator-attempt`);
    expect(response.statusCode).toBe(403);
    expect((stack.gatewayCalls.get("handle") ?? 0) - callsBefore).toBe(0);
  });
});

// -- API002-N6 / N7 / N8 -------------------------------------------------------

describe("API002-N6 fail_closed_configuration", () => {
  it("unconfigured admin assertion channel fail-closes every new route with typed 503 while legacy routes behave identically", async () => {
    const closed = await buildStack({ secret: undefined });
    try {
      closed.adminStore.createUser("operator-closed", "operator-pw-api002", "operator", TENANT_A);
      const actor: Actor = { session: sessionFor(closed, "operator-closed") };
      const reads = await injectJson(closed, actor, "GET", "/api/v1/environments");
      expect(reads.statusCode).toBe(503);
      const readError = reads.json() as { error: { code: string; message: string } };
      expect(readError.error.code).toBe("unavailable");
      expect(readError.error.message).toContain("not configured");
      const mutation = await injectJson(closed, actor, "POST", "/api/v1/environments", createBodyFor(closed, "n6-create"));
      expect(mutation.statusCode).toBe(503);
      expect((mutation.json() as { error: { code: string } }).error.code).toBe("unavailable");
      // legacy routes unchanged
      const legacy = await closed.admin.inject({ method: "GET", url: "/login" });
      expect(legacy.statusCode).toBe(200);
      const me = await injectJson(closed, actor, "GET", "/api/v1/me");
      expect(me.statusCode).toBe(200);
    } finally {
      await closed.close();
    }
  });
});

describe("API002-N7 csrf_session_mutations", () => {
  it("rejects a session mutation without the per-session CSRF token before any CP call", async () => {
    const before = stack.gatewayCalls.get("handle") ?? 0;
    const missing = await stack.admin.inject({
      method: "POST",
      url: `/api/v1/environments/${envA.envId}/save`,
      payload: JSON.stringify({ api_version: API_VERSION, action: "save", env_id: envA.envId, idempotency_key: "n7-save", expected_generation: 1, expected_state_version: 0 }),
      headers: { cookie: operator.session?.cookie ?? "", "content-type": "application/json" },
    });
    expect(missing.statusCode).toBe(403);
    expect((missing.json() as { error: { message: string } }).error.message).toBe("bad csrf token");
    // a foreign session's token is equally rejected (raw inject keeps the
    // wrong _csrf in the payload)
    const wrong = await stack.admin.inject({
      method: "POST",
      url: `/api/v1/environments/${envA.envId}/save`,
      payload: JSON.stringify({
        api_version: API_VERSION,
        action: "save",
        env_id: envA.envId,
        idempotency_key: "n7-save-wrong",
        expected_generation: 1,
        expected_state_version: 0,
        _csrf: "not-the-session-token",
      }),
      headers: { cookie: operator.session?.cookie ?? "", "content-type": "application/json" },
    });
    expect(wrong.statusCode).toBe(403);
    expect((stack.gatewayCalls.get("handle") ?? 0) - before).toBe(0);
    // Bearer mutations carry no CSRF requirement (unchanged semantics)
    const bearer: Actor = { bearer: operatorToken };
    const machine = await injectJson(stack, bearer, "POST", "/api/v1/environments", createBodyFor(stack, "n7-bearer"));
    expect(machine.statusCode).toBe(200);
  });
});

describe("API002-N8 error_safety", () => {
  it("leaks no credentials, URLs or foreign existence in any error body", async () => {
    const sensitivePattern = /https?:\/\/|\b(?:bearer|basic)\s+|\b(?:authorization|credential|password|passwd|secret|session|token|signature|sig|x-amz-credential|x-amz-signature|x-amz-security-token)\s*[:=]|\b(?:AKID|LTAI)[A-Za-z0-9]{8,}/i;
    // seed a foreign-tenant environment through the CP services so the
    // foreign-vs-absent indistinguishability is asserted against a real row
    const revisionB = makeRevision(TENANT_B);
    stack.cpStore.insertPrebuiltReady(revisionB);
    const createdB = await stack.environments.create(
      { tenant: TENANT_B, isAdmin: false },
      revisionB.revision_id,
      { root: "/workspace", contract_version: "0.4.0-workspace-r1" },
      ComputeRequirementSchema.parse({ cpu: 1, memory_gib: 2, max_seconds: 600 }),
      NetworkSpecSchema.parse({}),
      `n8-foreign-${nextId("idem")}`,
    );
    const probe = async (
      actor: Actor,
      method: "GET" | "POST",
      url: string,
      payload?: Record<string, unknown>,
    ): Promise<{ statusCode: number; body: string }> => {
      const headers: Record<string, string> = { "content-type": "application/json" };
      if (actor.bearer != null) headers.authorization = `Bearer ${actor.bearer}`;
      if (actor.session != null) headers.cookie = actor.session.cookie;
      const finalPayload = actor.session != null && method === "POST" ? { ...(payload ?? {}), _csrf: actor.session.csrf } : payload;
      const response = await stack.admin.inject({
        method,
        url,
        payload: finalPayload == null ? undefined : JSON.stringify(finalPayload),
        headers,
      });
      return { statusCode: response.statusCode, body: response.body };
    };
    const responses = await Promise.all([
      probe({ bearer: "ecf-invalid" }, "GET", "/api/v1/environments"),
      probe(operator, "GET", "/api/v1/environments/env-guess"),
      probe(operator, "GET", `/api/v1/environments/${createdB.environment.env_id}`),
      probe(operator, "GET", "/api/v1/environments/env-guess/checkpoint/artifact"),
      probe(viewer, "POST", "/api/v1/environments", createBodyFor(stack, "n8-viewer")),
      probe(operator, "POST", "/api/v1/environments", { api_version: API_VERSION }),
    ]);
    for (const response of responses) {
      // Every failure body (JSON or the legacy HTML 403 page) stays safe: no
      // URLs, no credential shapes, no bearer/token echoes.
      expect(response.body, response.body.slice(0, 200)).not.toMatch(sensitivePattern);
    }
    // not_visible responses are identical in shape (foreign == absent)
    const absent = responses[1] as { statusCode: number; body: string };
    const foreign = responses[2] as { statusCode: number; body: string };
    expect(foreign.statusCode).toBe(absent.statusCode);
    expect(foreign.body).toBe(absent.body);
  });
});

// -- F2 / F3 -------------------------------------------------------------------

describe("API002-F2 idempotency", () => {
  it("same key + same input returns the same op; same key + different input conflicts (same_key_same_input_same_op)", async () => {
    const body = createBodyFor(stack, "f2-create");
    const first = await injectJson(stack, operator, "POST", "/api/v1/environments", body);
    expect(first.statusCode).toBe(200);
    const retry = await injectJson(stack, operator, "POST", "/api/v1/environments", body);
    expect(retry.statusCode).toBe(200);
    const firstOp = (first.json() as { operation: { op_id: string } }).operation.op_id;
    const retryOp = (retry.json() as { operation: { op_id: string } }).operation.op_id;
    expect(retryOp).toBe(firstOp);
    const conflicting = await injectJson(stack, operator, "POST", "/api/v1/environments", {
      ...body,
      compute: { cpu: 4, memory_gib: 8, max_seconds: 600 },
    });
    expect(conflicting.statusCode).toBe(409);
    expect((conflicting.json() as { error: { code: string } }).error.code).toBe("conflict");
  });
});

describe("API002-F3 legacy_regression", () => {
  it("legacy admin surfaces keep their exact contracts; the application gateway adds no legacy routes", async () => {
    const loginPage = await stack.admin.inject({ method: "GET", url: "/login" });
    expect(loginPage.statusCode).toBe(200);
    const me = await injectJson(stack, operator, "GET", "/api/v1/me");
    expect(me.statusCode).toBe(200);
    expect(me.json()).toMatchObject({ role: "operator", tenant: TENANT_A });
    const summary = await injectJson(stack, operator, "GET", "/api/v1/summary");
    // T01 (#604) F-A03: this fixture CP serves no /v1/jobs endpoint, i.e. a
    // genuine CP failure. The corrected summary contract fails closed with a
    // 503 unavailable marker instead of masking the outage as an empty job
    // set (which used to clear client failure indicators on unknown data).
    expect(summary.statusCode).toBe(503);
    expect(summary.json()).toMatchObject({ ok: false, error: { code: "unavailable" } });
    // The CP application transport app registers exactly one route; unknown
    // legacy CP paths are untouched (404), and the invoke endpoint rejects
    // unauthenticated non-assertion requests.
    const unknownCp = await fetch(`${stack.cpUrl}/v1/health`);
    expect(unknownCp.status).toBe(404);
    const bareInvoke = await fetch(`${stack.cpUrl}/v1/application/invoke`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ service_token: "x" }) });
    expect(bareInvoke.status).toBe(200);
    const bareBody = (await bareInvoke.json()) as { ok: boolean; error?: { code: string } };
    expect(bareBody.ok).toBe(false);
    expect(bareBody.error?.code).toBe("invalid");
  });
});

// -- DC/MN narrowings ----------------------------------------------------------

describe("API002-DC-MN-no-new-iam", () => {
  it("machine identity derives only from resolveApiToken; no third identity source exists", () => {
    const sessionPrincipal = resolveApplicationPrincipal({
      user: { id: 7, username: "operator-a", role: "operator", tenant: TENANT_A },
      via: "session",
    });
    expect(sessionPrincipal.subject).toEqual({ kind: "user", subject_id: "7", username: "operator-a" });
    const machinePrincipal = resolveApplicationPrincipal({
      user: { id: -1, username: "token:ci-bot", role: "operator", tenant: TENANT_A },
      via: "token",
    });
    expect(machinePrincipal.subject).toEqual({ kind: "machine", subject_id: "token:ci-bot", credential_name: "ci-bot" });
    expect(APPLICATION_ASSERTION_KEY_ID).toBe("application-assertion-v1");
  });
});

describe("API002-DC-MN-signed-url-not-persistable", () => {
  it("signed URLs are response-only: never in durable refs, never in list projections", async () => {
    const seeded = await seedReadyEnvironmentViaApi(stack, operator, TENANT_A, "dcurl");
    const released = await injectJson(stack, operator, "POST", `/api/v1/environments/${seeded.envId}/release`, {
      api_version: API_VERSION,
      action: "save_then_release",
      env_id: seeded.envId,
      idempotency_key: "dcurl-release",
      expected_generation: 1,
      expected_state_version: stack.cpStore.getEnvironment(seeded.envId)?.state_version ?? 0,
    });
    expect(released.statusCode).toBe(200);
    const artifact = await injectJson(stack, operator, "GET", `/api/v1/environments/${seeded.envId}/checkpoint/artifact`);
    expect(artifact.statusCode).toBe(200);
    const artifactBody = artifact.json() as { durable_ref: string; signed_url: string };
    expect(artifactBody.signed_url).toMatch(/^https:\/\//);
    expect(artifactBody.durable_ref).not.toMatch(/https?:\/\//);
    const list = await injectJson(stack, operator, "GET", "/api/v1/environments");
    expect(JSON.stringify(list.json())).not.toMatch(/https?:\/\//);
  });
});

describe("API002-DC-MN-legacy-surface-untouched", () => {
  it("admin legacy auth flow (login + logout) behaves exactly as before", async () => {
    // POST /login still sets the session cookie (302) for a valid password.
    const loginResponse = await stack.admin.inject({
      method: "POST",
      url: "/login",
      payload: new URLSearchParams({ username: "operator-a", password: "operator-pw-api002", next: "/" }).toString(),
      headers: { "content-type": "application/x-www-form-urlencoded" },
    });
    expect(loginResponse.statusCode).toBe(302);
    // POST /logout still requires the per-session CSRF and clears the cookie.
    const session = sessionFor(stack, "viewer-a");
    const logout = await stack.admin.inject({
      method: "POST",
      url: "/logout",
      payload: new URLSearchParams({ _csrf: session.csrf }).toString(),
      headers: { "content-type": "application/x-www-form-urlencoded", cookie: session.cookie },
    });
    expect([302, 200]).toContain(logout.statusCode);
    const clearCookie = logout.headers["set-cookie"];
    const cleared = Array.isArray(clearCookie) ? clearCookie[0] : clearCookie;
    expect(cleared as string).toContain("Max-Age=0");
  });
});
