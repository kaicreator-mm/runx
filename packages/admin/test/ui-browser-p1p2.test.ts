/**
 * UX001 browser pass — binding Q3-A: ONE real headless-chromium run over the
 * P1/P2 journeys with screenshots (dispatch v0.4-UX001-B1, #129).
 *
 * NOT part of the default gates: this file is skipped unless UX001_BROWSER_RUN
 * is set (the five gates run the fastify-inject toolchain of
 * ui-environments.test.ts; this file runs on demand for the evidence pass —
 * see verify/v0.4-ux001/run-20261006-b1/06-browser-p1p2.txt). The stack is the
 * same real two-process topology (loopback CP gateway + listening admin app);
 * the browser drives ONLY the real HTTP surface as an operator user (real
 * login form, real session cookie, real form POSTs, real auto-refresh
 * re-render channel via page.reload()).
 *
 * Screenshots land in UX001_SHOT_DIR (evidence dir for the recorded run;
 * os.tmpdir() default so a stray run never writes the repository).
 */
import { mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";
import type { FastifyInstance } from "fastify";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { chromium } from "playwright";
import type { Browser, Page } from "playwright";
import {
  CheckpointDescriptorSchema,
  CheckpointPublicationAttemptSchema,
  DurableCheckpointBackingSchema,
  EnvironmentIdleFactsSchema,
  ManifestDigestSchema,
  ManifestMediaTypeSchema,
  RuntimeOwnerSchema,
  RuntimeRevisionRecordSchema,
  buildInputFingerprint,
  sha256Hex,
  stableStringify,
} from "@ecf/contracts";
import type { BuildBackendCapability, BuildRequest, RuntimeOwner, RuntimeRevisionRecord, StorageObjectMeta } from "@ecf/contracts";
import { createAdminServer } from "../src/server.ts";
import type { AdminServerConfig } from "../src/server.ts";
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

const RUN = process.env.UX001_BROWSER_RUN != null && process.env.UX001_BROWSER_RUN !== "";
const SHOT_DIR = process.env.UX001_SHOT_DIR ?? join(tmpdir(), "ux001-browser-shots");

const TENANT_A = "tenant-alpha";
const SECRET = "ux001-browser-shared-secret-0123456789abcdef";
const BOOTSTRAP_PW = "bootstrap-pw-ux001-browser";
const INC = "agent-inc-ux001-browser";
const GATE = {
  resolverIps: ["10.0.0.2"],
  proxyEndpoints: [],
  internalCidrs: ["10.0.0.0/8"],
  metadataEndpoints: [],
  enforcerId: "env003-enforcer",
  enforcerRevision: "n001-r1",
  heartbeatTimeoutMs: 3000,
};
const DIGEST = ManifestDigestSchema.parse(`sha256:${"e".repeat(64)}`);
const MEDIA = ManifestMediaTypeSchema.parse("application/vnd.oci.image.manifest.v1+json");
const CAPABILITY: BuildBackendCapability = {
  backend_id: "buildkit-ux001-browser",
  backend_version: "0.26.0",
  frontend: "dockerfile.v1",
  secret_references: true,
  supported_platforms: ["linux/amd64"],
};
const ARCHIVE_SHA = "a".repeat(64);
const MANIFEST_SHA = "b".repeat(64);
const IDLE = { shell_parent_exited: true, owned_descendants_reaped: true, owned_container_reaped: true, gate_torn_down: true };
const CONTEXT_BYTES = new TextEncoder().encode("ux001-browser-context\nFROM node:24\nRUN echo browser-built\n");
const CONTEXT_B64 = Buffer.from(CONTEXT_BYTES).toString("base64");
const OPERATOR_USER = "operator-browser";
const OPERATOR_PW = "operator-pw-ux001-browser";

const fakeVerifier: RuntimeManifestVerifier = {
  verify(_input: RuntimeManifestVerificationInput): RuntimeManifestVerificationResult {
    return {
      verified: true,
      repository: "registry.example.test/runx/runtime",
      manifest_digest: DIGEST,
      manifest_media_type: MEDIA,
      platform: "linux/amd64",
      evidence_ref: "evidence/ux001-browser-verify.json",
    };
  },
};

class FakeBuildBackend {
  async execute(request: BuildRequest, capability: BuildBackendCapability): Promise<unknown> {
    return {
      kind: "SUCCEEDED_PUBLISHED",
      repository: "registry.example.test/runx/runtime",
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
      provenance_ref: "evidence/ux001-browser-provenance.json",
      log_ref: "evidence/ux001-browser-build.log",
    };
  }
}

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
      node_id: "node-ux001-browser-1",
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

class BrowserStorage {
  readonly scheme = "mem" as const;
  readonly objects = new Map<string, Uint8Array>();
  async put(key: string, data: Uint8Array): Promise<StorageObjectMeta> {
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
  async getSignedUrl(): Promise<string | undefined> {
    return undefined;
  }
}

interface BrowserStack {
  admin: FastifyInstance;
  adminStore: ReturnType<typeof createAdminServer>["store"];
  cpApp: FastifyInstance;
  cpStore: SqliteStore;
  environments: EnvironmentService;
  checkpointSave: CheckpointSaveService;
  revisions: RuntimeRevisionService;
  owners: Map<string, RuntimeOwner>;
  baseUrl: string;
  close: () => Promise<void>;
}

let seq = 0;
function nextId(prefix: string): string {
  seq += 1;
  return `${prefix}-${seq.toString(36).padStart(4, "0")}`;
}

function makeOwner(envId: string, generation: number, ownerId = nextId("own"), allocationId = `pool-${ownerId}`): RuntimeOwner {
  return RuntimeOwnerSchema.parse({
    owner_id: ownerId,
    env_id: envId,
    generation,
    allocation: { kind: "fixed_pool", allocation_id: allocationId },
    node_id: "node-ux001-browser-1",
    agent_incarnation_id: INC,
    materialization_id: `mat-${ownerId}`,
    actual_digest: DIGEST,
    workspace_instance: `ws-${ownerId}`,
    capability_id: "env-cap-ux001",
    enforcer_id: "enforcer-ux001",
    ended_at: null,
  });
}

async function buildBrowserStack(): Promise<BrowserStack> {
  const cpStore = new SqliteStore(":memory:");
  const revisions = new RuntimeRevisionService({ store: cpStore, backend: new FakeBuildBackend(), capability: CAPABILITY, verifier: fakeVerifier });
  const allocator = new FakeAllocator(cpStore);
  const environments = new EnvironmentService({ store: cpStore, revisions, allocations: allocator as unknown as AllocationManager });
  const registry = new EnvironmentAgentRegistry({ store: cpStore, environments, gate: GATE });
  const release = new ReleaseOrchestrationService({ store: cpStore, registry, environments, allocator: allocator as unknown as AllocationManager });
  const checkpointSave = new CheckpointSaveService({ store: cpStore, registry });
  const resume = new ResumeOrchestrationService({ store: cpStore, registry, environments, allocator: allocator as unknown as AllocationManager });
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
    return { status: "INSTALLED", checkpoint_id: command.checkpoint_id, target_root: `/wksp/restored-${command.owner_id}` };
  });
  registry.registerReleaseCheckpointCaptureHandler(async (command) => {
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
  const storage = new BrowserStorage();
  const owners = new Map<string, RuntimeOwner>();
  const gateway = createApplicationGateway({
    verifier: createHmacApplicationAssertionVerifier({ secret: SECRET }),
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
  const admin = createAdminServer({
    dbPath: ":memory:",
    controlPlaneUrl: `http://127.0.0.1:${address.port}`,
    bootstrapPassword: BOOTSTRAP_PW,
    applicationAssertionSecret: SECRET,
  } as AdminServerConfig);
  await admin.app.listen({ host: "127.0.0.1", port: 0 });
  const adminAddress = admin.app.server.address() as AddressInfo;
  return {
    admin: admin.app,
    adminStore: admin.store,
    cpApp,
    cpStore,
    environments,
    checkpointSave,
    revisions,
    owners,
    baseUrl: `http://127.0.0.1:${adminAddress.port}`,
    close: async () => {
      await admin.app.close();
      admin.store.close();
      await cpApp.close();
      cpStore.close();
    },
  };
}

/** Seed a READY environment (same durable path as the inject suite). */
async function seedReady(stack: BrowserStack, tenant: string, keyPrefix: string): Promise<{ envId: string; opId: string; revisionId: string }> {
  seq += 1;
  const revision = RuntimeRevisionRecordSchema.parse({
    contract_version: "0.4.0-rt001-r1",
    revision_id: `rev-ux001-browser-${seq}`,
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
  stack.cpStore.insertPrebuiltReady(revision);
  const created = await stack.admin.inject({
    method: "POST",
    url: "/api/v1/environments",
    payload: JSON.stringify({
      api_version: "0.4.0-api001-r1",
      idempotency_key: `${keyPrefix}-create`,
      revision_id: revision.revision_id,
      workspace: { root: "/workspace", excluded_metadata: ["uid", "gid", "acl", "xattr", "timestamps", "hard_link_identity", "outside_root", "rootfs", "memory", "process", "foreign_mounts"] },
      compute: { cpu: 1, memory_gib: 2, max_seconds: 600 },
      network: {},
    }),
    headers: {
      authorization: `Bearer ${stack.adminStore.createApiToken("browser-op", "operator", tenant).token}`,
      "content-type": "application/json",
    },
  });
  expect(created.statusCode, created.body).toBe(200);
  const body = created.json() as { operation: { op_id: string; env_id: string } };
  const envId = body.operation.env_id;
  const opId = body.operation.op_id;
  const live = stack.cpStore.findLiveAllocation("environment", envId, 1);
  if (live == null) throw new Error("browser fixture live allocation missing");
  const owner = makeOwner(envId, 1, live.owner_id, live.allocation_id);
  stack.owners.set(`${envId}:${owner.owner_id}`, owner);
  const opToken = stack.cpStore.getEnvironmentOperationToken(opId);
  const environment = stack.cpStore.getEnvironment(envId);
  if (opToken == null || environment == null) throw new Error("browser fixture token/env missing");
  const ready = stack.environments.commitReady(
    { tenant, isAdmin: false },
    { envId, opId, operationToken: opToken, generation: 1, ownerId: null, stateVersion: environment.state_version },
    { owner, revisionId: revision.revision_id, actualDigest: DIGEST, rootMaterialized: true, enforcerReady: true },
  );
  if (ready.state !== "READY") throw new Error(`browser fixture env not READY: ${ready.state}`);
  return { envId, opId, revisionId: revision.revision_id };
}

describe.skipIf(!RUN)("UX001 browser P1/P2 (headless chromium, Q3-A)", () => {
  let stack: BrowserStack;
  let browser: Browser;
  let page: Page;

  beforeAll(async () => {
    mkdirSync(SHOT_DIR, { recursive: true });
    stack = await buildBrowserStack();
    stack.adminStore.createUser(OPERATOR_USER, OPERATOR_PW, "operator", TENANT_A);
    browser = await chromium.launch({ headless: true });
    const context = await browser.newContext();
    page = await context.newPage();
    page.on("dialog", (dialog) => void dialog.accept());
    // real login form → real session cookie
    await page.goto(`${stack.baseUrl}/login`);
    await page.fill('input[name="username"]', OPERATOR_USER);
    await page.fill('input[name="password"]', OPERATOR_PW);
    await Promise.all([page.waitForNavigation(), page.click('button[type="submit"]')]);
    expect(page.url()).not.toContain("/login");
  }, 240_000);

  afterAll(async () => {
    await browser?.close();
    await stack?.close();
  });

  const shot = (name: string) => join(SHOT_DIR, name);

  it(
    "UX001-P1: create form → build in progress → PUBLISHED → environment create → CREATING acceptance → terminal READY",
    async () => {
      // 1. Create form with the Workspace disclosure (K3)
      await page.goto(`${stack.baseUrl}/environments/new`);
      expect(await page.locator('[data-create-form]').count()).toBe(1);
      expect(await page.locator('[data-workspace-disclosure]').count()).toBe(1);
      await page.screenshot({ path: shot("p1-01-create-form.png"), fullPage: true });

      // 2. submit context + build inputs (real CTX1 upload → build create)
      await page.fill("#context-b64", CONTEXT_B64);
      await page.fill('input[name="dockerfile_path"]', "Dockerfile");
      await page.fill('input[name="platform"]', "linux/amd64");
      await Promise.all([page.waitForNavigation(), page.click('form[action="/environments/new"] button[type="submit"]')]);
      expect(page.url()).toMatch(/\/environments\/builds\//);

      // 3. build in progress (nonterminal PUSHING window — no success claim)
      await expect.poll(async () => await page.locator('[data-build-status]').getAttribute("data-build-phase")).toMatch(/BUILDING|PUSHING/);
      expect(await page.locator('[data-progress-marker]').count()).toBeGreaterThan(0);
      expect(await page.locator('[data-terminal="true"]').count()).toBe(0);
      await page.screenshot({ path: shot("p1-02-build-in-progress.png"), fullPage: true });

      // 4. drive the authoritative verification, reload (the auto-refresh
      //    channel): PUBLISHED + revision + the create form
      const buildId = page.url().split("/").pop() ?? "";
      const verified = await stack.revisions.verifyAndCommitReady({ tenant: TENANT_A, isAdmin: false }, buildId);
      expect(verified.kind).toBe("ready");
      await page.reload();
      await expect.poll(async () => await page.locator('[data-build-status]').getAttribute("data-build-phase")).toBe("PUBLISHED");
      await page.screenshot({ path: shot("p1-03-build-published.png"), fullPage: true });

      // 5. create the environment from the produced revision
      const revisionId = await page.locator("[data-revision-id]").getAttribute("data-revision-id");
      expect(revisionId).toBeTruthy();
      await Promise.all([page.waitForNavigation(), page.click('form[action="/environments"] button[type="submit"]')]);
      expect(page.url()).toMatch(/\/environments\/[^/]+\?op=/);

      // 6. acceptance render: CREATING in progress, zero success markers
      await expect.poll(async () => await page.locator('[data-env-detail]').getAttribute("data-state")).toBe("CREATING");
      expect(await page.locator('[data-progress-marker]').count()).toBeGreaterThan(0);
      expect(await page.locator('[data-terminal="true"]').count()).toBe(0);
      await page.screenshot({ path: shot("p1-04-env-creating.png"), fullPage: true });

      // 7. drive the durable CREATE to READY, reload: terminal READY
      const envId = /\/environments\/([^?]+)/.exec(page.url())?.[1] ?? "";
      const createOpId = /[?&]op=([^&]+)/.exec(page.url())?.[1] ?? "";
      const live = stack.cpStore.findLiveAllocation("environment", envId, 1);
      if (live == null) throw new Error("browser P1 live allocation missing");
      const owner = makeOwner(envId, 1, live.owner_id, live.allocation_id);
      stack.owners.set(`${envId}:${owner.owner_id}`, owner);
      const opToken = stack.cpStore.getEnvironmentOperationToken(createOpId);
      const envRow = stack.cpStore.getEnvironment(envId);
      if (opToken == null || envRow == null) throw new Error("browser P1 token/env missing");
      const ready = stack.environments.commitReady(
        { tenant: TENANT_A, isAdmin: false },
        { envId, opId: createOpId, operationToken: opToken, generation: 1, ownerId: null, stateVersion: envRow.state_version },
        { owner, revisionId: revisionId as string, actualDigest: DIGEST, rootMaterialized: true, enforcerReady: true },
      );
      expect(ready.state).toBe("READY");
      await page.reload();
      await expect.poll(async () => await page.locator('[data-env-detail]').getAttribute("data-state")).toBe("READY");
      await expect.poll(async () => await page.locator('[data-operation-progress]').getAttribute("data-outcome-state")).toBe("succeeded");
      await page.screenshot({ path: shot("p1-05-env-ready.png"), fullPage: true });
    },
    240_000,
  );

  it(
    "UX001-P2: Save → Save-then-Release → Resume → Delete with acceptance and terminal renders",
    async () => {
      const seeded = await seedReady(stack, TENANT_A, "p2-browser");
      const detailUrl = `${stack.baseUrl}/environments/${seeded.envId}`;
      await page.goto(detailUrl);
      await expect.poll(async () => await page.locator('[data-env-detail]').getAttribute("data-state")).toBe("READY");
      await page.screenshot({ path: shot("p2-00-detail-ready.png"), fullPage: true });

      // -- Save: acceptance (SAVING) then driven terminal succeeded
      const preSaveEnv = stack.cpStore.getEnvironment(seeded.envId);
      if (preSaveEnv == null) throw new Error("browser P2 env missing before save");
      await Promise.all([
        page.waitForNavigation(),
        page.click(`form[action="/environments/${seeded.envId}/save"] button[type="submit"]`),
      ]);
      await expect.poll(async () => await page.locator('[data-env-detail]').getAttribute("data-state")).toBe("SAVING");
      expect(await page.locator('[data-terminal="true"]').count()).toBe(0);
      await page.screenshot({ path: shot("p2-01-save-accepted.png"), fullPage: true });
      const saveOpId = /[?&]op=([^&]+)/.exec(page.url())?.[1] ?? "";
      // the FORM fence was rendered from the pre-claim row; the attempt fence
      // uses the post-claim SAVING row (same as completeAcceptedSave in the
      // inject suite)
      const preClaim = { generation: preSaveEnv.generation, stateVersion: preSaveEnv.state_version };
      const envBefore = stack.cpStore.getEnvironment(seeded.envId);
      if (envBefore == null) throw new Error("browser P2 env missing");
      const op = stack.cpStore.getEnvironmentOperation(saveOpId);
      const token = stack.cpStore.getEnvironmentOperationToken(saveOpId);
      if (op == null || token == null || op.pinned_checkpoint_id == null) throw new Error("browser P2 save op missing");
      const prefix = checkpointSaveStoragePrefix(TENANT_A, saveOpId, op.pinned_checkpoint_id);
      stack.checkpointSave.complete({
        attempt: CheckpointPublicationAttemptSchema.parse({
          tenant: TENANT_A,
          env_id: seeded.envId,
          expected_generation: preClaim.generation,
          expected_state_version: stack.cpStore.getEnvironment(seeded.envId)?.state_version ?? 0,
          expected_owner_id: envBefore.current_owner_id ?? "",
          expected_op_id: saveOpId,
          reserved_revision: (stack.cpStore.getEnvironment(seeded.envId)?.next_checkpoint_revision ?? 2) - 1,
          current_published_revision: 0,
          expected_archive_sha256: ARCHIVE_SHA,
          expected_archive_size_bytes: 128,
          expected_manifest_sha256: MANIFEST_SHA,
          expected_manifest_size_bytes: 64,
          idempotency_key: op.idempotency_key,
          input_hash: `sha256:${sha256Hex(stableStringify({ action: "save", env_id: seeded.envId, expected_generation: preClaim.generation, expected_state_version: preClaim.stateVersion }))}`,
        }),
        descriptor: CheckpointDescriptorSchema.parse({
          contract_version: "0.4.0-chk001-r1",
          checkpoint_id: op.pinned_checkpoint_id,
          tenant: TENANT_A,
          env_id: seeded.envId,
          checkpoint_revision: (stack.cpStore.getEnvironment(seeded.envId)?.next_checkpoint_revision ?? 2) - 1,
          workspace_contract_version: "0.4.0-workspace-r1",
          runtime: { revision_id: seeded.revisionId, platform: "linux/amd64", manifest_digest: DIGEST },
          archive: { sha256: ARCHIVE_SHA, size_bytes: 128, object_ref: { storage_key: `${prefix}archive.pax` } },
          manifest: { sha256: MANIFEST_SHA, size_bytes: 64, entry_count: 3, object_ref: { storage_key: `${prefix}manifest.json` } },
          produced_by: {
            op_id: saveOpId,
            owner_id: envBefore.current_owner_id ?? "",
            generation: preClaim.generation,
            state_version: stack.cpStore.getEnvironment(seeded.envId)?.state_version ?? 0,
          },
          committed_at: new Date().toISOString(),
        }),
        backing: DurableCheckpointBackingSchema.parse({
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
        }),
        idle: EnvironmentIdleFactsSchema.parse(IDLE),
        operation_token: token,
      });
      await page.reload();
      await expect.poll(async () => await page.locator('[data-operation-progress]').getAttribute("data-outcome-state")).toBe("succeeded");
      await expect.poll(async () => await page.locator('[data-env-detail]').getAttribute("data-state")).toBe("READY");
      await expect.poll(async () => await page.locator('[data-env-detail]').getAttribute("data-checkpoint-status")).toBe("current");
      await page.screenshot({ path: shot("p2-02-save-terminal.png"), fullPage: true });

      // -- Save-then-Release (contract label present; converges terminal RELEASED)
      expect(await page.locator(`form[action="/environments/${seeded.envId}/release"] button`).innerText()).toContain("Save-then-Release");
      await Promise.all([
        page.waitForNavigation(),
        page.click(`form[action="/environments/${seeded.envId}/release"] button[type="submit"]`),
      ]);
      await page.reload();
      await expect.poll(async () => await page.locator('[data-env-detail]').getAttribute("data-state")).toBe("RELEASED");
      await expect.poll(async () => await page.locator('[data-operation-progress]').getAttribute("data-outcome-state")).toBe("succeeded");
      await page.screenshot({ path: shot("p2-03-release-terminal.png"), fullPage: true });

      // -- Resume from the current checkpoint → terminal READY
      await Promise.all([
        page.waitForNavigation(),
        page.click(`form[action="/environments/${seeded.envId}/resume"] button[type="submit"]`),
      ]);
      const resumed = stack.cpStore.getEnvironment(seeded.envId);
      if (resumed == null) throw new Error("browser P2 env missing after resume");
      const resumedOwner = resumed.current_owner_id;
      const resumedLive = stack.cpStore.findLiveAllocation("environment", seeded.envId, resumed.generation);
      if (resumedOwner != null) {
        stack.owners.set(`${seeded.envId}:${resumedOwner}`, makeOwner(seeded.envId, resumed.generation, resumedOwner, resumedLive?.allocation_id ?? `pool-${resumedOwner}`));
      }
      await page.reload();
      await expect.poll(async () => await page.locator('[data-env-detail]').getAttribute("data-state")).toBe("READY");
      await page.screenshot({ path: shot("p2-04-resume-terminal.png"), fullPage: true });

      // -- Delete (confirm dialog auto-accepted) → acceptance, then logical
      //    delete terminal: absent from List, plain not-found
      await Promise.all([
        page.waitForNavigation(),
        page.click(`form[action="/environments/${seeded.envId}/delete"] button[type="submit"]`),
      ]);
      expect(await page.locator('[data-terminal="true"]').count()).toBe(0);
      await page.screenshot({ path: shot("p2-05-delete-accepted.png"), fullPage: true });
      const deleteOpId = /[?&]op=([^&]+)/.exec(page.url())?.[1] ?? "";
      const envNow = stack.cpStore.getEnvironment(seeded.envId);
      if (envNow == null) throw new Error("browser P2 env missing before finalize");
      const liveForDelete = stack.cpStore.findLiveAllocation("environment", seeded.envId, envNow.generation);
      if (liveForDelete != null) {
        stack.cpStore.updateAllocation(liveForDelete.allocation_id, { state: "released", release_outcome: "RELEASED" }, new Date().toISOString());
      }
      const deleteToken = stack.cpStore.getEnvironmentOperationToken(deleteOpId);
      if (deleteToken == null) throw new Error("browser P2 delete token missing");
      stack.environments.finalizeDelete(
        { tenant: TENANT_A, isAdmin: false },
        {
          envId: seeded.envId,
          opId: deleteOpId,
          operationToken: deleteToken,
          generation: envNow.generation,
          ownerId: envNow.current_owner_id ?? null,
          stateVersion: envNow.state_version,
        },
        { kind: "allocation_released", allocationId: liveForDelete?.allocation_id ?? "pool-none" },
        "PENDING",
      );
      await page.goto(`${stack.baseUrl}/environments`);
      expect(await page.locator(`[data-env-id="${seeded.envId}"]`).count()).toBe(0);
      await page.goto(detailUrl);
      expect((await page.locator("main").innerText())).toContain("未找到");
      await page.screenshot({ path: shot("p2-06-deleted-not-found.png"), fullPage: true });
    },
    240_000,
  );
});
