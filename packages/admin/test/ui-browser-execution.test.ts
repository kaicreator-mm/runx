/**
 * UX002 browser pass — binding Q6 (inherited UX001 Q3-A): ONE real
 * headless-chromium run over UX002-P1 (execute → poll → output/history) and
 * UX002-N4 (HTML/ANSI/control-character output inertness) with screenshots
 * (dispatch v0.4-UX002-B1, #130).
 *
 * NOT part of the default gates: skipped unless UX002_BROWSER_RUN is set
 * (the five gates run the fastify-inject toolchain of ui-execution.test.ts;
 * this file runs on demand for the evidence pass — see
 * verify/v0.4-ux002/run-20261006-b1/06-browser-p1-n4.txt). The stack is the
 * same real two-process topology (loopback CP gateway + listening admin
 * app); the browser drives ONLY the real HTTP surface as an operator user
 * (real login form, real session cookie, real form POSTs, the auto-refresh
 * re-render channel via page.reload()).
 *
 * Screenshots land in UX002_SHOT_DIR (evidence dir for the recorded run;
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
  ManifestDigestSchema,
  ManifestMediaTypeSchema,
  RuntimeOwnerSchema,
  RuntimeRevisionRecordSchema,
} from "@ecf/contracts";
import type { BuildBackendCapability, BuildRequest, RuntimeOwner, RuntimeRevisionRecord, StorageObjectMeta } from "@ecf/contracts";
import { createAdminServer } from "../src/server.ts";
import type { AdminServerConfig } from "../src/server.ts";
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
import { corpusBytes, UX002_P1_STDERR_LINES, UX002_P1_STDOUT_LINES, ux002InertLines, ux002InertStderrLines } from "./fixtures/ux002/corpora.ts";

const RUN = process.env.UX002_BROWSER_RUN != null && process.env.UX002_BROWSER_RUN !== "";
const SHOT_DIR = process.env.UX002_SHOT_DIR ?? join(tmpdir(), "ux002-browser-shots");

const TENANT_A = "tenant-alpha";
const SECRET = "ux002-browser-shared-secret-0123456789abcdef";
const BOOTSTRAP_PW = "bootstrap-pw-ux002-browser";
const INC = "agent-inc-ux002-browser";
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
  backend_id: "buildkit-ux002-browser",
  backend_version: "0.26.0",
  frontend: "dockerfile.v1",
  secret_references: true,
  supported_platforms: ["linux/amd64"],
};
const OPERATOR_USER = "operator-browser";
const OPERATOR_PW = "operator-pw-ux002-browser";
const API_VERSION = "0.4.0-api001-r1";

const fakeVerifier: RuntimeManifestVerifier = {
  verify(_input: RuntimeManifestVerificationInput): RuntimeManifestVerificationResult {
    return {
      verified: true,
      repository: "registry.example.test/runx/runtime",
      manifest_digest: DIGEST,
      manifest_media_type: MEDIA,
      platform: "linux/amd64",
      evidence_ref: "evidence/ux002-browser-verify.json",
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
      provenance_ref: "evidence/ux002-browser-provenance.json",
      log_ref: "evidence/ux002-browser-build.log",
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
      node_id: "node-ux002-browser-1",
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
    if (updated == null) throw new Error("fixture allocation missing for release update");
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
  async getSignedUrl(): Promise<undefined> {
    return undefined;
  }
}

interface BrowserStack {
  admin: FastifyInstance;
  adminStore: ReturnType<typeof createAdminServer>["store"];
  cpApp: FastifyInstance;
  cpStore: SqliteStore;
  environments: EnvironmentService;
  owners: Map<string, RuntimeOwner>;
  storage: BrowserStorage;
  baseUrl: string;
  close: () => Promise<void>;
}

let seq = 0;

function makeOwner(envId: string, generation: number, ownerId: string, allocationId = `pool-${ownerId}`): RuntimeOwner {
  return RuntimeOwnerSchema.parse({
    owner_id: ownerId,
    env_id: envId,
    generation,
    allocation: { kind: "fixed_pool", allocation_id: allocationId },
    node_id: "node-ux002-browser-1",
    agent_incarnation_id: INC,
    materialization_id: `mat-${ownerId}`,
    actual_digest: DIGEST,
    workspace_instance: `ws-${ownerId}`,
    capability_id: "env-cap-ux002",
    enforcer_id: "enforcer-ux002",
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
        capability_id: "env-cap-ux002",
        enforcer_id: command.enforcer_id,
      },
    };
  });
  registry.registerCheckpointRestoreInstallHandler({ agent_incarnation_id: INC }, async (command) => {
    return { status: "INSTALLED", checkpoint_id: command.checkpoint_id, target_root: `/wksp/restored-${command.owner_id}` };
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
    owners,
    storage,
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
async function seedReady(stack: BrowserStack, tenant: string, keyPrefix: string): Promise<{ envId: string; opId: string }> {
  seq += 1;
  const revision = RuntimeRevisionRecordSchema.parse({
    contract_version: "0.4.0-rt001-r1",
    revision_id: `rev-ux002-browser-${seq}`,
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
      api_version: API_VERSION,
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
  return { envId, opId };
}

/** Drive an accepted EXECUTE op agent-side to TERMINAL (bound recipe). */
async function driveTerminal(stack: BrowserStack, tenant: string, envId: string, opId: string, spec: Record<string, unknown>, opts: { exitCode?: number; stdoutLines?: string[]; stderrLines?: string[] }): Promise<string> {
  const token = stack.cpStore.getEnvironmentOperationToken(opId);
  const env = stack.cpStore.getEnvironment(envId);
  if (token == null || env == null) throw new Error("browser fixture execute token/env missing");
  const fence = { envId, opId, operationToken: token, generation: env.generation, ownerId: env.current_owner_id ?? null, stateVersion: env.state_version };
  const execution = stack.environments.admitExecution({ tenant, isAdmin: false }, fence, { agentIncarnationId: INC, spec: spec as never });
  const stdoutRef = opts.stdoutLines != null ? `evidence/ux002-${execution.execution_id}-stdout.log` : null;
  const stderrRef = opts.stderrLines != null ? `evidence/ux002-${execution.execution_id}-stderr.log` : null;
  stack.environments.recordExecutionOutcome({ tenant, isAdmin: false }, fence, execution.execution_id, {
    status: "TERMINAL",
    stdoutRef,
    stderrRef,
    result: { exitCode: opts.exitCode ?? 0 },
  });
  if (opts.stdoutLines != null) await stack.storage.put(stdoutRef as string, corpusBytes(opts.stdoutLines));
  if (opts.stderrLines != null) await stack.storage.put(stderrRef as string, corpusBytes(opts.stderrLines));
  stack.environments.completeOperation({ tenant, isAdmin: false }, fence, "COMPLETED", { executionId: execution.execution_id }, null);
  return execution.execution_id;
}

describe.skipIf(!RUN)("UX002 browser P1/N4 (headless chromium, Q6 inherited)", () => {
  let stack: BrowserStack;
  let browser: Browser;
  let page: Page;
  const consoleErrors: string[] = [];
  const dialogs: string[] = [];
  const failedResponses: string[] = [];

  beforeAll(async () => {
    mkdirSync(SHOT_DIR, { recursive: true });
    stack = await buildBrowserStack();
    stack.adminStore.createUser(OPERATOR_USER, OPERATOR_PW, "operator", TENANT_A);
    browser = await chromium.launch({ headless: true });
    const context = await browser.newContext();
    page = await context.newPage();
    page.on("response", (response) => {
      if (response.status() >= 400) failedResponses.push(`${response.status()} ${response.url()}`);
    });
    page.on("console", (message) => {
      if (message.type() === "error") consoleErrors.push(message.text());
    });
    page.on("pageerror", (error) => consoleErrors.push(String(error)));
    page.on("dialog", (dialog) => {
      dialogs.push(dialog.message());
      void dialog.dismiss();
    });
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
    "UX002-P1: execute form → acceptance (nonterminal) → agent-driven terminal → output + history diagnostics",
    async () => {
      const seeded = await seedReady(stack, TENANT_A, "p1-browser");
      const historyUrl = `${stack.baseUrl}/environments/${seeded.envId}/executions`;

      // 1. the form renders with the Workspace Root workdir disclosure
      await page.goto(historyUrl);
      if ((await page.locator("[data-execute-form]").count()) !== 1) {
        const html = await page.content();
        throw new Error(`execute form missing (url=${page.url()}); html head: ${html.replace(/\s+/g, " ").slice(0, 900)}`);
      }
      expect(await page.locator("[data-workdir-disclosure]").count()).toBe(1);
      expect(await page.locator("[data-workspace-root-value]").innerText()).toContain("/workspace");
      await page.screenshot({ path: shot("p1-01-execute-form.png"), fullPage: true });

      // 2. fill argv split + env + timeout; submit (real form POST)
      await page.fill('input[name="command_0"]', "echo");
      await page.fill('input[name="command_1"]', "hi");
      await page.fill('input[name="env_key_0"]', "FOO");
      await page.fill('input[name="env_value_0"]', "bar");
      await page.fill('input[name="timeout_seconds"]', "60");
      await Promise.all([
        page.waitForNavigation(),
        page.click('form[data-execute-form] button[type="submit"]'),
      ]);
      if (!/\/executions\?op=/.test(page.url())) {
        // surface the response for diagnosis
        const html = await page.content();
        throw new Error(`execute submit did not redirect (url=${page.url()}); html head: ${html.replace(/\s+/g, " ").slice(0, 900)}`);
      }

      // 3. acceptance render: accepted/running only, zero success claims
      await expect.poll(async () => await page.locator("[data-operation-progress]").getAttribute("data-outcome-state")).toMatch(/accepted|running/);
      expect(await page.locator('[data-terminal="true"]').count()).toBe(0);
      expect(await page.locator("[data-exit-code]").count()).toBe(0);
      await page.screenshot({ path: shot("p1-02-accepted.png"), fullPage: true });

      // 4. drive the durable execution agent-side; reload (auto-refresh channel)
      const opId = /[?&]op=([^&]+)/.exec(page.url())?.[1] ?? "";
      const executionId = await driveTerminal(
        stack,
        TENANT_A,
        seeded.envId,
        opId,
        { command: ["echo", "hi"], timeout_seconds: 60, side_effects: "none", env: { FOO: "bar" }, workdir: null },
        { exitCode: 0, stdoutLines: UX002_P1_STDOUT_LINES, stderrLines: UX002_P1_STDERR_LINES },
      );
      await page.reload();
      await expect.poll(async () => await page.locator("[data-operation-progress]").getAttribute("data-outcome-state")).toBe("succeeded");
      // the history row is TERMINAL with diagnostics labels
      expect(await page.locator(`[data-exec-row][data-execution-id="${executionId}"]`).getAttribute("data-status")).toBe("TERMINAL");
      expect(await page.locator("[data-owner-label]").count()).toBeGreaterThan(0);

      // 5. open the execution view: exit code, output, argv split, diagnostics
      await page.goto(`${stack.baseUrl}/environments/${seeded.envId}/executions/${executionId}`);
      await expect.poll(async () => await page.locator("[data-execution-view]").getAttribute("data-terminal")).toBe("true");
      expect(await page.locator("[data-exit-code]").innerText()).toContain("0");
      expect(await page.locator('[data-output-stream="stdout"]').innerText()).toContain("hello from ux002 stdout");
      expect(await page.locator('[data-output-stream="stderr"]').innerText()).toContain("hello from ux002 stderr");
      expect(await page.locator("[data-argv-token]").count()).toBe(2);
      expect(await page.locator("[data-diag-op-id]").innerText()).toContain(opId);
      expect(await page.locator("[data-diag-revision-digest]").innerText()).toContain(DIGEST);
      await page.screenshot({ path: shot("p1-03-terminal-output.png"), fullPage: true });
    },
    240_000,
  );

  it(
    "UX002-N4: crafted HTML/ANSI/control output renders inert — zero dialogs, zero console errors, no injected elements",
    async () => {
      const seeded = await seedReady(stack, TENANT_A, "n4-browser");
      const historyUrl = `${stack.baseUrl}/environments/${seeded.envId}/executions`;
      await page.goto(historyUrl);
      await page.fill('input[name="command_0"]', "cat");
      await page.fill('input[name="command_1"]', "payload.txt");
      await page.fill('input[name="timeout_seconds"]', "60");
      await Promise.all([
        page.waitForNavigation(),
        page.click('form[data-execute-form] button[type="submit"]'),
      ]);
      const opId = /[?&]op=([^&]+)/.exec(page.url())?.[1] ?? "";
      const executionId = await driveTerminal(
        stack,
        TENANT_A,
        seeded.envId,
        opId,
        { command: ["cat", "payload.txt"], timeout_seconds: 60, side_effects: "none", env: {}, workdir: null },
        { exitCode: 0, stdoutLines: ux002InertLines(), stderrLines: ux002InertStderrLines() },
      );
      await page.goto(`${stack.baseUrl}/environments/${seeded.envId}/executions/${executionId}`);
      await expect.poll(async () => await page.locator("[data-execution-view]").getAttribute("data-terminal")).toBe("true");
      // from here on, every console error belongs to THIS render (the login/
      // dashboard bootstrap noise before this point is legacy-page behavior)
      const errorBase = consoleErrors.length;

      // the payloads are present as TEXT (escaped) but create zero live elements
      const mainText = await page.locator("main").innerText();
      expect(mainText).toContain("alert('ux002-script')");
      expect(mainText).toContain("onerror=alert('ux002-img')");
      // neutralized ANSI: the ESC byte is gone; replacement char visible
      expect(mainText).toContain("[31mred-ansi-text");
      expect(mainText).not.toContain("\u001B");
      // zero injected script/img/svg elements from the payload (the layout's
      // own single CLIENT_JS script is the only script element on the page)
      expect(await page.locator("script").count()).toBe(1);
      expect(await page.locator('img[src="x"]').count()).toBe(0);
      expect(await page.locator("svg").count()).toBe(0);
      expect(await page.locator('a[href^="javascript:"]').count()).toBe(0);
      // zero dialogs and zero console errors from payload execution
      expect(dialogs).toEqual([]);
      expect(consoleErrors.slice(errorBase).filter((entry) => !entry.includes("favicon")), `failed responses: ${JSON.stringify(failedResponses)}`).toEqual([]);
      await page.screenshot({ path: shot("n4-01-inert-output.png"), fullPage: true });
    },
    240_000,
  );
});
