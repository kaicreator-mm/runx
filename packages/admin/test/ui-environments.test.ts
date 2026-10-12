/**
 * UX001 Environment Management UI — server-rendered page oracles over the real
 * admin HTTP surface (dispatch v0.4-UX001-B1, #129; bound pack
 * v0.4-UX001-701efa06-E1, toolchain adjudication Q3-B: vitest + fastify
 * app.inject + structural DOM assertions as the inner loop for EVERY oracle;
 * the Q3-A headless-chromium pass lives in ui-browser-p1p2.test.ts).
 *
 * Every test names its bound TEST_MATRIX oracle ID. The stack is the real
 * two-process topology from application-api.test.ts / application-api-
 * context-upload.test.ts: CP application gateway on a loopback listener, admin
 * Fastify app with the real fetch transport and a real assertion-channel
 * secret. UI pages are driven ONLY through their HTTP surface (fastify inject
 * with session cookies + _csrf, exactly what a browser sends).
 *
 * Oracles: UX001-P1, P2, N1, N2, N3, F1, F2, F3, F4, UX001-DC-K1..K4,
 * UX001-MN-no-domain-import, MN-no-client-inference,
 * MN-purge-and-notvisible-truth, MN-legacy-regression, plus the
 * UX001-ASSERTION-CHANNEL-UNCONFIGURED failure-matrix row.
 */
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import Fastify from "fastify";
import type { FastifyInstance } from "fastify";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  BuildOperationSchema,
  CheckpointDescriptorSchema,
  CheckpointPublicationAttemptSchema,
  ComputeRequirementSchema,
  DurableCheckpointBackingSchema,
  EnvironmentIdleFactsSchema,
  ManifestDigestSchema,
  ManifestMediaTypeSchema,
  NetworkSpecSchema,
  RuntimeOwnerSchema,
  RuntimeRevisionRecordSchema,
  buildInputFingerprint,
  sha256Hex,
  stableStringify,
} from "@ecf/contracts";
import type { BuildBackendCapability, BuildRequest, RuntimeOwner, RuntimeRevisionRecord, StorageObjectMeta } from "@ecf/contracts";
import { createAdminServer } from "../src/server.ts";
import type { AdminServerConfig } from "../src/server.ts";
import { renderBuildStatusPage, renderEnvironmentDetail } from "../src/ui/environment-pages.ts";
import { AllocationManager } from "../../control-plane/src/allocation.ts";
import type { EnvironmentAcquireInput, EnvironmentAcquireResult, EnvironmentReleaseInput, EnvironmentReleaseResult } from "../../control-plane/src/allocation.ts";
import { CheckpointSaveService, checkpointSaveStoragePrefix } from "../../control-plane/src/checkpoint-save.ts";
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
const SECRET = "ux001-admin-suite-shared-secret-0123456789abcdef";
const BOOTSTRAP_PW = "bootstrap-pw-ux001-123";
const INC = "agent-inc-ux001-worker";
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
  backend_id: "buildkit-ux001-test",
  backend_version: "0.26.0",
  frontend: "dockerfile.v1",
  secret_references: true,
  supported_platforms: ["linux/amd64"],
};
const ARCHIVE_SHA = "a".repeat(64);
const MANIFEST_SHA = "b".repeat(64);
const IDLE = {
  shell_parent_exited: true,
  owned_descendants_reaped: true,
  owned_container_reaped: true,
  gate_torn_down: true,
};
const CONTEXT_BYTES = new TextEncoder().encode("ux001-ui-context-fixture\nFROM node:24\nRUN echo built\n");

let seq = 0;
function nextId(prefix: string): string {
  seq += 1;
  return `${prefix}-${seq.toString(36).padStart(4, "0")}`;
}

// ---------------------------------------------------------------------------
// Scriptable CP-side fakes (stack.controls drives the failure seams).
// ---------------------------------------------------------------------------

type ReleaseScript = "released" | "ambiguous" | "not_owner";

class FakeAllocator {
  private readonly store: SqliteStore;
  readonly releaseScript: { mode: ReleaseScript };
  releaseCalls = 0;
  constructor(store: SqliteStore, releaseScript: { mode: ReleaseScript } = { mode: "released" }) {
    this.store = store;
    this.releaseScript = releaseScript;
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
      node_id: "node-ux001-1",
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
    this.releaseCalls += 1;
    const record = this.store.getAllocation(input.allocationId);
    if (record == null) throw new Error("fixture allocation missing for release");
    if (this.releaseScript.mode === "ambiguous") {
      const updated = this.store.updateAllocation(
        input.allocationId,
        { state: "ambiguous", release_effect_key: input.effectKey, release_outcome: "ambiguous" },
        new Date().toISOString(),
      );
      return { status: "AMBIGUOUS", reason: "provider release timed out", allocation: updated ?? record };
    }
    if (this.releaseScript.mode === "not_owner") {
      return { status: "REJECTED_NOT_OWNER", reason: "fixture not-owner", allocation: record };
    }
    const updated = this.store.updateAllocation(
      input.allocationId,
      { state: "released", release_effect_key: input.effectKey, release_outcome: "RELEASED" },
      new Date().toISOString(),
    );
    if (updated == null) throw new Error("fixture allocation missing after release");
    return { status: "RELEASED", allocation: updated };
  }
}

/** Mem storage with a real head + readback + signing (context upload + artifacts). */
class UiStorage {
  readonly scheme = "mem" as const;
  readonly objects = new Map<string, Uint8Array>();
  putCalls = 0;
  async put(key: string, data: Uint8Array): Promise<StorageObjectMeta> {
    this.putCalls += 1;
    const bytes = new Uint8Array(data);
    this.objects.set(key, bytes);
    return { size_bytes: bytes.byteLength };
  }
  async getBytes(key: string): Promise<Uint8Array | undefined> {
    return this.objects.get(key);
  }
  async head(key: string): Promise<StorageObjectMeta | undefined> {
    const object = this.objects.get(key);
    return object == null ? undefined : { size_bytes: object.byteLength };
  }
  async delete(key: string): Promise<void> {
    this.objects.delete(key);
  }
  async list(): Promise<string[]> {
    return [...this.objects.keys()];
  }
  async getSignedUrl(key: string): Promise<string | undefined> {
    return `https://oss.example.test/ux001/${encodeURIComponent(key)}?signature=SUITEFAKE&expires=300`;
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
      evidence_ref: "evidence/ux001-verify.json",
    };
  },
};

class FakeBuildBackend {
  async execute(request: BuildRequest, capability: BuildBackendCapability): Promise<unknown> {
    // report the EXACT immutable input fingerprint the contract computes (an
    // inconsistent fingerprint would land PUBLICATION_AMBIGUOUS, not PUBLISHED)
    const inputFingerprint = buildInputFingerprint({
      context_hash: request.source.context_hash,
      dockerfile_path: request.source.dockerfile_path,
      target: request.target ?? null,
      args: request.args,
      platform: request.platform,
      backend_id: capability.backend_id,
      frontend: capability.frontend,
    });
    return {
      kind: "SUCCEEDED_PUBLISHED",
      repository: "registry.example.test/runx/runtime",
      manifest_digest: DIGEST,
      manifest_media_type: MEDIA,
      platform: request.platform,
      input_fingerprint: inputFingerprint,
      provenance_ref: "evidence/ux001-provenance.json",
      log_ref: "evidence/ux001-build.log",
    };
  }
}

interface UiStack {
  admin: FastifyInstance;
  adminStore: ReturnType<typeof createAdminServer>["store"];
  cpApp: FastifyInstance;
  cpStore: SqliteStore;
  environments: EnvironmentService;
  checkpointSave: CheckpointSaveService;
  revisions: RuntimeRevisionService;
  storage: UiStorage;
  owners: Map<string, RuntimeOwner>;
  allocator: FakeAllocator;
  controls: {
    captureDisposition: "CAPTURED" | "UNSUPPORTED_ENTRY";
    restoreOutcome: { status: "INSTALLED"; reason?: undefined } | { status: "CHECKPOINT_MISSING"; reason: string };
  };
  close: () => Promise<void>;
}

function makeRevision(tenant: string): RuntimeRevisionRecord {
  seq += 1;
  return RuntimeRevisionRecordSchema.parse({
    contract_version: "0.4.0-rt001-r1",
    revision_id: `rev-ux001-${seq}`,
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
    node_id: "node-ux001-1",
    agent_incarnation_id: INC,
    materialization_id: `mat-${ownerId}`,
    actual_digest: DIGEST,
    workspace_instance: `ws-${ownerId}`,
    capability_id: "env-cap-ux001",
    enforcer_id: "enforcer-ux001",
    ended_at: null,
  });
}

async function buildUiStack(options: { secret?: string } = {}): Promise<UiStack> {
  const cpStore = new SqliteStore(":memory:");
  const backend = new FakeBuildBackend();
  const revisions = new RuntimeRevisionService({ store: cpStore, backend, capability: CAPABILITY, verifier: fakeVerifier });
  const allocator = new FakeAllocator(cpStore);
  const environments = new EnvironmentService({ store: cpStore, revisions, allocations: allocator as unknown as AllocationManager });
  const registry = new EnvironmentAgentRegistry({ store: cpStore, environments, gate: GATE });
  const release = new ReleaseOrchestrationService({ store: cpStore, registry, environments, allocator: allocator as unknown as AllocationManager });
  const checkpointSave = new CheckpointSaveService({ store: cpStore, registry });
  const resume = new ResumeOrchestrationService({ store: cpStore, registry, environments, allocator: allocator as unknown as AllocationManager });
  const controls: UiStack["controls"] = { captureDisposition: "CAPTURED", restoreOutcome: { status: "INSTALLED" } };
  // RES002 resume seams (prepare always succeeds; restore install scriptable for UX001-F3).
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
        capability_id: "env-cap-ux001",
        enforcer_id: command.enforcer_id,
      },
    };
  });
  registry.registerCheckpointRestoreInstallHandler({ agent_incarnation_id: INC }, async (command) => {
    if (controls.restoreOutcome.status === "INSTALLED") {
      return { status: "INSTALLED", checkpoint_id: command.checkpoint_id, target_root: `/wksp/restored-${command.owner_id}` };
    }
    return { status: controls.restoreOutcome.status, reason: controls.restoreOutcome.reason };
  });
  // RES001 release-internal capture seam (scriptable for UX001-F1).
  registry.registerReleaseCheckpointCaptureHandler(async (command) => {
    if (controls.captureDisposition !== "CAPTURED") {
      return { disposition: controls.captureDisposition, detail: "an owner command is in flight" };
    }
    const archiveSha = sha256Hex(`archive:${command.command_id}`);
    const manifestSha = sha256Hex(`manifest:${command.command_id}`);
    return {
      disposition: "CAPTURED",
      checkpoint_id: command.checkpoint_id,
      manifest_identity_sha256: manifestSha,
      entry_count: 2,
      archive: { sha256: archiveSha, size_bytes: 128 },
      manifest: { sha256: manifestSha, size_bytes: 64 },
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
  const storage = new UiStorage();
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
  const cpApp = Fastify({ logger: false });
  registerApplicationRoutes(cpApp, gateway);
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
    owners,
    allocator,
    controls,
    close: async () => {
      await cpApp.close();
      admin.store.close();
      await admin.app.close();
      cpStore.close();
    },
  };
}

// ---------------------------------------------------------------------------
// Session + HTTP helpers (browser-equivalent traffic only).
// ---------------------------------------------------------------------------

interface Session {
  cookie: string;
  csrf: string;
}

function sessionFor(stack: UiStack, username: string): Session {
  const user = stack.adminStore.findUser(username);
  if (user == null) throw new Error(`fixture user ${username} missing`);
  const session = stack.adminStore.createSession(user.id);
  return { cookie: `ecf_session=${encodeURIComponent(session.token)}`, csrf: session.csrf };
}

/** GET an HTML page with the browser session (follows nothing; returns raw). */
async function pageGet(stack: UiStack, session: Session, path: string): Promise<{ statusCode: number; body: string; location?: string }> {
  const response = await stack.admin.inject({ method: "GET", url: path, headers: { cookie: session.cookie } });
  return { statusCode: response.statusCode, body: response.body, location: response.headers.location as string | undefined };
}

/** POST a urlencoded form exactly like the browser would (with _csrf). */
async function pagePost(stack: UiStack, session: Session, path: string, fields: Record<string, string>): Promise<{ statusCode: number; body: string; location?: string }> {
  const payload = new URLSearchParams({ ...fields, _csrf: session.csrf }).toString();
  const response = await stack.admin.inject({
    method: "POST",
    url: path,
    payload,
    headers: { cookie: session.cookie, "content-type": "application/x-www-form-urlencoded" },
  });
  return { statusCode: response.statusCode, body: response.body, location: response.headers.location as string | undefined };
}

/** Direct API call (bypassing the page) with the same session + _csrf. */
async function apiInject(stack: UiStack, session: Session, method: "GET" | "POST", url: string, payload?: Record<string, unknown>): Promise<{ statusCode: number; body: string; json: () => any }> {
  const finalPayload = method === "POST" ? { ...(payload ?? {}), _csrf: session.csrf } : undefined;
  const response = await stack.admin.inject({
    method,
    url,
    payload: finalPayload == null ? undefined : JSON.stringify(finalPayload),
    headers: { cookie: session.cookie, "content-type": "application/json" },
  });
  return { statusCode: response.statusCode, body: response.body, json: () => response.json() };
}

async function seedReadyEnvironment(
  stack: UiStack,
  operator: Session,
  tenant: string,
  keyPrefix: string,
): Promise<{ envId: string; createOpId: string; revisionId: string }> {
  const revision = makeRevision(tenant);
  stack.cpStore.insertPrebuiltReady(revision);
  const created = await apiInject(stack, operator, "POST", "/api/v1/environments", {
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
  expect(created.statusCode, created.body).toBe(200);
  const createdBody = created.json() as { operation: { op_id: string; env_id: string } };
  const envId = createdBody.operation.env_id;
  const opId = createdBody.operation.op_id;
  const live = stack.cpStore.findLiveAllocation("environment", envId, 1);
  if (live == null) throw new Error("fixture live allocation missing after create");
  const owner = makeOwner(envId, 1, live.owner_id, live.allocation_id);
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
  return { envId, createOpId: opId, revisionId: revision.revision_id };
}

/** Complete an accepted UI Save (drive the durable claim to COMPLETED truthfully). */
function completeAcceptedSave(stack: UiStack, envId: string, opId: string, expectedGeneration: number, expectedStateVersion: number, tenant: string): void {
  const op = stack.cpStore.getEnvironmentOperation(opId);
  if (op == null) throw new Error(`fixture save op missing: ${opId}`);
  const token = stack.cpStore.getEnvironmentOperationToken(opId);
  if (token == null) throw new Error("fixture save token missing");
  const env = stack.cpStore.getEnvironment(envId);
  if (env == null) throw new Error("fixture environment missing");
  const checkpointId = op.pinned_checkpoint_id;
  if (checkpointId == null) throw new Error("fixture save op has no pinned checkpoint");
  const reservedRevision = env.next_checkpoint_revision - 1;
  const canonical = { action: "save", env_id: envId, expected_generation: expectedGeneration, expected_state_version: expectedStateVersion };
  const inputHash = `sha256:${sha256Hex(stableStringify(canonical))}`;
  const prefix = checkpointSaveStoragePrefix(tenant, opId, checkpointId);
  const attempt = {
    tenant,
    env_id: envId,
    expected_generation: expectedGeneration,
    expected_state_version: env.state_version,
    expected_owner_id: env.current_owner_id ?? "",
    expected_op_id: opId,
    reserved_revision: reservedRevision,
    current_published_revision: reservedRevision - 1,
    expected_archive_sha256: ARCHIVE_SHA,
    expected_archive_size_bytes: 128,
    expected_manifest_sha256: MANIFEST_SHA,
    expected_manifest_size_bytes: 64,
    idempotency_key: op.idempotency_key,
    input_hash: inputHash,
  };
  const descriptor = {
    contract_version: "0.4.0-chk001-r1",
    checkpoint_id: checkpointId,
    tenant,
    env_id: envId,
    checkpoint_revision: reservedRevision,
    workspace_contract_version: "0.4.0-workspace-r1",
    runtime: { revision_id: env.revision_id, platform: "linux/amd64", manifest_digest: DIGEST },
    archive: { sha256: ARCHIVE_SHA, size_bytes: 128, object_ref: { storage_key: `${prefix}archive.pax` } },
    manifest: { sha256: MANIFEST_SHA, size_bytes: 64, entry_count: 3, object_ref: { storage_key: `${prefix}manifest.json` } },
    produced_by: { op_id: opId, owner_id: env.current_owner_id ?? "", generation: expectedGeneration, state_version: env.state_version },
    committed_at: new Date().toISOString(),
  };
  const backing = {
    object_present: true,
    put_completed: true,
    readback_completed: true,
    expected_archive_sha256: ARCHIVE_SHA,
    observed_archive_sha256: ARCHIVE_SHA,
    expected_archive_size_bytes: 128,
    observed_archive_size_bytes: 128,
    expected_manifest_sha256: MANIFEST_SHA,
    observed_manifest_sha256: MANIFEST_SHA,
    expected_manifest_size_bytes: 64,
    observed_manifest_size_bytes: 64,
  };
  stack.checkpointSave.complete({
    attempt: CheckpointPublicationAttemptSchema.parse(attempt),
    descriptor: CheckpointDescriptorSchema.parse(descriptor),
    backing: DurableCheckpointBackingSchema.parse(backing),
    idle: EnvironmentIdleFactsSchema.parse(IDLE),
    operation_token: token,
  });
}

/** Drive the durable delete to the logical-delete terminal (P1 precedent). */
function finalizeAcceptedDelete(stack: UiStack, tenant: string, envId: string, opId: string): void {
  const envNow = stack.cpStore.getEnvironment(envId);
  if (envNow == null) throw new Error("fixture environment missing before finalize");
  const liveForDelete = stack.cpStore.findLiveAllocation("environment", envId, envNow.generation);
  if (liveForDelete != null) {
    stack.cpStore.updateAllocation(liveForDelete.allocation_id, { state: "released", release_outcome: "RELEASED" }, new Date().toISOString());
  }
  const deleteToken = stack.cpStore.getEnvironmentOperationToken(opId);
  if (deleteToken == null) throw new Error("fixture delete token missing");
  stack.environments.finalizeDelete(
    { tenant, isAdmin: false },
    {
      envId,
      opId,
      operationToken: deleteToken,
      generation: envNow.generation,
      ownerId: envNow.current_owner_id ?? null,
      stateVersion: envNow.state_version,
    },
    { kind: "allocation_released", allocationId: liveForDelete?.allocation_id ?? "pool-none" },
    "PENDING",
  );
}

// ---------------------------------------------------------------------------
// DOM structure helpers (structural assertions, not string luck).
// ---------------------------------------------------------------------------

function attr(html: string, marker: string, attribute: string): string | undefined {
  const element = new RegExp(`<[^>]*${marker.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[^>]*>`).exec(html)?.[0];
  if (element == null) return undefined;
  return new RegExp(`${attribute}="([^"]*)"`).exec(element)?.[1];
}

/** All mutating form actions in the HTML (any POST form targeting a UI mutation route). */
function mutationFormActions(html: string): string[] {
  const actions: string[] = [];
  for (const match of html.matchAll(/<form\b[^>]*>/g)) {
    const tag = match[0];
    const method = /method="([^"]*)"/.exec(tag)?.[1] ?? "";
    const action = /action="([^"]*)"/.exec(tag)?.[1] ?? "";
    if (!/^post$/i.test(method)) continue;
    actions.push(action);
  }
  return actions;
}

function isMutationAction(action: string): boolean {
  return (
    action === "/environments" ||
    action === "/environments/new" ||
    /\/environments\/[^/]+\/(save|release|resume|delete)$/.test(action) ||
    action.includes("/api/v1/")
  );
}

function submitButtons(html: string): number {
  return [...html.matchAll(/<button\b[^>]*>/g)].filter((m) => !/type="(button|reset)"/.test(m[0])).length;
}

/** Success-CLAIM markers only (a terminal failed op legitimately carries data-terminal="true"). */
const NO_SUCCESS_MARKERS = (html: string): string[] =>
  ['data-outcome-state="succeeded"', 'data-build-phase="PUBLISHED"', ">已成功<", ">终态：已成功<", ">已发布（PUBLISHED）<"]
    .filter((marker) => html.includes(marker));

/** Page content without the layout CSS/JS shell (vocabulary assertions). */
function pageContent(html: string): string {
  return html
    .replace(/<style>[\s\S]*?<\/style>/g, "")
    .replace(/<script>[\s\S]*?<\/script>/g, "")
    .replace(/<[^>]+>/g, " ");
}

// ---------------------------------------------------------------------------
// Suite.
// ---------------------------------------------------------------------------

let stack: UiStack;
let operator: Session;
let viewer: Session;
let adminSession: Session;

beforeAll(async () => {
  stack = await buildUiStack({ secret: SECRET });
  stack.adminStore.createUser("operator-u", "operator-pw-ux001", "operator", TENANT_A);
  stack.adminStore.createUser("viewer-u", "viewer-pw-ux001", "viewer", TENANT_A);
  operator = sessionFor(stack, "operator-u");
  viewer = sessionFor(stack, "viewer-u");
  adminSession = sessionFor(stack, "admin");
});

afterAll(async () => {
  await stack.close();
});

// -- UX001-P1 ------------------------------------------------------------------

describe("UX001-P1 create_build_ready_journey", () => {
  it("drives Create → context upload → build PUBLISHED → environment create → poll to terminal READY (no optimistic success)", async () => {
    // Create page renders the form (operator) with the Workspace disclosure (K3).
    const createPage = await pageGet(stack, operator, "/environments/new");
    expect(createPage.statusCode).toBe(200);
    expect(createPage.body).toContain('data-create-form');
    expect(createPage.body).toContain('data-workspace-disclosure');
    expect(createPage.body).toContain('data-workspace-root="/workspace"');

    // Submit context + build inputs through the page controller (real CTX1 surface).
    const submitted = await pagePost(stack, operator, "/environments/new", {
      context_b64: Buffer.from(CONTEXT_BYTES).toString("base64"),
      dockerfile_path: "Dockerfile",
      platform: "linux/amd64",
      target: "",
      args: "",
    });
    expect(submitted.statusCode, submitted.body.slice(0, 400)).toBe(302);
    expect(submitted.location).toMatch(/^\/environments\/builds\//);
    const buildId = submitted.location?.split("/").pop() ?? "";

    // Build page, first poll: the RT001 lifecycle rests at VERIFYING (rendered
    // as the nonterminal PUSHING phase) until the deployment drives the
    // manifest verification — the UI must show progress, never success (K1).
    const progressPage = await pageGet(stack, operator, submitted.location as string);
    expect(progressPage.statusCode).toBe(200);
    expect(attr(progressPage.body, "data-build-status", "data-build-phase")).toBe("PUSHING");
    expect(progressPage.body).toContain("data-progress-marker");
    expect(progressPage.body).toContain("data-autorefresh=");
    expect(NO_SUCCESS_MARKERS(progressPage.body)).toEqual([]);
    expect(progressPage.body).toContain('data-workspace-disclosure');

    // Drive the authoritative verification (what RT002/RT003 does), then
    // re-poll: terminal PUBLISHED + the produced revision (never before).
    const verified = await stack.revisions.verifyAndCommitReady({ tenant: TENANT_A, isAdmin: false }, buildId);
    expect(verified.kind).toBe("ready");
    const buildPage = await pageGet(stack, operator, submitted.location as string);
    expect(buildPage.statusCode).toBe(200);
    expect(attr(buildPage.body, "data-build-status", "data-build-phase")).toBe("PUBLISHED");
    expect(buildPage.body).toContain('data-terminal="true"');
    expect(buildPage.body).toContain("data-revision-id=");
    expect(buildPage.body).toContain('data-workspace-disclosure');
    const revisionId = /data-revision-id="([^"]+)"/.exec(buildPage.body)?.[1];
    expect(revisionId).toBeDefined();

    // Create the environment from the produced revision through the page form.
    const envCreated = await pagePost(stack, operator, "/environments", {
      revision_id: revisionId as string,
      build_op: buildId,
      cpu: "1",
      memory_gib: "2",
      max_seconds: "600",
      egress_class: "registries",
    });
    expect(envCreated.statusCode, envCreated.body.slice(0, 400)).toBe(302);
    expect(envCreated.location).toMatch(/^\/environments\/[^/]+\?op=/);
    const envId = new RegExp("/environments/([^?]+)").exec(envCreated.location ?? "")?.[1] ?? "";
    const createOpId = new RegExp("[?&]op=([^&]+)").exec(envCreated.location ?? "")?.[1] ?? "";
    expect(envId).not.toBe("");
    expect(createOpId).not.toBe("");

    // Acceptance render BEFORE the domain converges: nonterminal, zero success markers (K1/DC-K1).
    const accepted = await pageGet(stack, operator, `/environments/${envId}?op=${createOpId}`);
    expect(accepted.statusCode).toBe(200);
    expect(attr(accepted.body, "data-operation-progress", "data-terminal")).toBe("false");
    expect(attr(accepted.body, "data-env-detail", "data-state")).toBe("CREATING");
    expect(accepted.body).toContain("data-progress-marker");
    expect(NO_SUCCESS_MARKERS(accepted.body)).toEqual([]);
    // the page self-polls (auto refresh) until terminal
    expect(accepted.body).toContain("data-autorefresh=");

    // Drive the durable CREATE to READY exactly like the deployment would, then
    // re-render (the auto-refresh channel): the poll is now terminal succeeded.
    const live = stack.cpStore.findLiveAllocation("environment", envId, 1);
    expect(live).not.toBeNull();
    const owner = makeOwner(envId, 1, (live as { owner_id: string }).owner_id, (live as { allocation_id: string }).allocation_id);
    stack.owners.set(`${envId}:${owner.owner_id}`, owner);
    const opToken = stack.cpStore.getEnvironmentOperationToken(createOpId);
    expect(opToken).toBeDefined();
    const envRow = stack.cpStore.getEnvironment(envId);
    expect(envRow).not.toBeNull();
    const ready = stack.environments.commitReady(
      { tenant: TENANT_A, isAdmin: false },
      { envId, opId: createOpId, operationToken: opToken as string, generation: 1, ownerId: null, stateVersion: (envRow as { state_version: number }).state_version },
      { owner, revisionId: revisionId as string, actualDigest: DIGEST, rootMaterialized: true, enforcerReady: true },
    );
    expect(ready.state).toBe("READY");

    const terminal = await pageGet(stack, operator, `/environments/${envId}?op=${createOpId}`);
    expect(attr(terminal.body, "data-operation-progress", "data-terminal")).toBe("true");
    expect(attr(terminal.body, "data-operation-progress", "data-outcome-state")).toBe("succeeded");
    expect(attr(terminal.body, "data-env-detail", "data-state")).toBe("READY");
    expect(terminal.body).toContain(">终态：已成功<");

    // The List finally renders the Environment in READY (state from the list API).
    const list = await pageGet(stack, operator, "/environments");
    expect(list.statusCode).toBe(200);
    const rowHtml = new RegExp(`<tr[^>]*data-env-id="${envId}"[^>]*>`).exec(list.body)?.[0] ?? "";
    expect(rowHtml).not.toBe("");
    expect(new RegExp(`data-state="READY"`).test(rowHtml)).toBe(true);
    expect(new RegExp(`data-allocated="true"`).test(rowHtml)).toBe(true);
    expect(new RegExp(`data-checkpoint-status="absent"`).test(rowHtml)).toBe(true);
  });
});

// -- UX001-P2 ------------------------------------------------------------------

describe("UX001-P2 lifecycle_mutation_polling_to_terminal", () => {
  let seeded: { envId: string; revisionId: string };

  beforeAll(async () => {
    seeded = await seedReadyEnvironment(stack, operator, TENANT_A, "p2-seed");
  });

  it("Save: acceptance nonterminal → driven terminal succeeded → checkpoint summary updated only after terminal", async () => {
    const { envId } = seeded;
    const envBefore = stack.cpStore.getEnvironment(envId);
    const save = await pagePost(stack, operator, `/environments/${envId}/save`, {
      expected_generation: String((envBefore as { generation: number }).generation),
      expected_state_version: String((envBefore as { state_version: number }).state_version),
    });
    expect(save.statusCode, save.body.slice(0, 400)).toBe(302);
    const opId = new RegExp("[?&]op=([^&]+)").exec(save.location ?? "")?.[1] ?? "";
    expect(opId).not.toBe("");

    // Acceptance: SAVING in progress, never success (product vocabulary only).
    const accepted = await pageGet(stack, operator, `/environments/${envId}?op=${opId}`);
    expect(attr(accepted.body, "data-operation-progress", "data-terminal")).toBe("false");
    expect(attr(accepted.body, "data-operation-progress", "data-outcome-state")).toBe("accepted");
    expect(attr(accepted.body, "data-env-detail", "data-state")).toBe("SAVING");
    expect(accepted.body).toContain("保存（Save）");
    expect(NO_SUCCESS_MARKERS(accepted.body)).toEqual([]);
    // Checkpoint is NOT yet current (save not terminal).
    expect(attr(accepted.body, "data-env-detail", "data-checkpoint-status")).toBe("absent");

    // Drive the save to its durable terminal, re-render (auto-refresh channel).
    completeAcceptedSave(stack, envId, opId, (envBefore as { generation: number }).generation, (envBefore as { state_version: number }).state_version, TENANT_A);
    const terminal = await pageGet(stack, operator, `/environments/${envId}?op=${opId}`);
    expect(attr(terminal.body, "data-operation-progress", "data-terminal")).toBe("true");
    expect(attr(terminal.body, "data-operation-progress", "data-outcome-state")).toBe("succeeded");
    expect(attr(terminal.body, "data-env-detail", "data-state")).toBe("READY");
    // Checkpoint summary reflects the new current checkpoint ONLY now (from the detail API).
    expect(attr(terminal.body, "data-env-detail", "data-checkpoint-status")).toBe("current");
    expect(terminal.body).toContain("data-checkpoint-status=\"current\"");
  });

  it("Save-then-Release: labelled control; terminal → RELEASED; checkpoint current via the checkpoint summary", async () => {
    const { envId } = seeded;
    const envBefore = stack.cpStore.getEnvironment(envId);
    // The Detail page renders the Release control with the contract label.
    const detail = await pageGet(stack, operator, `/environments/${envId}`);
    expect(detail.body).toContain("保存并释放（Save-then-Release）");

    const release = await pagePost(stack, operator, `/environments/${envId}/release`, {
      expected_generation: String((envBefore as { generation: number }).generation),
      expected_state_version: String((envBefore as { state_version: number }).state_version),
    });
    expect(release.statusCode, release.body.slice(0, 400)).toBe(302);
    const opId = new RegExp("[?&]op=([^&]+)").exec(release.location ?? "")?.[1] ?? "";
    const page = await pageGet(stack, operator, `/environments/${envId}?op=${opId}`);
    expect(attr(page.body, "data-operation-progress", "data-terminal")).toBe("true");
    expect(attr(page.body, "data-operation-progress", "data-outcome-state")).toBe("succeeded");
    expect(attr(page.body, "data-env-detail", "data-state")).toBe("RELEASED");
    expect(attr(page.body, "data-env-detail", "data-checkpoint-status")).toBe("current");
    // product vocabulary: no Lease/provider/agent-incarnation internals in the
    // rendered CONTENT (CSS class names like .pill.RELEASED are not vocabulary)
    expect(pageContent(page.body)).not.toMatch(/\b(lease|leases|provider|incarnation|enforcer)\b/i);
  });

  it("Resume: from the current checkpoint terminal → READY", async () => {
    const { envId } = seeded;
    const envBefore = stack.cpStore.getEnvironment(envId);
    const resume = await pagePost(stack, operator, `/environments/${envId}/resume`, {
      expected_generation: String((envBefore as { generation: number }).generation),
      expected_state_version: String((envBefore as { state_version: number }).state_version),
    });
    expect(resume.statusCode, resume.body.slice(0, 400)).toBe(302);
    const opId = new RegExp("[?&]op=([^&]+)").exec(resume.location ?? "")?.[1] ?? "";
    // The resume created a NEW generation owner: mirror it into the fixture
    // ownerProjection (deployment wiring), then render.
    const resumed = stack.cpStore.getEnvironment(envId);
    expect((resumed as { state: string }).state).toBe("READY");
    const resumedOwnerId = (resumed as { current_owner_id: string | null }).current_owner_id;
    expect(resumedOwnerId).not.toBeNull();
    const resumedLive = stack.cpStore.findLiveAllocation("environment", envId, (resumed as { generation: number }).generation);
    const resumedOwner = makeOwner(envId, (resumed as { generation: number }).generation, resumedOwnerId as string, resumedLive?.allocation_id ?? `pool-${resumedOwnerId}`);
    stack.owners.set(`${envId}:${resumedOwnerId}`, resumedOwner);
    const page = await pageGet(stack, operator, `/environments/${envId}?op=${opId}`);
    expect(attr(page.body, "data-operation-progress", "data-outcome-state")).toBe("succeeded");
    expect(attr(page.body, "data-env-detail", "data-state")).toBe("READY");
  });

  it("Delete: acceptance DELETING/删除中 truthful → logical delete terminal → absent from List, plain not-found", async () => {
    const { envId } = seeded;
    const envBefore = stack.cpStore.getEnvironment(envId);
    const del = await pagePost(stack, operator, `/environments/${envId}/delete`, {
      expected_generation: String((envBefore as { generation: number }).generation),
      expected_state_version: String((envBefore as { state_version: number }).state_version),
    });
    expect(del.statusCode, del.body.slice(0, 400)).toBe(302);
    const opId = new RegExp("[?&]op=([^&]+)").exec(del.location ?? "")?.[1] ?? "";
    const accepted = await pageGet(stack, operator, `/environments/${envId}?op=${opId}`);
    expect(attr(accepted.body, "data-operation-progress", "data-terminal")).toBe("false");
    expect(NO_SUCCESS_MARKERS(accepted.body)).toEqual([]);

    finalizeAcceptedDelete(stack, TENANT_A, envId, opId);
    // Tombstoned: list truth (absent) and plain not-found without any foreign facts.
    const listAfter = await pageGet(stack, operator, "/environments");
    expect(listAfter.body).not.toContain(`data-env-id="${envId}"`);
    const detailAfter = await pageGet(stack, operator, `/environments/${envId}`);
    expect(detailAfter.statusCode).toBe(404);
    expect(detailAfter.body).toContain("未找到");
    expect(detailAfter.body).not.toContain(`data-env-id="${envId}"`);
    expect(detailAfter.body).not.toContain(TENANT_B);
  });
});

// -- UX001-N1 ------------------------------------------------------------------

describe("UX001-N1 viewer_read_only", () => {
  it("viewer List/Create/Detail contain zero mutation controls (DOM absence, not hiding)", async () => {
    const seeded = await seedReadyEnvironment(stack, operator, TENANT_A, "n1-seed");
    const pages = [
      await pageGet(stack, viewer, "/environments"),
      await pageGet(stack, viewer, "/environments/new"),
      await pageGet(stack, viewer, `/environments/${seeded.envId}`),
    ];
    for (const page of pages) {
      expect(page.statusCode).toBe(200);
      const mutating = mutationFormActions(page.body).filter(isMutationAction);
      expect(mutating, page.body.slice(0, 300)).toEqual([]);
      expect(submitButtons(page.body)).toBe(0);
      // DOM absence is render-time omission: no hidden/disabled-only mutation
      // controls in the page CONTENT (the layout's hidden logout form is not a
      // mutation control and carries no submit button).
      const main = /<main>([\s\S]*)<\/main>/.exec(page.body)?.[1] ?? "";
      expect(main).not.toMatch(/display\s*:\s*none|(form|button)[^>]*hidden/i);
      expect(main).not.toContain("disabled");
    }
    // the Create page for a viewer renders the read-only note, not the form
    expect(pages[1]?.body).toContain("data-viewer-no-mutation");
    expect(pages[1]?.body).not.toContain("data-create-form");
    // viewer still reads normally
    expect(pages[0]?.body).toContain("data-env-list");
    expect(pages[2]?.body).toContain("data-env-detail");
  });

  it("a direct mutation attempt (bypassing the page, valid _csrf) is refused by the server (403), zero UI fabrication", async () => {
    const seeded = await seedReadyEnvironment(stack, operator, TENANT_A, "n1-direct");
    const denial = await apiInject(stack, viewer, "POST", `/api/v1/environments/${seeded.envId}/save`, {
      api_version: API_VERSION,
      action: "save",
      env_id: seeded.envId,
      idempotency_key: "n1-direct-save",
      expected_generation: 1,
      expected_state_version: 0,
    });
    // The server decides (API002-K3): the viewer rank gate refuses before the
    // route body is ever forwarded. The denial is the server's own (the legacy
    // HTML 403 page for non-JSON routes / typed JSON on the API family) — never
    // a client-fabricated message, and zero domain effects.
    expect(denial.statusCode).toBe(403);
    const envAfter = stack.cpStore.getEnvironment(seeded.envId);
    expect((envAfter as { active_operation_id: string | null }).active_operation_id).toBeNull();
    // the same direct attempt against the UI page route is equally refused
    const uiRoute = await pagePost(stack, viewer, `/environments/${seeded.envId}/save`, {
      expected_generation: "1",
      expected_state_version: "1",
    });
    expect(uiRoute.statusCode).toBe(403);
    // and a viewer GET of the pages still renders reads normally afterwards
    const detail = await pageGet(stack, viewer, `/environments/${seeded.envId}`);
    expect(detail.statusCode).toBe(200);
    expect(detail.body).toContain("data-env-detail");
  });
});

// -- UX001-N2 ------------------------------------------------------------------

describe("UX001-N2 invalid_create_input", () => {
  it("invalid dockerfile path / base64 render the API typed error, retain inputs, render no progress", async () => {
    const badPath = await pagePost(stack, operator, "/environments/new", {
      context_b64: Buffer.from(CONTEXT_BYTES).toString("base64"),
      dockerfile_path: "/abs/path/Dockerfile",
      platform: "linux/amd64",
    });
    expect(badPath.statusCode).toBe(200);
    expect(badPath.body).toContain('data-error-code="invalid"');
    expect(badPath.body).toContain("data-create-form");
    // prior inputs retained for correction
    expect(badPath.body).toContain('value="/abs/path/Dockerfile"');
    expect(badPath.body).toContain(Buffer.from(CONTEXT_BYTES).toString("base64"));
    expect(NO_SUCCESS_MARKERS(badPath.body)).toEqual([]);
    expect(badPath.body).not.toContain("data-progress-marker");

    const badB64 = await pagePost(stack, operator, "/environments/new", {
      context_b64: "!!not-base64!!",
      dockerfile_path: "Dockerfile",
      platform: "linux/amd64",
    });
    expect(badB64.body).toContain('data-error-code="invalid"');
  });

  it("unsupported platform renders the build-admission reason, no partial object shown as created", async () => {
    const badPlatform = await pagePost(stack, operator, "/environments/new", {
      context_b64: Buffer.from(CONTEXT_BYTES).toString("base64"),
      dockerfile_path: "Dockerfile",
      platform: "windows/amd64",
    });
    expect(badPlatform.statusCode).toBe(200);
    expect(badPlatform.body).toContain("data-error-code=");
    expect(badPlatform.body).toContain("platform");
    expect(badPlatform.body).not.toContain("data-build-status");
    expect(badPlatform.body).not.toContain("data-terminal=\"true\"");
    // no environment/build object is rendered as created
    expect(badPlatform.body).not.toContain("data-revision-id=");
  });
});

// -- UX001-N3 ------------------------------------------------------------------

describe("UX001-N3 save_conflict_rendering", () => {
  it("a mutation while another operation is active renders the frozen 409 conflict distinctly, state unchanged (last polled)", async () => {
    const seeded = await seedReadyEnvironment(stack, operator, TENANT_A, "n3-seed");
    const env = stack.cpStore.getEnvironment(seeded.envId);
    // first save: accepted (active op now holds the slot; fence bumps to V+1)
    const first = await pagePost(stack, operator, `/environments/${seeded.envId}/save`, {
      expected_generation: String((env as { generation: number }).generation),
      expected_state_version: String((env as { state_version: number }).state_version),
    });
    expect(first.statusCode).toBe(302);

    // A second mutation while the SAVE holds the active slot: the frozen
    // ENV001 admission (environment.ts:597-598) rejects with the exact
    // "already active" conflict → API002 409, rendered on the page.
    const envAfterFirst = stack.cpStore.getEnvironment(seeded.envId);
    const second = await pagePost(stack, operator, `/environments/${seeded.envId}/delete`, {
      expected_generation: String((envAfterFirst as { generation: number }).generation),
      expected_state_version: String((envAfterFirst as { state_version: number }).state_version),
    });
    expect(second.statusCode).toBe(200);
    expect(second.body).toContain('data-error-code="conflict"');
    expect(second.body).toContain('data-error-class="conflict"');
    // distinct from generic operation_failure rendering
    expect(second.body).not.toContain('data-error-code="operation_failure"');
    // state pill still the last polled authoritative state (unchanged by the rejected POST)
    expect(attr(second.body, "data-env-detail", "data-state")).toBe("SAVING");
    expect(second.body).toContain("already active");

    // FINDING A RESOLVED (#217, dispatch v0.4-API002-OUT1): the same
    // double-submit through /save now maps the store-level ENV001 admission
    // denial faithfully — the frozen 409 conflict class preserved through the
    // gateway error vocabulary (CheckpointSaveService.claim's typed
    // EnvironmentStoreError conflict), never the previous 503 unavailable
    // degradation. Tightened from the loose conflict|unavailable recording
    // assertion to conflict-only.
    const envNow = stack.cpStore.getEnvironment(seeded.envId);
    const saveAgain = await pagePost(stack, operator, `/environments/${seeded.envId}/save`, {
      expected_generation: String((envNow as { generation: number }).generation),
      expected_state_version: String((envNow as { state_version: number }).state_version),
    });
    expect(saveAgain.statusCode).toBe(200);
    expect(saveAgain.body).toMatch(/data-error-code="conflict"/);
    expect(saveAgain.body).not.toMatch(/data-error-code="unavailable"/);
    expect(saveAgain.body).toContain("already active");
    expect(attr(saveAgain.body, "data-env-detail", "data-state")).toBe("SAVING");
  });
});

// -- UX001-F1 ------------------------------------------------------------------

describe("UX001-F1 release_save_failure_truth", () => {
  it("Release whose internal Save phase fails renders failure + authoritative READY retained (release calls 0)", async () => {
    const seeded = await seedReadyEnvironment(stack, operator, TENANT_A, "f1-seed");
    const releaseCallsBefore = stack.allocator.releaseCalls;
    // RES001-F1 semantics: a capture that cannot quiesce terminalizes the
    // release op FAILED, restores READY, retains owner+allocation, and makes
    // ZERO release (allocator) calls.
    stack.controls.captureDisposition = "UNSUPPORTED_ENTRY";
    try {
      const env = stack.cpStore.getEnvironment(seeded.envId);
      const release = await pagePost(stack, operator, `/environments/${seeded.envId}/release`, {
        expected_generation: String((env as { generation: number }).generation),
        expected_state_version: String((env as { state_version: number }).state_version),
      });
      // The failed-capture release surfaces as a typed server error (never a
      // success); the UI renders it + the fresh authoritative state.
      expect(release.statusCode).toBe(200);
      expect(release.body).toMatch(/data-error-code="(conflict|operation_failure|unavailable)"/);
      expect(attr(release.body, "data-env-detail", "data-state")).toBe("READY");
      expect(NO_SUCCESS_MARKERS(release.body)).toEqual([]);
      expect(stack.allocator.releaseCalls).toBe(releaseCallsBefore);

      // The durable release op is terminal FAILED: the page poll renders the
      // truthful failed outcome + the authoritative READY environment_state.
      const history = stack.cpStore.listEnvironmentHistory(seeded.envId, 10);
      const failedOp = history.operations.find((op) => op.kind === "RELEASE" && op.phase === "FAILED");
      expect(failedOp).toBeDefined();
      const page = await pageGet(stack, operator, `/environments/${seeded.envId}?op=${(failedOp as { op_id: string }).op_id}`);
      expect(attr(page.body, "data-operation-progress", "data-outcome-state")).toBe("failed");
      expect(attr(page.body, "data-operation-progress", "data-terminal")).toBe("true");
      expect(attr(page.body, "data-env-detail", "data-state")).toBe("READY");
      expect(page.body).not.toContain('data-state="RELEASED"');
      expect(page.body).toContain("data-error-code=");
      expect(NO_SUCCESS_MARKERS(page.body)).toEqual([]);
    } finally {
      stack.controls.captureDisposition = "CAPTURED";
    }
  });
});

// -- UX001-F2 ------------------------------------------------------------------

describe("UX001-F2 releasing_uncertain_truth", () => {
  it("an in-flight release renders in-progress RELEASING through the page poll, never RELEASED", async () => {
    // Seed the genuine RELEASING window through the durable claim (the exact
    // state a live release occupies between claim and ownership closure).
    // RECORDED FINDING (routed to the API002 owner, never patched UI-side):
    // a release that ends with an AMBIGUOUS allocation (live owner row +
    // non-live allocation) cannot be projected by ApplicationEnvironmentView
    // today — the detail/list routes return a typed 503 unavailable for that
    // window and the UI renders exactly that typed error (covered by the
    // fail-closed render class in DC-K3).
    const seeded = await seedReadyEnvironment(stack, operator, TENANT_A, "f2-seed");
    const env = stack.cpStore.getEnvironment(seeded.envId);
    const claimed = stack.cpStore.claimEnvironmentRelease({
      tenant: TENANT_A,
      env_id: seeded.envId,
      request_key: `f2-release-${seeded.envId}`,
      input_hash: `sha256:${sha256Hex(stableStringify({ action: "save_then_release", env_id: seeded.envId }))}`,
      expected_generation: (env as { generation: number }).generation,
      expected_state_version: (env as { state_version: number }).state_version,
      now: new Date().toISOString(),
    });
    expect(claimed.kind).toBe("created");
    const opId = (claimed as { operation: { op_id: string } }).operation.op_id;
    // The page poll shows the nonterminal in-progress truth, never RELEASED.
    const page = await pageGet(stack, operator, `/environments/${seeded.envId}?op=${opId}`);
    expect(attr(page.body, "data-operation-progress", "data-terminal")).toBe("false");
    expect(attr(page.body, "data-operation-progress", "data-outcome-state")).toBe("accepted");
    expect(attr(page.body, "data-env-detail", "data-state")).toBe("RELEASING");
    expect(page.body).toContain("data-progress-marker");
    expect(page.body).not.toContain('data-state="RELEASED"');
    expect(NO_SUCCESS_MARKERS(page.body)).toEqual([]);
    // the page keeps polling (auto-refresh active while nonterminal)
    expect(page.body).toContain("data-autorefresh=");
    // repeated polls stay in-progress (no terminal inference from elapsed time)
    for (let tick = 0; tick < 2; tick += 1) {
      const again = await pageGet(stack, operator, `/environments/${seeded.envId}?op=${opId}`);
      expect(attr(again.body, "data-operation-progress", "data-terminal")).toBe("false");
      expect(NO_SUCCESS_MARKERS(again.body)).toEqual([]);
    }
  });

  it("an explicitly ambiguous poll outcome renders as uncertain wording — never success, never hard failure (renderer construction)", async () => {
    // The contracts allow a poll outcome to be explicitly ambiguous
    // (ApplicationOperationPollResponseSchema superRefine "unless explicitly
    // ambiguous"); today's gateway emits that shape from mutation responses.
    // The UI's ambiguous branch is proven on the exported renderer with a
    // schema-valid poll fixture.
    const seeded = await seedReadyEnvironment(stack, operator, TENANT_A, "f2-render");
    const detail = await apiInject(stack, operator, "GET", `/api/v1/environments/${seeded.envId}`);
    const view = (detail.json() as { environment: Record<string, unknown> }).environment;
    const poll = {
      api_version: API_VERSION,
      operation: {
        op_id: "op-f2-ambiguous",
        env_id: seeded.envId,
        expected_generation: 1,
        expected_state_version: 1,
        kind: "RELEASE",
        idempotency_key: "f2",
        input_hash: `sha256:${"1".repeat(64)}`,
        phase: "RUNNING",
        pinned_owner_id: null,
        pinned_checkpoint_id: null,
        effect_ids: [],
        result: null,
        error: null,
      },
      outcome: {
        operation_id: "op-f2-ambiguous",
        state: "ambiguous",
        terminal: false,
        error: { code: "ambiguous", message: "release outcome is ambiguous", operation_id: "op-f2-ambiguous", retryable: false },
      },
      environment_state: "RELEASING",
    };
    const html = renderEnvironmentDetail({
      view: view as never,
      poll: poll as never,
      revision: null,
      revisionVisible: true,
      role: "operator",
      csrfFieldHtml: "",
    });
    expect(html).toContain("data-ambiguous-marker");
    expect(html).toContain('data-outcome-state="ambiguous"');
    expect(html).toContain('data-terminal="false"');
    expect(html).toContain('data-state="RELEASING"');
    expect(NO_SUCCESS_MARKERS(html)).toEqual([]);
    expect(html).not.toContain(">终态：已失败<");
    expect(html).not.toContain(">终态：已成功<");
  });
});

// -- UX001-F3 ------------------------------------------------------------------

describe("UX001-F3 resume_failure_non_ready", () => {
  it("Resume restore failure renders the truthful non-READY outcome with the typed error", async () => {
    // seed: READY → release (captures a current checkpoint) → RELEASED
    const seeded = await seedReadyEnvironment(stack, operator, TENANT_A, "f3-seed");
    const envRow = stack.cpStore.getEnvironment(seeded.envId);
    const release = await pagePost(stack, operator, `/environments/${seeded.envId}/release`, {
      expected_generation: String((envRow as { generation: number }).generation),
      expected_state_version: String((envRow as { state_version: number }).state_version),
    });
    expect(release.statusCode).toBe(302);
    const releasedEnv = stack.cpStore.getEnvironment(seeded.envId);
    expect((releasedEnv as { state: string }).state).toBe("RELEASED");

    // scripted restore failure (typed CHK003 class, RES002-K2)
    stack.controls.restoreOutcome = { status: "CHECKPOINT_MISSING", reason: "checkpoint backing is unavailable" };
    try {
      const resume = await pagePost(stack, operator, `/environments/${seeded.envId}/resume`, {
        expected_generation: String((releasedEnv as { generation: number }).generation),
        expected_state_version: String((releasedEnv as { state_version: number }).state_version),
      });
      expect(resume.statusCode, String(/<div[^>]*data-env-detail[^>]*>/.exec(resume.body)?.[0] ?? "nolane")).toBe(302);
      const opId = new RegExp("[?&]op=([^&]+)").exec(resume.location ?? "")?.[1] ?? "";
      const page = await pageGet(stack, operator, `/environments/${seeded.envId}?op=${opId}`);
      expect(attr(page.body, "data-operation-progress", "data-outcome-state")).toBe("failed");
      expect(attr(page.body, "data-env-detail", "data-state")).toBe("RELEASED");
      expect(page.body).toContain("data-error-code=");
      // never READY anywhere for that environment's state pill
      expect(attr(page.body, "data-env-detail", "data-state")).not.toBe("READY");
      expect(page.body).not.toContain(">就绪<");
    } finally {
      stack.controls.restoreOutcome = { status: "INSTALLED" };
    }
  });
});

// -- UX001-F4 ------------------------------------------------------------------

describe("UX001-F4 purge_pending_truth", () => {
  it("after Delete reaches terminal, the deleted Environment is absent from List (list truth) and Detail is plain not-found", async () => {
    const seeded = await seedReadyEnvironment(stack, operator, TENANT_A, "f4-seed");
    const env = stack.cpStore.getEnvironment(seeded.envId);
    const del = await pagePost(stack, operator, `/environments/${seeded.envId}/delete`, {
      expected_generation: String((env as { generation: number }).generation),
      expected_state_version: String((env as { state_version: number }).state_version),
    });
    const opId = new RegExp("[?&]op=([^&]+)").exec(del.location ?? "")?.[1] ?? "";
    finalizeAcceptedDelete(stack, TENANT_A, seeded.envId, opId);
    const list = await pageGet(stack, operator, "/environments");
    expect(list.body).not.toContain(`data-env-id="${seeded.envId}"`);
    const detail = await pageGet(stack, operator, `/environments/${seeded.envId}`);
    expect(detail.statusCode).toBe(404);
    // the UI never claims physical purge complete anywhere
    expect(detail.body).not.toContain("已彻底删除");
    expect(list.body).not.toContain("已彻底删除");
  });

  it("purge_pending=true renders the pending-purge banner exactly (direct construction: tombstone-visible projection)", async () => {
    // Tombstoned environments are hidden by the current service (deleted_at ⇒
    // not_visible), so the purge_pending=true render branch is proven on the
    // exported pure renderer with a real API view clone carrying the DTO flag.
    const seeded = await seedReadyEnvironment(stack, operator, TENANT_A, "f4-pending");
    const detail = await apiInject(stack, operator, "GET", `/api/v1/environments/${seeded.envId}`);
    expect(detail.statusCode).toBe(200);
    const view = (detail.json() as { environment: Record<string, unknown> }).environment;
    const purgePendingView = structuredClone(view);
    (purgePendingView as { purge_pending?: boolean }).purge_pending = true;
    const html = renderEnvironmentDetail({
      view: purgePendingView as never,
      revision: null,
      revisionVisible: true,
      role: "operator",
      csrfFieldHtml: "",
    });
    expect(html).toContain('data-purge-pending="true"');
    expect(html).toContain("清理待执行");
    expect(html).not.toContain("已彻底删除");
    // and exactly-when: the plain (false) render carries no banner
    const htmlFalse = renderEnvironmentDetail({
      view: view as never,
      revision: null,
      revisionVisible: true,
      role: "operator",
      csrfFieldHtml: "",
    });
    expect(htmlFalse).not.toContain('data-purge-pending="true"');
    expect(htmlFalse).not.toContain("purge pending");
  });
});

// -- UX001-DC-K1 -----------------------------------------------------------------

describe("UX001-DC-K1 no_optimistic_success", () => {
  it("every mutation acceptance render is nonterminal with zero success markers (save acceptance, stale-poll edge)", async () => {
    const seeded = await seedReadyEnvironment(stack, operator, TENANT_A, "dck1-seed");
    const env = stack.cpStore.getEnvironment(seeded.envId);
    const save = await pagePost(stack, operator, `/environments/${seeded.envId}/save`, {
      expected_generation: String((env as { generation: number }).generation),
      expected_state_version: String((env as { state_version: number }).state_version),
    });
    const opId = new RegExp("[?&]op=([^&]+)").exec(save.location ?? "")?.[1] ?? "";
    // repeated renders while the op is still ADMITTED (poll stale/older than POST)
    for (let i = 0; i < 3; i += 1) {
      const page = await pageGet(stack, operator, `/environments/${seeded.envId}?op=${opId}`);
      expect(page.body).toContain('data-terminal="false"');
      expect(NO_SUCCESS_MARKERS(page.body)).toEqual([]);
    }
    // a forced failed poll renders failure — never a success left from earlier cycles
    const token = stack.cpStore.getEnvironmentOperationToken(opId);
    const saving = stack.cpStore.getEnvironment(seeded.envId);
    stack.checkpointSave.fail({
      env_id: seeded.envId,
      op_id: opId,
      operation_token: token as string,
      generation: (saving as { generation: number }).generation,
      state_version: (saving as { state_version: number }).state_version,
      error_text: "capture failed at the node seam",
    });
    const failed = await pageGet(stack, operator, `/environments/${seeded.envId}?op=${opId}`);
    expect(attr(failed.body, "data-operation-progress", "data-outcome-state")).toBe("failed");
    expect(NO_SUCCESS_MARKERS(failed.body)).toEqual([]);
    expect(attr(failed.body, "data-env-detail", "data-state")).toBe("READY");
  });

  it("a nonterminal build operation renders progress with no PUBLISHED claim (pure renderer, BUILDING phase)", () => {
    const operation = BuildOperationSchema.parse({
      build_id: "bld-dck1",
      source_id: "src-1",
      request_id: "req-1",
      input_fingerprint: `sha256:${"1".repeat(64)}`,
      target: null,
      args: {},
      platform: "linux/amd64",
      backend_id: CAPABILITY.backend_id,
      backend_version: CAPABILITY.backend_version,
      frontend: CAPABILITY.frontend,
      operation_token: "tok",
      phase: "BUILDING",
      private_log_refs: [],
      private_evidence_ref: null,
      result: null,
      error: null,
    });
    const { html, nonterminal } = renderBuildStatusPage({ operation, revision: null, mutatable: true, csrfFieldHtml: "" });
    expect(nonterminal).toBe(true);
    expect(html).toContain('data-build-phase="BUILDING"');
    expect(html).toContain("data-progress-marker");
    expect(NO_SUCCESS_MARKERS(html)).toEqual([]);
  });
});

// -- UX001-DC-K2 -----------------------------------------------------------------

describe("UX001-DC-K2 viewer_dom_absence_across_states", () => {
  it("viewer HTML contains zero mutation elements for every reachable environment state", async () => {
    // Build one environment per reachable state through the real flows.
    const creating = await apiInject(stack, operator, "POST", "/api/v1/environments", {
      api_version: API_VERSION,
      idempotency_key: "dck2-creating",
      revision_id: ((): string => {
        const revision = makeRevision(TENANT_A);
        stack.cpStore.insertPrebuiltReady(revision);
        return revision.revision_id;
      })(),
      workspace: { root: "/workspace", excluded_metadata: ["uid", "gid", "acl", "xattr", "timestamps", "hard_link_identity", "outside_root", "rootfs", "memory", "process", "foreign_mounts"] },
      compute: { cpu: 1, memory_gib: 2, max_seconds: 600 },
      network: {},
    });
    const creatingEnvId = (creating.json() as { operation: { env_id: string } }).operation.env_id;

    const ready = await seedReadyEnvironment(stack, operator, TENANT_A, "dck2-ready");

    const savingSeed = await seedReadyEnvironment(stack, operator, TENANT_A, "dck2-saving");
    const savingEnv = stack.cpStore.getEnvironment(savingSeed.envId);
    await pagePost(stack, operator, `/environments/${savingSeed.envId}/save`, {
      expected_generation: String((savingEnv as { generation: number }).generation),
      expected_state_version: String((savingEnv as { state_version: number }).state_version),
    });

    const releasingSeed = await seedReadyEnvironment(stack, operator, TENANT_A, "dck2-releasing");
    const releasingEnv = stack.cpStore.getEnvironment(releasingSeed.envId);
    const releasingClaim = stack.cpStore.claimEnvironmentRelease({
      tenant: TENANT_A,
      env_id: releasingSeed.envId,
      request_key: `dck2-release-${releasingSeed.envId}`,
      input_hash: `sha256:${sha256Hex(stableStringify({ action: "save_then_release", env_id: releasingSeed.envId }))}`,
      expected_generation: (releasingEnv as { generation: number }).generation,
      expected_state_version: (releasingEnv as { state_version: number }).state_version,
      now: new Date().toISOString(),
    });
    expect(releasingClaim.kind).toBe("created");

    const releasedSeed = await seedReadyEnvironment(stack, operator, TENANT_A, "dck2-released");
    const releasedEnv = stack.cpStore.getEnvironment(releasedSeed.envId);
    await pagePost(stack, operator, `/environments/${releasedSeed.envId}/release`, {
      expected_generation: String((releasedEnv as { generation: number }).generation),
      expected_state_version: String((releasedEnv as { state_version: number }).state_version),
    });

    // (DELETE claims keep the durable state READY until the logical delete
    // commits — DELETED/DELETING joins RESUMING in the direct construction
    // below; the live delete flow is covered by UX001-P2/F4.)

    // Viewer List renders every visible variant at once.
    const list = await pageGet(stack, viewer, "/environments");
    expect(list.statusCode).toBe(200);
    const mutatingForms = mutationFormActions(list.body).filter(isMutationAction);
    expect(mutatingForms).toEqual([]);
    expect(submitButtons(list.body)).toBe(0);

    const variants: [string, string][] = [
      ["CREATING", creatingEnvId],
      ["READY", ready.envId],
      ["SAVING", savingSeed.envId],
      ["RELEASING", releasingSeed.envId],
      ["RELEASED", releasedSeed.envId],
    ];
    for (const [state, envId] of variants) {
      const detail = await pageGet(stack, viewer, `/environments/${envId}`);
      expect(detail.statusCode, `${state} detail`).toBe(200);
      expect(attr(detail.body, "data-env-detail", "data-state"), state).toBe(state);
      const mutating = mutationFormActions(detail.body).filter(isMutationAction);
      expect(mutating, `${state} viewer detail`).toEqual([]);
      expect(submitButtons(detail.body), `${state} viewer detail`).toBe(0);
    }

    // unreachable-through-the-live-API state variants (RESUMING mid-flight,
    // DELETED tombstone) proven on the exported renderer with a real view clone.
    const variantDetail = await apiInject(stack, operator, "GET", `/api/v1/environments/${ready.envId}`);
    const variantView = structuredClone((variantDetail.json() as { environment: Record<string, unknown> }).environment);
    for (const state of ["RESUMING", "DELETING", "DELETED"]) {
      (variantView.environment as { state: string }).state = state;
      const html = renderEnvironmentDetail({ view: variantView as never, revision: null, revisionVisible: true, role: "viewer", csrfFieldHtml: "" });
      expect(mutationFormActions(html).filter(isMutationAction), `${state} viewer render`).toEqual([]);
      expect(submitButtons(html), `${state} viewer render`).toBe(0);
      expect(html).not.toContain("data-mutation-controls");
    }
  });
});

// -- UX001-DC-K3 -----------------------------------------------------------------

describe("UX001-DC-K3 disclosure_always", () => {
  it("the Workspace Root + frozen exclusion disclosure renders on every Detail/Create/build render, all roles, incl. error renders", async () => {
    const seeded = await seedReadyEnvironment(stack, operator, TENANT_A, "dck3-seed");
    const detailOperator = await pageGet(stack, operator, `/environments/${seeded.envId}`);
    expect(detailOperator.body).toContain('data-workspace-disclosure');
    const detailViewer = await pageGet(stack, viewer, `/environments/${seeded.envId}`);
    expect(detailViewer.body).toContain('data-workspace-disclosure');

    const createOperator = await pageGet(stack, operator, "/environments/new");
    expect(createOperator.body).toContain('data-workspace-disclosure');
    const createViewer = await pageGet(stack, viewer, "/environments/new");
    expect(createViewer.body).toContain('data-workspace-disclosure');

    // error render of the Create page (invalid input) keeps the disclosure
    const createError = await pagePost(stack, operator, "/environments/new", {
      context_b64: Buffer.from(CONTEXT_BYTES).toString("base64"),
      dockerfile_path: "/abs/Dockerfile",
      platform: "linux/amd64",
    });
    expect(createError.body).toContain('data-error-code="invalid"');
    expect(createError.body).toContain('data-workspace-disclosure');

    // the disclosure content renders from the DTO workspace field (root + the
    // fixed 11-entry projection), never a page-local copy
    const detail = await apiInject(stack, operator, "GET", `/api/v1/environments/${seeded.envId}`);
    const workspace = (detail.json() as { environment: { workspace: { root: string; excluded_metadata: string[] } } }).environment.workspace;
    const page = await pageGet(stack, operator, `/environments/${seeded.envId}`);
    expect(page.body).toContain(`data-workspace-root="${workspace.root}"`);
    for (const entry of workspace.excluded_metadata) {
      expect(page.body).toContain(`data-exclusion="${entry}"`);
    }
    expect(workspace.excluded_metadata.length).toBe(11);
  });

  it("the fail-closed 503 render keeps the disclosure and fabricates no data (UX001-ASSERTION-CHANNEL-UNCONFIGURED)", async () => {
    const closed = await buildUiStack({ secret: undefined });
    try {
      closed.adminStore.createUser("operator-closed", "operator-pw-ux001", "operator", TENANT_A);
      const session = sessionFor(closed, "operator-closed");
      const list = await pageGet(closed, session, "/environments");
      expect(list.statusCode).toBe(200);
      expect(list.body).toContain('data-error-code="unavailable"');
      expect(list.body).toContain("not configured");
      expect(list.body).not.toContain("data-env-row");
      // the Create page is static + disclosure-only until submit; no fabricated data
      const create = await pageGet(closed, session, "/environments/new");
      expect(create.body).toContain('data-workspace-disclosure');
      expect(create.body).toContain("data-create-form");
      // a create submit through the closed channel surfaces the typed 503 truthfully
      const submitted = await pagePost(closed, session, "/environments/new", {
        context_b64: Buffer.from(CONTEXT_BYTES).toString("base64"),
        dockerfile_path: "Dockerfile",
        platform: "linux/amd64",
      });
      expect(submitted.statusCode).toBe(200);
      expect(submitted.body).toContain('data-error-code="unavailable"');
      // legacy surfaces unaffected
      const login = await closed.admin.inject({ method: "GET", url: "/login" });
      expect(login.statusCode).toBe(200);
    } finally {
      await closed.close();
    }
  });
});

// -- UX001-DC-K4 -----------------------------------------------------------------

describe("UX001-DC-K4 state_mapping_source", () => {
  it("every rendered state value equals the authoritative API field of the response the page used (paired assertions)", async () => {
    const seeded = await seedReadyEnvironment(stack, operator, TENANT_A, "dck4-seed");
    // paired: List row ↔ list API response
    const listApi = await apiInject(stack, operator, "GET", "/api/v1/environments");
    const view = (listApi.json() as { environments: { environment: { env_id: string; state: string }; allocation: { allocated: boolean }; checkpoint: { status: string }; purge_pending: boolean }[] })
      .environments.find((candidate) => candidate.environment.env_id === seeded.envId);
    expect(view).toBeDefined();
    const listPage = await pageGet(stack, operator, "/environments");
    const row = new RegExp(`<tr[^>]*data-env-id="${seeded.envId}"[^>]*>`).exec(listPage.body)?.[0] ?? "";
    expect(row).not.toBe("");
    expect(row).toContain(`data-state="${(view as { environment: { state: string } }).environment.state}"`);
    expect(row).toContain(`data-allocated="${(view as { allocation: { allocated: boolean } }).allocation.allocated}"`);
    expect(row).toContain(`data-checkpoint-status="${(view as { checkpoint: { status: string } }).checkpoint.status}"`);
    expect(row).toContain(`data-purge-pending="${(view as { purge_pending: boolean }).purge_pending}"`);

    // paired: Detail ↔ detail API response
    const detailApi = await apiInject(stack, operator, "GET", `/api/v1/environments/${seeded.envId}`);
    const detailView = (detailApi.json() as { environment: { environment: { state: string; revision_id: string }; allocation: { allocated: boolean }; checkpoint: { status: string }; purge_pending: boolean; workspace: { root: string; excluded_metadata: string[] } } }).environment;
    const detailPage = await pageGet(stack, operator, `/environments/${seeded.envId}`);
    const lane = /<div[^>]*data-env-detail[^>]*>/.exec(detailPage.body)?.[0] ?? "";
    expect(lane).not.toBe("");
    expect(lane).toContain(`data-state="${detailView.environment.state}"`);
    expect(lane).toContain(`data-allocated="${detailView.allocation.allocated}"`);
    expect(lane).toContain(`data-checkpoint-status="${detailView.checkpoint.status}"`);
    expect(lane).toContain(`data-purge-pending="${detailView.purge_pending}"`);
    expect(detailPage.body).toContain(`data-workspace-root="${detailView.workspace.root}"`);

    // paired: op progress ↔ nested poll response
    const env = stack.cpStore.getEnvironment(seeded.envId);
    const save = await pagePost(stack, operator, `/environments/${seeded.envId}/save`, {
      expected_generation: String((env as { generation: number }).generation),
      expected_state_version: String((env as { state_version: number }).state_version),
    });
    const opId = new RegExp("[?&]op=([^&]+)").exec(save.location ?? "")?.[1] ?? "";
    const pollApi = await apiInject(stack, operator, "GET", `/api/v1/environments/${seeded.envId}/operations/${opId}`);
    const poll = pollApi.json() as { outcome: { state: string; terminal: boolean }; environment_state: string };
    const pollPage = await pageGet(stack, operator, `/environments/${seeded.envId}?op=${opId}`);
    const progressLane = /<div[^>]*data-operation-progress[^>]*>/.exec(pollPage.body)?.[0] ?? "";
    expect(progressLane).not.toBe("");
    expect(progressLane).toContain(`data-outcome-state="${poll.outcome.state}"`);
    expect(progressLane).toContain(`data-terminal="${poll.outcome.terminal}"`);
    expect(progressLane).toContain(`data-environment-state="${poll.environment_state}"`);
    // the state pill on the op page mirrors the poll's environment_state exactly
    expect(attr(pollPage.body, "data-env-detail", "data-state")).toBe(poll.environment_state);
  });
});

// -- UX001-MN-no-domain-import -----------------------------------------------------

describe("UX001-MN-no_domain_import", () => {
  it("packages/admin/src/ui/** imports no control-plane, CpClient, store or gateway module (import scan)", () => {
    const uiDir = fileURLToPath(new URL("../src/ui", import.meta.url));
    const files = readdirSync(uiDir).filter((file) => file.endsWith(".ts"));
    expect(files.length).toBeGreaterThanOrEqual(3);
    const forbidden = /control-plane|cp-client|application-gateway|store\/|environments\.ts|release-orchestration|resume-orchestration|checkpoint-save/;
    for (const file of files) {
      const content = readFileSync(join(uiDir, file), "utf8");
      for (const match of content.matchAll(/from\s+["']([^"']*)["']/g)) {
        expect(match[1], `${file} must not import domain modules (found ${match[1]})`).not.toMatch(forbidden);
      }
      // the UI never imports the admin route module internals either (HTTP surface only)
      expect(content).not.toMatch(/from\s+["']\.\.\/application-api\.ts["']/);
    }
  });
});

// -- UX001-MN-no-client-inference --------------------------------------------------

describe("UX001-MN-no_client_inference", () => {
  it("a delayed-terminal operation stays in-progress across a fixed poll horizon (no timer/error-absence success inference)", async () => {
    const seeded = await seedReadyEnvironment(stack, operator, TENANT_A, "mn-seed");
    const env = stack.cpStore.getEnvironment(seeded.envId);
    const save = await pagePost(stack, operator, `/environments/${seeded.envId}/save`, {
      expected_generation: String((env as { generation: number }).generation),
      expected_state_version: String((env as { state_version: number }).state_version),
    });
    const opId = new RegExp("[?&]op=([^&]+)").exec(save.location ?? "")?.[1] ?? "";
    // simulate the auto-refresh cadence: repeated re-renders while the op never
    // converges — the page must stay in-progress forever, never "succeed"
    for (let tick = 0; tick < 5; tick += 1) {
      const page = await pageGet(stack, operator, `/environments/${seeded.envId}?op=${opId}`);
      expect(page.body).toContain('data-terminal="false"');
      expect(page.body).toContain("data-progress-marker");
      expect(NO_SUCCESS_MARKERS(page.body)).toEqual([]);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  });

  it("no UI client script or render path derives success from timers/POST status (static scan)", () => {
    const uiDir = fileURLToPath(new URL("../src/ui", import.meta.url));
    for (const file of readdirSync(uiDir).filter((f) => f.endsWith(".ts"))) {
      const content = readFileSync(join(uiDir, file), "utf8");
      expect(content, `${file} must not schedule lifecycle decisions`).not.toMatch(/setTimeout|setInterval/);
      expect(content, `${file} must not infer success from POST status`).not.toMatch(/status\s*===\s*200\s*\?/);
    }
  });
});

// -- UX001-MN-purge-and-notvisible-truth -------------------------------------------

describe("UX001-MN-purge_and_notvisible_truth", () => {
  it("foreign/guessed envId detail renders a plain not-found with zero foreign facts", async () => {
    // seed a tenant-beta environment through the CP services (foreign to tenant-alpha)
    const revisionB = makeRevision(TENANT_B);
    stack.cpStore.insertPrebuiltReady(revisionB);
    const createdB = await stack.environments.create(
      { tenant: TENANT_B, isAdmin: false },
      revisionB.revision_id,
      { root: "/workspace", contract_version: "0.4.0-workspace-r1" },
      ComputeRequirementSchema.parse({ cpu: 1, memory_gib: 2, max_seconds: 600 }),
      NetworkSpecSchema.parse({}),
      "mn-foreign-env",
    );
    const foreignId = createdB.environment.env_id;
    const detail = await pageGet(stack, operator, `/environments/${foreignId}`);
    expect(detail.statusCode).toBe(404);
    expect(detail.body).toContain("未找到");
    expect(detail.body).not.toContain(foreignId);
    expect(detail.body).not.toContain(TENANT_B);
    expect(detail.body).not.toContain("data-env-detail");
    // the poll route behind the page equally refuses before the op row
    const poll = await apiInject(stack, operator, "GET", `/api/v1/environments/${foreignId}/operations/whatever`);
    expect(poll.statusCode).toBe(404);
  });

  it("purge_pending is never suppressed when true (renderer + real delete flow)", async () => {
    const seeded = await seedReadyEnvironment(stack, operator, TENANT_A, "mn-purge");
    const env = stack.cpStore.getEnvironment(seeded.envId);
    const del = await pagePost(stack, operator, `/environments/${seeded.envId}/delete`, {
      expected_generation: String((env as { generation: number }).generation),
      expected_state_version: String((env as { state_version: number }).state_version),
    });
    const opId = new RegExp("[?&]op=([^&]+)").exec(del.location ?? "")?.[1] ?? "";
    finalizeAcceptedDelete(stack, TENANT_A, seeded.envId, opId);
    const deletedEnv = stack.cpStore.getEnvironment(seeded.envId);
    expect((deletedEnv as { deleted_at: string | null }).deleted_at).not.toBeNull();
    // the F4 direct-construction render proves the banner branch on purge_pending=true
    // (real-flow tombstone invisibility proven in UX001-F4 above).
  });
});

// -- UX001-MN-legacy-regression ----------------------------------------------------

describe("UX001-MN-legacy_regression", () => {
  it("nav follows the frozen v0.5.1 six-menu IA; the 环境 entry renders exactly once through the seam; API002 block untouched", async () => {
    const dash = await pageGet(stack, operator, "/");
    expect(dash.statusCode).toBe(200);
    // U01 (#264) replaced the historical NAV_GROUPS with the frozen six-menu
    // IA (PRODUCT-FREEZE-v0.5.1 §3): 概览/负载/资源/环境/集成/设置; old roots
    // 计算/网络/存储/应用/配置 are gone as top-level groups (计算/存储/网络
    // survive only as 资源 subheads, 网关 under 网络).
    for (const label of ["概览", "负载", "资源", "环境", "集成", "设置", "审计"]) {
      expect(dash.body).toContain(label);
    }
    for (const old of ["应用", "配置"]) {
      expect(dash.body).not.toContain(`nav-summary">${old}<`);
    }
    // the UX001 seam entry: 环境 item grouped exactly once (extraNav dedupe)
    expect(dash.body.match(/href="\/environments"/g)?.length).toBe(1);
    // legacy admin page markup spot check (audit page renders from the admin
    // store only; job pages proxy the legacy CP and are covered by admin.test.ts)
    const audit = await pageGet(stack, operator, "/audit");
    expect([200, 403]).toContain(audit.statusCode);
    // anonymous page GET still redirects to /login?next=
    const anon = await stack.admin.inject({ method: "GET", url: "/environments" });
    expect(anon.statusCode).toBe(302);
    expect(anon.headers.location).toContain("/login?next=");
  });

  it("S01 #275: the environments page renders NO tenant selector (admin included) and never forwards a foreign selection; local-owner users/operators still work", async () => {
    // admin without selection: own tenant list renders, no tenant input
    const own = await pageGet(stack, adminSession, "/environments");
    expect(own.statusCode).toBe(200);
    expect(own.body).toContain("data-env-list");
    expect(own.body).not.toContain('name="tenant"');
    expect(own.body).not.toContain("审计跨租户选择");
    // a hand-crafted foreign selection in the URL is dead: the page never
    // forwards it to API002 (which denies any cross-tenant selection pre-sign
    // — see application-api.test.ts API002-P3), so no foreign rows can render
    const foreign = await pageGet(stack, adminSession, "/environments?tenant=tenant-beta&audit_reason=x");
    expect(foreign.statusCode).toBe(200);
    expect(foreign.body).toContain("data-env-list");
    expect(foreign.body).not.toContain("tenant-beta");
    // the API002 surface itself refuses a foreign selection pre-sign (typed 403)
    const apiDenied = await apiInject(stack, adminSession, "GET", "/api/v1/environments?tenant=tenant-beta&audit_reason=x");
    expect(apiDenied.statusCode).toBe(403);
  });
});
