/**
 * UX002 Execution / History UI — server-rendered page oracles over the real
 * admin HTTP surface (dispatch v0.4-UX002-B1, #130; bound pack
 * v0.4-UX002-fcd7eb4f-E1; toolchain per binding Q6 = inherited UX001 Q3:
 * vitest + fastify app.inject + structural DOM assertions as the inner loop
 * for EVERY oracle; the headless-chromium pass lives in
 * ui-browser-execution.test.ts).
 *
 * Every test names its bound TEST_MATRIX oracle ID. The stack is the real
 * two-process topology from application-api.test.ts / ui-environments.test.ts:
 * CP application gateway on a loopback listener, admin Fastify app with the
 * real fetch transport and a real assertion-channel secret. UI pages are
 * driven ONLY through their HTTP surface (fastify inject with session
 * cookies + _csrf, exactly what a browser sends); executions are driven
 * agent-side through the ENV003 service surface exactly as the bound
 * stack_construction note prescribes (op token → fence → admitExecution →
 * recordExecutionOutcome → storage.put → completeOperation).
 *
 * Oracles: UX002-P1, N1, N2, N3, N4, N4b, F1, UX002-DC-K1-no-optimistic-
 * success, DC-K1b-authoritative-status-equality, DC-K3-viewer-dom-absence,
 * DC-stale-current-binding, UX002-MN-no-domain-import, MN-no-client-inference,
 * MN-escape-everywhere, MN-transient-response-only, MN-legacy-regression, plus
 * the FAILURE_MATRIX rows UX002-CAS-STALE-STATE, UX002-EXECUTION-FAILED-RESULT,
 * UX002-LOG-STORAGE-UNCONFIGURED, UX002-LOG-CONTENT-UNREADABLE and
 * UX002-ASSERTION-CHANNEL-UNCONFIGURED.
 */
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import Fastify from "fastify";
import type { FastifyInstance } from "fastify";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  ComputeRequirementSchema,
  ManifestDigestSchema,
  ManifestMediaTypeSchema,
  NetworkSpecSchema,
  RuntimeOwnerSchema,
  RuntimeRevisionRecordSchema,
} from "@ecf/contracts";
import type { BuildBackendCapability, BuildRequest, RuntimeOwner, RuntimeRevisionRecord } from "@ecf/contracts";
import { createAdminServer } from "../src/server.ts";
import type { AdminServerConfig } from "../src/server.ts";
import { renderExecutionView, renderHistoryBody, renderHistoryTable } from "../src/ui/execution-pages.ts";
import { corpusBytes, UX002_P1_STDERR_LINES, UX002_P1_STDOUT_LINES, ux002InertLines, ux002InertStderrLines, ux002OverbudgetLines } from "./fixtures/ux002/corpora.ts";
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
const SECRET = "ux002-admin-suite-shared-secret-0123456789abcdef";
const BOOTSTRAP_PW = "bootstrap-pw-ux002-123";
const INC = "agent-inc-ux002-worker";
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
const DIGEST = ManifestDigestSchema.parse(`sha256:${"f".repeat(64)}`);
const MEDIA = ManifestMediaTypeSchema.parse("application/vnd.oci.image.manifest.v1+json");
const CAPABILITY: BuildBackendCapability = {
  backend_id: "buildkit-ux002-test",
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
// CP-side fakes (in-process; same seams as the UX001/API002 suites).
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
      node_id: "node-ux002-1",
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

class MapStorage {
  readonly scheme = "mem" as const;
  readonly objects = new Map<string, Uint8Array>();
  /** Refs whose getBytes throws (UX002-LOG-CONTENT-UNREADABLE probe). */
  readonly failRefs = new Set<string>();
  async put(key: string, data: Uint8Array): Promise<{ size_bytes: number }> {
    this.objects.set(key, data);
    return { size_bytes: data.byteLength };
  }
  async getBytes(key: string): Promise<Uint8Array | undefined> {
    if (this.failRefs.has(key)) throw new Error("fixture read failure for " + key);
    return this.objects.get(key);
  }
  async head(_key: string): Promise<undefined> {
    return undefined;
  }
  async getSignedUrl(key: string, _ttlSeconds: number, _mode: "read" | "write"): Promise<string | undefined> {
    return `https://oss.example.test/ux002/${encodeURIComponent(key)}?signature=FIXTURE-NEVER-USED`;
  }
  async delete(key: string): Promise<void> {
    this.objects.delete(key);
  }
  async list(): Promise<string[]> {
    return [...this.objects.keys()];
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
      evidence_ref: "evidence/ux002-verify.json",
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
      provenance_ref: "evidence/ux002-provenance.json",
      log_ref: "evidence/ux002-build.log",
    };
  }
}

interface UiStack {
  admin: FastifyInstance;
  adminStore: ReturnType<typeof createAdminServer>["store"];
  cpApp: FastifyInstance;
  cpStore: SqliteStore;
  environments: EnvironmentService;
  revisions: RuntimeRevisionService;
  storage: MapStorage | null;
  owners: Map<string, RuntimeOwner>;
  close: () => Promise<void>;
}

function makeRevision(tenant: string): RuntimeRevisionRecord {
  seq += 1;
  return RuntimeRevisionRecordSchema.parse({
    contract_version: "0.4.0-rt001-r1",
    revision_id: `rev-ux002-${seq}`,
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
    node_id: "node-ux002-1",
    agent_incarnation_id: INC,
    materialization_id: `mat-${ownerId}`,
    actual_digest: DIGEST,
    workspace_instance: `ws-${ownerId}`,
    capability_id: "env-cap-ux002",
    enforcer_id: "enforcer-ux002",
    ended_at: null,
  });
}

async function buildUiStack(options: { secret?: string; withStorage?: boolean } = {}): Promise<UiStack> {
  const withStorage = options.withStorage !== false;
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
    storage: withStorage ? storage : undefined,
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
    revisions,
    storage: withStorage ? storage : null,
    owners,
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

async function pageGet(stack: UiStack, session: Session, path: string): Promise<{ statusCode: number; body: string; location?: string }> {
  const response = await stack.admin.inject({ method: "GET", url: path, headers: { cookie: session.cookie } });
  return { statusCode: response.statusCode, body: response.body, location: response.headers.location as string | undefined };
}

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
  const environment = stack.cpStore.getEnvironment(envId);
  if (opToken == null || environment == null) throw new Error("fixture op token/env missing");
  const ready = stack.environments.commitReady(
    { tenant, isAdmin: false },
    { envId, opId, operationToken: opToken, generation: 1, ownerId: null, stateVersion: environment.state_version },
    { owner, revisionId: revision.revision_id, actualDigest: DIGEST, rootMaterialized: true, enforcerReady: true },
  );
  if (ready.state !== "READY") throw new Error(`fixture environment did not become READY: ${ready.state}`);
  return { envId, createOpId: opId, revisionId: revision.revision_id };
}

const ECHO_SPEC = { command: ["echo", "hi"], timeout_seconds: 60, side_effects: "none" as const, env: {}, workdir: null };

interface DriveOptions {
  status: "TERMINAL" | "AMBIGUOUS" | "ACCEPTED" | "STARTED";
  exitCode?: number;
  stdoutLines?: string[];
  stderrLines?: string[];
  complete?: "COMPLETED" | "FAILED" | false;
  gateId?: string;
}

/** Drive an accepted EXECUTE op agent-side (bound stack_construction note). */
async function driveExecution(stack: UiStack, tenant: string, envId: string, opId: string, spec: typeof ECHO_SPEC, opts: DriveOptions): Promise<{ executionId: string; stdoutRef: string | null; stderrRef: string | null }> {
  const token = stack.cpStore.getEnvironmentOperationToken(opId);
  const env = stack.cpStore.getEnvironment(envId);
  if (token == null || env == null) throw new Error("fixture execute token/env missing");
  const fence = {
    envId,
    opId,
    operationToken: token,
    generation: env.generation,
    ownerId: env.current_owner_id ?? null,
    stateVersion: env.state_version,
  };
  const admission: { agentIncarnationId: string; spec: typeof ECHO_SPEC; gateId?: string; status?: "ACCEPTED" | "STARTED" } = {
    agentIncarnationId: INC,
    spec,
  };
  if (opts.gateId != null) admission.gateId = opts.gateId;
  if (opts.status === "ACCEPTED" || opts.status === "STARTED") admission.status = opts.status;
  const execution = stack.environments.admitExecution({ tenant, isAdmin: false }, fence, admission);
  const stdoutRef = opts.stdoutLines != null ? `evidence/ux002-${execution.execution_id}-stdout.log` : null;
  const stderrRef = opts.stderrLines != null ? `evidence/ux002-${execution.execution_id}-stderr.log` : null;
  if (opts.status === "TERMINAL" || opts.status === "AMBIGUOUS") {
    stack.environments.recordExecutionOutcome({ tenant, isAdmin: false }, fence, execution.execution_id, {
      status: opts.status,
      stdoutRef,
      stderrRef,
      result: opts.status === "TERMINAL" && opts.exitCode != null ? { exitCode: opts.exitCode } : null,
    });
  }
  if (stack.storage != null) {
    if (opts.stdoutLines != null) await stack.storage.put(stdoutRef as string, corpusBytes(opts.stdoutLines));
    if (opts.stderrLines != null) await stack.storage.put(stderrRef as string, corpusBytes(opts.stderrLines));
  }
  if (opts.complete !== false) {
    const phase = opts.complete === "FAILED" ? "FAILED" : "COMPLETED";
    stack.environments.completeOperation({ tenant, isAdmin: false }, fence, phase, { executionId: execution.execution_id }, null);
  }
  return { executionId: execution.execution_id, stdoutRef, stderrRef };
}

/** The hidden CAS fields a browser submits with the execute form (read from
 *  the rendered page = the LAST POLLED detail; Q1-iv auto-fill). */
async function formCas(stack: UiStack, session: Session, envId: string): Promise<{ expected_generation: string; expected_state_version: string }> {
  const page = await pageGet(stack, session, `/environments/${envId}/executions`);
  expect(page.statusCode).toBe(200);
  const expected_generation = attr(page.body, "data-cas-generation", "value");
  const expected_state_version = attr(page.body, "data-cas-state-version", "value");
  if (expected_generation == null || expected_state_version == null) throw new Error("execute form CAS fields missing");
  return { expected_generation, expected_state_version };
}

/** Submit through the UI execute form; returns the accepted op id. */
async function executeViaUi(stack: UiStack, operator: Session, envId: string, overrides: Record<string, string> = {}): Promise<{ location: string; opId: string }> {
  const cas = await formCas(stack, operator, envId);
  const submitted = await pagePost(stack, operator, `/environments/${envId}/execute`, {
    command_0: "echo",
    command_1: "hi",
    timeout_seconds: "60",
    side_effects: "none",
    workdir: "",
    ...cas,
    ...overrides,
  });
  expect(submitted.statusCode, submitted.body.slice(0, 400)).toBeLessThan(400);
  const location = submitted.location ?? "";
  expect(location).toContain(`/environments/${envId}/executions`);
  const opId = new RegExp("[?&]op=([^&]+)").exec(location)?.[1] ?? "";
  expect(opId).not.toBe("");
  return { location, opId };
}

// ---------------------------------------------------------------------------
// DOM structure helpers (structural assertions, not string luck).
// ---------------------------------------------------------------------------

function attr(html: string, marker: string, attribute: string): string | undefined {
  const element = new RegExp(`<[^>]*${marker.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[^>]*>`).exec(html)?.[0];
  if (element == null) return undefined;
  return new RegExp(`${attribute}="([^"]*)"`).exec(element)?.[1];
}

/** All POST form actions in the HTML. */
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

/** Terminal-class success/failure/exit claims that must NOT exist pre-terminal. */
const NO_TERMINAL_MARKERS = (html: string): string[] =>
  ['data-terminal="true"', "data-exit-code", ">终态：已成功<", ">终态：已失败<", ">已成功<", ">已失败<"]
    .filter((marker) => html.includes(marker));

// ---------------------------------------------------------------------------
// Static-scan helpers (the boundary documentation in module headers names the
// forbidden concepts on purpose — scans run on CODE, comments stripped).
// ---------------------------------------------------------------------------

const MODULE_SOURCE = readFileSync(fileURLToPath(new URL("../src/ui/execution-pages.ts", import.meta.url)), "utf8");

/** Strip block + line comments (string-literal-safe enough for this module:
 *  it contains no comment-lookalike sequences inside string literals that
 *  would hide real code). */
function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|\s)\/\/[^\n]*/g, "$1");
}

const MODULE_CODE = stripComments(MODULE_SOURCE);

// ---------------------------------------------------------------------------
// Suite.
// ---------------------------------------------------------------------------

let stack: UiStack;
let operator: Session;
let viewer: Session;

beforeAll(async () => {
  stack = await buildUiStack({ secret: SECRET });
  stack.adminStore.createUser("operator-u", "operator-pw-ux002", "operator", TENANT_A);
  stack.adminStore.createUser("viewer-u", "viewer-pw-ux002", "viewer", TENANT_A);
  stack.adminStore.createUser("operator-b", "operator-pw-ux002", "operator", TENANT_B);
  operator = sessionFor(stack, "operator-u");
  viewer = sessionFor(stack, "viewer-u");
});

afterAll(async () => {
  await stack.close();
});

// -- UX002-P1 ---------------------------------------------------------------------

describe("UX002-P1 execute_command_view_output_history", () => {
  it("operator submits the form → acceptance (nonterminal) → agent-driven terminal → output + history with diagnostics", async () => {
    const seeded = await seedReadyEnvironment(stack, operator, TENANT_A, "p1");
    const envId = seeded.envId;

    // 1. history page renders the execute form with the Workspace Root workdir
    //    disclosure and CAS hidden fields auto-filled from the LAST detail.
    const detail = await apiInject(stack, operator, "GET", `/api/v1/environments/${envId}`);
    expect(detail.statusCode).toBe(200);
    const detailBody = detail.json() as { environment: { environment: { generation: number; state_version: number }; owner: { owner_id: string } | null } };
    const historyPage = await pageGet(stack, operator, `/environments/${envId}/executions`);
    expect(historyPage.statusCode).toBe(200);
    expect(historyPage.body).toContain("data-execute-form");
    expect(historyPage.body).toContain("data-workdir-disclosure");
    expect(historyPage.body).toContain('data-workspace-root-value>/workspace<');
    expect(attr(historyPage.body, "data-cas-generation", "value")).toBe(String(detailBody.environment.environment.generation));
    expect(attr(historyPage.body, "data-cas-state-version", "value")).toBe(String(detailBody.environment.environment.state_version));
    // argv split inputs (one field per token) and env rows are present
    expect(historyPage.body).toContain('name="command_0"');
    expect(historyPage.body).toContain('name="command_5"');
    expect(historyPage.body).toContain('name="env_key_0"');

    // 2. submit (argv split echo/hi, env FOO=bar, workdir EMPTY = root default)
    const submitted = await pagePost(stack, operator, `/environments/${envId}/execute`, {
      command_0: "echo",
      command_1: "hi",
      env_key_0: "FOO",
      env_value_0: "bar",
      timeout_seconds: "60",
      side_effects: "none",
      workdir: "",
      expected_generation: String(detailBody.environment.environment.generation),
      expected_state_version: String(detailBody.environment.environment.state_version),
    });
    expect(submitted.statusCode).toBe(302);
    const opId = new RegExp("[?&]op=([^&]+)").exec(submitted.location ?? "")?.[1] ?? "";
    expect(opId).not.toBe("");

    // 3. acceptance render: accepted/running only — never a success claim
    //    (UX002-DC-K1-no-optimistic-success acceptance half).
    const accepted = await pageGet(stack, operator, submitted.location as string);
    expect(accepted.statusCode).toBe(200);
    expect(accepted.body).toContain("data-operation-progress");
    expect(attr(accepted.body, "data-operation-progress", "data-terminal")).toBe("false");
    expect(["accepted", "running"]).toContain(attr(accepted.body, "data-operation-progress", "data-outcome-state"));
    expect(NO_TERMINAL_MARKERS(accepted.body)).toEqual([]);
    // no execution row yet (the agent has not admitted one)
    expect(accepted.body).not.toContain("data-exec-row");

    // 4. drive agent-side to TERMINAL exit 0 with output objects
    const driven = await driveExecution(stack, TENANT_A, envId, opId, { ...ECHO_SPEC, env: { FOO: "bar" } }, {
      status: "TERMINAL",
      exitCode: 0,
      stdoutLines: UX002_P1_STDOUT_LINES,
      stderrLines: UX002_P1_STDERR_LINES,
      gateId: "gate-ux002-p1",
    });

    // 5. the ?op= page now shows the terminal op + the TERMINAL history row
    const terminalHistory = await pageGet(stack, operator, submitted.location as string);
    expect(terminalHistory.body).toContain('data-outcome-state="succeeded"');
    const row = /<tr[^>]*data-exec-row[^>]*>/.exec(terminalHistory.body)?.[0] ?? "";
    expect(row).toContain('data-status="TERMINAL"');
    expect(row).toContain(`data-execution-id="${driven.executionId}"`);
    expect(terminalHistory.body).not.toContain("data-one-running-execution");

    // 6. execution view: exit/result + escaped bounded output + spec echo +
    //    diagnostics + revision digest + current-binding
    const view = await pageGet(stack, operator, `/environments/${envId}/executions/${driven.executionId}`);
    expect(view.statusCode).toBe(200);
    expect(attr(view.body, "data-execution-view", "data-terminal")).toBe("true");
    expect(attr(view.body, "data-execution-view", "data-outcome-state")).toBe("succeeded");
    expect(attr(view.body, "data-execution-view", "data-execution-status")).toBe("TERMINAL");
    expect(attr(view.body, "data-exit-code", "data-exit-code")).toBe("0");
    // stdout entries rendered with stream separation; text matches fixtures
    expect(view.body).toContain('data-output-stream="stdout"');
    expect(view.body).toContain('data-output-stream="stderr"');
    expect(view.body).toContain("hello from ux002 stdout");
    expect(view.body).toContain("second stdout line");
    expect(view.body).toContain("hello from ux002 stderr");
    // argv displayed as the clearly split token list exactly as submitted
    const argvTokens = [...view.body.matchAll(/data-argv-token[^>]*>([^<]*)</g)].map((m) => m[1]);
    expect(argvTokens).toEqual(["echo", "hi"]);
    // workdir default disclosure (Workspace Root literal, checkpoint.ts:22)
    expect(view.body).toContain('data-workdir-default="true"');
    expect(view.body).toContain("/workspace");
    // env entries round-trip
    expect(view.body).toContain("FOO");
    expect(view.body).toContain("bar");
    // diagnostics: owner/generation/incarnation/op/gate + revision digest
    expect(view.body).toContain("data-diag-owner-id");
    expect(view.body).toContain("data-diag-generation");
    expect(view.body).toContain("data-diag-incarnation");
    expect(view.body).toContain(`data-diag-op-id>${opId}<`);
    expect(view.body).toContain("gate-ux002-p1");
    expect(view.body).toContain("data-diag-revision-digest");
    expect(view.body).toContain(DIGEST);
    // Q3: this execution matches the current owner/generation → current binding
    expect(attr(view.body, "data-execution-view", "data-current-binding")).toBe("true");
    // history row diagnostics + current binding (P1 dom_assert)
    const currentRow = /<tr[^>]*data-current-binding="true"[^>]*>[\s\S]*?<\/tr>/.exec(terminalHistory.body)?.[0] ?? "";
    expect(currentRow).toContain("data-owner-label");
    expect(currentRow).toContain("data-generation-label");
    expect(currentRow).toContain("data-incarnation-label");

    // 7. UX002-DC-K1b-authoritative-status-equality: every rendered value
    //    equals the recorded API field (paired assertions, zero derivation).
    const result = await apiInject(stack, operator, "GET", `/api/v1/environments/${envId}/executions/${driven.executionId}`);
    expect(result.statusCode).toBe(200);
    const resultBody = result.json() as { execution: { status: string; result: { exitCode: number } | null; owner_id: string; generation: number }; outcome: { state: string; terminal: boolean } };
    expect(attr(view.body, "data-execution-view", "data-execution-status")).toBe(resultBody.execution.status);
    expect(attr(view.body, "data-execution-view", "data-outcome-state")).toBe(resultBody.outcome.state);
    expect(attr(view.body, "data-execution-view", "data-terminal")).toBe(String(resultBody.outcome.terminal));
    expect(attr(view.body, "data-exit-code", "data-exit-code")).toBe(String(resultBody.execution.result?.exitCode));
    const historyApi = await apiInject(stack, operator, "GET", `/api/v1/environments/${envId}/executions`);
    const historyApiBody = historyApi.json() as { executions: { execution_id: string; status: string; owner_id: string; generation: number }[] };
    expect(historyApiBody.executions.map((execution) => execution.execution_id)).toEqual([driven.executionId]);
    expect(row).toContain(`data-status="${historyApiBody.executions[0]?.status}"`);

    // 8. the picker page lists the environment for the tenant
    const picker = await pageGet(stack, operator, "/executions");
    expect(picker.statusCode).toBe(200);
    expect(picker.body).toContain(envId);
  });
});

// -- UX002-N1 ---------------------------------------------------------------------

describe("UX002-N1 second_execution_while_running_rejected", () => {
  it("a second execute POST while non-idle renders the typed conflict; the running row is unchanged and never queued", async () => {
    const seeded = await seedReadyEnvironment(stack, operator, TENANT_A, "n1");
    const envId = seeded.envId;
    const first = await executeViaUi(stack, operator, envId);
    await driveExecution(stack, TENANT_A, envId, first.opId, ECHO_SPEC, { status: "ACCEPTED", complete: false });

    // running truth displayed before the rejected attempt
    const before = await pageGet(stack, operator, `/environments/${envId}/executions`);
    expect(before.body).toContain('data-status="ACCEPTED"');
    expect(before.body).toContain("data-one-running-execution");

    // second submit → typed 409 conflict rendered on the re-rendered page
    const second = await pagePost(stack, operator, `/environments/${envId}/execute`, {
      command_0: "sh",
      command_1: "-c",
      command_2: "sleep 100",
      timeout_seconds: "120",
      side_effects: "none",
      workdir: "",
      ...(await formCas(stack, operator, envId)),
    });
    expect(second.statusCode).toBe(200);
    expect(attr(second.body, "data-error-code", "data-error-code")).toBe("conflict");
    expect(attr(second.body, "data-error-code", "data-error-class")).toBe("conflict");
    expect(second.body).toContain("already active");
    // conflict-class rendering distinct from operation_failure/unavailable
    expect(second.body).not.toContain('data-error-code="operation_failure"');
    // running execution still rendered as running (last polled status unchanged)
    expect(second.body).toContain('data-status="ACCEPTED"');
    expect(second.body).toContain("data-one-running-execution");
    // no second execution row appears in history (still length 1)
    expect((second.body.match(/data-exec-row/g) ?? []).length).toBe(1);
    const historyApi = await apiInject(stack, operator, "GET", `/api/v1/environments/${envId}/executions`);
    const historyApiBody = historyApi.json() as { executions: { execution_id: string }[] };
    expect(historyApiBody.executions.length).toBe(1);
    // the running view itself shows accepted, nonterminal, zero terminal markers
    const runningView = await pageGet(stack, operator, `/environments/${envId}/executions/${historyApiBody.executions[0]?.execution_id}`);
    expect(runningView.body).toContain("data-progress-marker");
    expect(NO_TERMINAL_MARKERS(runningView.body)).toEqual([]);
  });
});

// -- UX002-N2 ---------------------------------------------------------------------

describe("UX002-N2 viewer_read_only", () => {
  it("viewer pages contain zero execute controls (DOM absence, not hiding); reads render; a direct POST is the server's typed 403", async () => {
    const seeded = await seedReadyEnvironment(stack, operator, TENANT_A, "n2");
    const envId = seeded.envId;
    const exec = await executeViaUi(stack, operator, envId);
    const driven = await driveExecution(stack, TENANT_A, envId, exec.opId, ECHO_SPEC, {
      status: "TERMINAL",
      exitCode: 0,
      stdoutLines: UX002_P1_STDOUT_LINES,
    });

    // viewer history: no execute form, no POST form targeting the execute
    // route, no submit buttons in the page content — absence, not CSS hiding
    const history = await pageGet(stack, viewer, `/environments/${envId}/executions`);
    expect(history.statusCode).toBe(200);
    expect(history.body).not.toContain("data-execute-form");
    expect(history.body).toContain("data-viewer-no-mutation");
    expect(mutationFormActions(history.body).filter((action) => action.endsWith("/execute"))).toEqual([]);
    // the read-only truth is preserved: history row + logs render for viewer
    expect(history.body).toContain("data-exec-row");
    const view = await pageGet(stack, viewer, `/environments/${envId}/executions/${driven.executionId}`);
    expect(view.statusCode).toBe(200);
    expect(view.body).toContain("hello from ux002 stdout");
    const picker = await pageGet(stack, viewer, "/executions");
    expect(picker.statusCode).toBe(200);

    // direct POST with a valid _csrf: the SERVER denies (403); zero effects
    const direct = await pagePost(stack, viewer, `/environments/${envId}/execute`, {
      command_0: "echo",
      timeout_seconds: "60",
      side_effects: "none",
      workdir: "",
    });
    expect(direct.statusCode).toBe(403);
    const historyApi = await apiInject(stack, operator, "GET", `/api/v1/environments/${envId}/executions`);
    const historyApiBody = historyApi.json() as { executions: { execution_id: string }[] };
    expect(historyApiBody.executions.length).toBe(1);
  });
});

// -- UX002-N3 ---------------------------------------------------------------------

describe("UX002-N3 foreign_tenant_history_not_visible", () => {
  it("foreign/guessed envId renders plain not-found with zero foreign facts across list/detail/logs variants", async () => {
    // seed a tenant-beta environment through the CP services (foreign to A)
    const revisionB = makeRevision(TENANT_B);
    stack.cpStore.insertPrebuiltReady(revisionB);
    const operatorB = sessionFor(stack, "operator-b");
    const createdB = await apiInject(stack, operatorB, "POST", "/api/v1/environments", {
      api_version: API_VERSION,
      idempotency_key: "n3-foreign-create",
      revision_id: revisionB.revision_id,
      workspace: {
        root: "/workspace",
        excluded_metadata: ["uid", "gid", "acl", "xattr", "timestamps", "hard_link_identity", "outside_root", "rootfs", "memory", "process", "foreign_mounts"],
      },
      compute: ComputeRequirementSchema.parse({ cpu: 1, memory_gib: 2, max_seconds: 600 }),
      network: NetworkSpecSchema.parse({}),
    });
    expect(createdB.statusCode).toBe(200);
    const foreignId = (createdB.json() as { operation: { env_id: string } }).operation.env_id;

    // tenant-A operator guesses the foreign envId: list / detail / logs all 404
    for (const path of [
      `/environments/${foreignId}/executions`,
      `/environments/${foreignId}/executions/guessed-exec`,
    ]) {
      const page = await pageGet(stack, operator, path);
      expect(page.statusCode).toBe(404);
      expect(page.body).toContain("未找到");
      expect(page.body).not.toContain(foreignId);
      expect(page.body).not.toContain(TENANT_B);
      expect(page.body).not.toContain("data-exec-row");
      expect(page.body).not.toContain("data-execution-history");
    }
    // the API route behind the page equally refuses before any row is read
    const apiList = await apiInject(stack, operator, "GET", `/api/v1/environments/${foreignId}/executions`);
    expect(apiList.statusCode).toBe(404);
    // tenant-A picker lists no tenant-B environment (ambient scoping by server)
    const picker = await pageGet(stack, operator, "/executions");
    expect(picker.statusCode).toBe(200);
    expect(picker.body).not.toContain(foreignId);
  });
});

// -- UX002-N4 ---------------------------------------------------------------------

describe("UX002-N4 output_inert_html_ansi_control", () => {
  it("HTML/script/attribute-breaker/ANSI/C0 payloads render as escaped text only; stream labels stay correct", async () => {
    const seeded = await seedReadyEnvironment(stack, operator, TENANT_A, "n4");
    const envId = seeded.envId;
    const exec = await executeViaUi(stack, operator, envId);
    const driven = await driveExecution(stack, TENANT_A, envId, exec.opId, ECHO_SPEC, {
      status: "TERMINAL",
      exitCode: 0,
      stdoutLines: ux002InertLines(),
      stderrLines: ux002InertStderrLines(),
    });

    const view = await pageGet(stack, operator, `/environments/${envId}/executions/${driven.executionId}`);
    expect(view.statusCode).toBe(200);
    // the script payload appears ONLY as escaped text, never as a script element
    expect(view.body).toContain("&lt;script&gt;");
    expect(view.body).not.toContain("<script>alert");
    expect(view.body).not.toContain('<img src=x onerror');
    expect(view.body).not.toContain("<svg onload");
    expect(view.body).not.toContain('href="javascript:');
    // no attribute injection: raw quote-breaker payloads absent from tags
    expect(view.body).not.toContain('"><svg');
    // ANSI/C0 controls neutralized (raw ESC/NUL/BEL absent; replacement visible)
    expect(view.body).not.toContain("\u001B");
    expect(view.body).not.toContain("\u0000");
    expect(view.body).not.toContain("\u0007");
    expect(view.body).toContain("\uFFFD[31mred-ansi-text\uFFFD[0m");
    expect(view.body).toContain("bell\uFFFDnul\uFFFDcr\uFFFDmix");
    // stream labels still correct (both streams, separated sections)
    expect(view.body).toContain('data-output-stream="stdout"');
    expect(view.body).toContain('data-output-stream="stderr"');
    expect(view.body).toContain("stderr-&lt;b&gt;bold&lt;/b&gt;-payload");
    // entity/quote breakers inert
    expect(view.body).toContain("&amp; &lt;bye&gt;");

    // error-path text is equally escaped (direct construction: the failed
    // outcome's error message carrying HTML must render as text — F2 branch
    // the live safe-error path cannot produce).
    const failedView = renderExecutionView({
      execution: {
        execution_id: "exec-n4-err", env_id: envId, owner_id: "own-n4", generation: 1, agent_incarnation_id: INC, op_id: "op-n4-err",
        spec: ECHO_SPEC, status: "TERMINAL", gate_id: null, stdout_ref: null, stderr_ref: null,
        result: { exitCode: 3 },
      },
      outcome: { operation_id: "op-n4-err", state: "failed", terminal: true, error: { code: "operation_failure", message: "<script>alert('x')</script> boom", retryable: false } },
      logs: null,
      logsError: null,
      revision: null,
      revisionVisible: true,
      current: { generation: 1, ownerId: "own-n4" },
    });
    expect(failedView.html).toContain("&lt;script&gt;");
    expect(failedView.html).not.toContain("<script>alert");
  });
});

// -- UX002-N4b --------------------------------------------------------------------

describe("UX002-N4b output_bounded_truncation_marker", () => {
  it("over-budget output stops at the declared budget with a visible marker naming it; below-budget shows none", async () => {
    const seeded = await seedReadyEnvironment(stack, operator, TENANT_A, "n4b");
    const envId = seeded.envId;
    const exec = await executeViaUi(stack, operator, envId);
    const driven = await driveExecution(stack, TENANT_A, envId, exec.opId, ECHO_SPEC, {
      status: "TERMINAL",
      exitCode: 0,
      stdoutLines: ux002OverbudgetLines(260),
      stderrLines: ux002OverbudgetLines(250),
    });

    const view = await pageGet(stack, operator, `/environments/${envId}/executions/${driven.executionId}`);
    // marker present per stream iff the budget was hit; marker names the budget
    const markers = [...view.body.matchAll(/<[^>]*data-truncation-marker[^>]*>/g)].map((m) => m[0]);
    expect(markers.length).toBe(2);
    for (const marker of markers) {
      expect(marker).toContain('data-budget-per-stream="200"');
      expect(marker).toContain('data-budget-line-chars="2000"');
    }
    // 261/251 = the API entry count (the corpus object ends with a newline,
    // the gateway line-split yields one trailing empty entry — the marker
    // totals are the AUTHORITATIVE API field, not our file-line count)
    expect(attr(view.body, 'data-truncation-marker data-stream="stdout"', "data-total-entries")).toBe("261");
    expect(attr(view.body, 'data-truncation-marker data-stream="stderr"', "data-total-entries")).toBe("251");
    // entries rendered count <= budget per stream; no hidden overflow DOM
    expect(attr(view.body, 'data-output-stream="stdout"', "data-entry-count")).toBe("200");
    expect(attr(view.body, 'data-output-stream="stderr"', "data-entry-count")).toBe("200");
    expect(view.body).toContain("budget-line-200");
    expect(view.body).not.toContain("budget-line-201");
    // no completeness claim while the marker is shown (the marker says so)
    expect(view.body).toContain("不是完整输出");

    // the over-long single line from the N4 corpus is cut at the char budget
    expect(view.body).not.toContain("x".repeat(2001));

    // below-budget output (the P1 execution) shows NO marker
    const seededP1 = await seedReadyEnvironment(stack, operator, TENANT_A, "n4b-below");
    const execP1 = await executeViaUi(stack, operator, seededP1.envId);
    const drivenP1 = await driveExecution(stack, TENANT_A, seededP1.envId, execP1.opId, ECHO_SPEC, {
      status: "TERMINAL",
      exitCode: 0,
      stdoutLines: UX002_P1_STDOUT_LINES,
      stderrLines: UX002_P1_STDERR_LINES,
    });
    const viewP1 = await pageGet(stack, operator, `/environments/${seededP1.envId}/executions/${drivenP1.executionId}`);
    expect(viewP1.body).not.toContain("data-truncation-marker");
  });
});

// -- UX002-F1 ---------------------------------------------------------------------

describe("UX002-F1 ambiguous_interrupted_truth", () => {
  it("AMBIGUOUS renders as ambiguous (never success/failure), never client-resolved; the next attempt surfaces the typed ambiguous denial", async () => {
    const seeded = await seedReadyEnvironment(stack, operator, TENANT_A, "f1");
    const envId = seeded.envId;
    const exec = await executeViaUi(stack, operator, envId);
    // AMBIGUOUS: recordExecutionOutcome status AMBIGUOUS. The op is then
    // completed (the legitimate post-ambiguity reconciled state: op closed,
    // execution row stays AMBIGUOUS — the result route derives its outcome
    // from the execution row, so it stays ambiguous/terminal:false, and the
    // NEXT admission surfaces the ambiguous-predecessor denial instead of the
    // active-operation conflict).
    const driven = await driveExecution(stack, TENANT_A, envId, exec.opId, ECHO_SPEC, {
      status: "AMBIGUOUS",
      stdoutLines: UX002_P1_STDOUT_LINES,
    });

    // the view renders the explicit ambiguous marker; no exit, no terminal
    const view = await pageGet(stack, operator, `/environments/${envId}/executions/${driven.executionId}`);
    expect(view.body).toContain("data-ambiguous-marker");
    expect(attr(view.body, "data-execution-view", "data-outcome-state")).toBe("ambiguous");
    expect(attr(view.body, "data-execution-view", "data-terminal")).toBe("false");
    expect(attr(view.body, "data-execution-view", "data-execution-status")).toBe("AMBIGUOUS");
    expect(view.body).not.toContain("data-exit-code");
    expect(view.body).not.toContain(">终态：已成功<");
    expect(view.body).not.toContain(">终态：已失败<");

    // history row renders AMBIGUOUS faithfully with diagnostics
    const history = await pageGet(stack, operator, `/environments/${envId}/executions`);
    expect(history.body).toContain('data-status="AMBIGUOUS"');

    // a subsequent execute attempt surfaces the typed ambiguous admission
    // denial (server-decided, distinct uncertain wording)
    const retry = await pagePost(stack, operator, `/environments/${envId}/execute`, {
      command_0: "echo",
      timeout_seconds: "60",
      side_effects: "none",
      workdir: "",
      ...(await formCas(stack, operator, envId)),
    });
    expect(retry.statusCode).toBe(200);
    expect(attr(retry.body, "data-error-code", "data-error-code")).toBe("ambiguous");
    expect(retry.body).toContain("unresolved");
    expect(retry.body).toContain("quiescence is not proven");

    // fixed poll horizon: repeated re-renders never resolve the ambiguity
    for (let tick = 0; tick < 3; tick += 1) {
      const poll = await pageGet(stack, operator, `/environments/${envId}/executions/${driven.executionId}`);
      expect(poll.body).toContain("data-ambiguous-marker");
      expect(NO_TERMINAL_MARKERS(poll.body)).toEqual([]);
      expect(attr(poll.body, "data-execution-view", "data-outcome-state")).toBe("ambiguous");
    }
  });
});

// -- UX002-DC-K1-no-optimistic-success ----------------------------------------------

describe("UX002-DC-K1-no_optimistic_success", () => {
  it("never-completing execution stays running at a fixed poll horizon; a forced failed result renders failure only after the poll observes it", async () => {
    const seeded = await seedReadyEnvironment(stack, operator, TENANT_A, "dc-k1");
    const envId = seeded.envId;
    const exec = await executeViaUi(stack, operator, envId);
    const driven = await driveExecution(stack, TENANT_A, envId, exec.opId, ECHO_SPEC, { status: "STARTED", complete: false });

    // the execution view + ?op= page stay nonterminal across a fixed horizon
    for (let tick = 0; tick < 3; tick += 1) {
      const view = await pageGet(stack, operator, `/environments/${envId}/executions/${driven.executionId}`);
      expect(view.body).toContain("data-progress-marker");
      expect(attr(view.body, "data-execution-view", "data-execution-status")).toBe("STARTED");
      expect(NO_TERMINAL_MARKERS(view.body)).toEqual([]);
      const opPage = await pageGet(stack, operator, `/environments/${envId}/executions?op=${exec.opId}`);
      expect(attr(opPage.body, "data-operation-progress", "data-terminal")).toBe("false");
      expect(NO_TERMINAL_MARKERS(opPage.body)).toEqual([]);
    }

    // force the failed result agent-side; ONLY then does the page render it
    // (fence re-read before each step: CAS fields may advance per call)
    const fenceNow = () => {
      const env = stack.cpStore.getEnvironment(envId);
      const token = stack.cpStore.getEnvironmentOperationToken(exec.opId);
      if (env == null || token == null) throw new Error("fixture env/token missing");
      return {
        envId,
        opId: exec.opId,
        operationToken: token,
        generation: env.generation,
        ownerId: env.current_owner_id ?? null,
        stateVersion: env.state_version,
      };
    };
    stack.environments.recordExecutionOutcome(
      { tenant: TENANT_A, isAdmin: false },
      fenceNow(),
      driven.executionId,
      { status: "TERMINAL", stdoutRef: null, stderrRef: null, result: { exitCode: 7, reason: "exit 7 fixture" } },
    );
    stack.environments.completeOperation(
      { tenant: TENANT_A, isAdmin: false },
      fenceNow(),
      "FAILED",
      { executionId: driven.executionId },
      null,
    );
    const after = await pageGet(stack, operator, `/environments/${envId}/executions/${driven.executionId}`);
    expect(attr(after.body, "data-execution-view", "data-outcome-state")).toBe("failed");
    expect(attr(after.body, "data-execution-view", "data-terminal")).toBe("true");
    expect(attr(after.body, "data-exit-code", "data-exit-code")).toBe("7");
    // UX002-EXECUTION-FAILED-RESULT: failure + exitCode from the authoritative
    // fields; no stale success markers from the earlier running renders
    expect(after.body).not.toContain(">终态：已成功<");
    expect(after.body).toContain("exit 7 fixture");
  });
});

// -- UX002-DC-K3-viewer-dom-absence --------------------------------------------------

describe("UX002-DC-K3-viewer_dom_absence", () => {
  it("viewer HTML contains no element whose action targets the execute route across every state variant", async () => {
    const seeded = await seedReadyEnvironment(stack, operator, TENANT_A, "dc-k3");
    const envId = seeded.envId;
    const exec = await executeViaUi(stack, operator, envId);
    const driven = await driveExecution(stack, TENANT_A, envId, exec.opId, ECHO_SPEC, { status: "STARTED", complete: false });

    // live viewer variants: history (READY + running execution), execution
    // view, picker, foreign not-found — none may carry an execute action
    const livePaths = [
      `/environments/${envId}/executions`,
      `/environments/${envId}/executions/${driven.executionId}`,
      "/executions",
      "/environments/does-not-exist/executions",
    ];
    for (const path of livePaths) {
      const page = await pageGet(stack, viewer, path);
      expect(mutationFormActions(page.body).filter((action) => /\/execute$/.test(action))).toEqual([]);
      expect(page.body).not.toContain("data-execute-form");
    }

    // direct construction across EVERY environment state (the live API cannot
    // surface all states on demand): the viewer render of the history body
    // never contains an execute form. The live detail response provides the
    // structural template; each state variant re-renders the same page.
    const detail = await apiInject(stack, operator, "GET", `/api/v1/environments/${envId}`);
    const view = (detail.json() as { environment: Record<string, unknown> }).environment;
    for (const state of ["CREATING", "READY", "SAVING", "RELEASING", "RELEASED", "RESUMING", "DELETING", "DELETED"]) {
      const variant = structuredClone(view) as typeof view & { environment: { state: string } };
      variant.environment.state = state;
      const rendered = renderHistoryBody(
        { view: variant as never, executions: [], poll: undefined, revision: null, revisionVisible: true },
        "viewer",
        "",
        "",
        {},
      );
      expect(rendered.html, `viewer render must omit the execute form in state ${state}`).not.toContain("data-execute-form");
      expect(rendered.html).toContain("data-viewer-no-mutation");
      expect(mutationFormActions(rendered.html).filter((action) => /\/execute$/.test(action))).toEqual([]);
    }
  });
});

// -- UX002-DC-stale-current-binding ---------------------------------------------------

describe("UX002-DC-stale_current_binding", () => {
  it("the current-output region binds exclusively to the current owner/generation; older rows stay labelled history rows", async () => {
    // direct construction: two executions from DIFFERENT generations of the
    // same environment (the live resume path is the UX001 surface; the
    // binding rule is what this oracle pins).
    const oldExecution = {
      execution_id: "exec-gen1", env_id: "env-x", owner_id: "own-old", generation: 1, agent_incarnation_id: INC, op_id: "op-gen1",
      spec: ECHO_SPEC, status: "TERMINAL" as const, gate_id: null, stdout_ref: "evidence/old-out.log", stderr_ref: null, result: { exitCode: 0 },
    };
    const currentExecution = {
      execution_id: "exec-gen2", env_id: "env-x", owner_id: "own-new", generation: 2, agent_incarnation_id: INC, op_id: "op-gen2",
      spec: ECHO_SPEC, status: "TERMINAL" as const, gate_id: null, stdout_ref: "evidence/new-out.log", stderr_ref: null, result: { exitCode: 0 },
    };
    const current = { generation: 2, ownerId: "own-new" };

    // the view of the OLD-generation execution labels it history, not current
    const oldView = renderExecutionView({
      execution: oldExecution, outcome: { operation_id: "op-gen1", state: "succeeded", terminal: true, error: null },
      logs: { entries: [{ stream: "stdout", text: "old generation output" }] }, logsError: null,
      revision: null, revisionVisible: true, current,
    });
    expect(oldView.html).toContain('data-current-binding="false"');
    expect(oldView.html).toContain("历史代");
    expect(oldView.html).toContain("不是当前输出");
    // the view of the CURRENT-generation execution binds as current output
    const newView = renderExecutionView({
      execution: currentExecution, outcome: { operation_id: "op-gen2", state: "succeeded", terminal: true, error: null },
      logs: { entries: [{ stream: "stdout", text: "current output" }] }, logsError: null,
      revision: null, revisionVisible: true, current,
    });
    expect(newView.html).toContain('data-current-binding="true"');

    // the history table: every row displays its own owner/generation/
    // incarnation labels; only the matching row is marked current
    const table = renderHistoryTable([oldExecution, currentExecution], current);
    const rows = [...table.matchAll(/<tr[^>]*data-exec-row[^>]*>/g)].map((m) => m[0]);
    expect(rows.length).toBe(2);
    expect(rows[0]).toContain('data-current-binding="false"');
    expect(rows[0]).toContain('data-owner-id="own-old"');
    expect(rows[0]).toContain('data-generation="1"');
    expect(rows[1]).toContain('data-current-binding="true"');
    expect(rows[1]).toContain('data-generation="2"');
    for (const row of rows) {
      expect(row).toContain("data-incarnation=");
      expect(row).toContain("data-op-id=");
    }
  });
});

// -- UX002-CAS-STALE-STATE (FAILURE_MATRIX) --------------------------------------------

describe("UX002-CAS-STALE-STATE", () => {
  it("a stale expected_state_version renders the re-read affordance with refreshed CAS fields; never a silent resubmit", async () => {
    const seeded = await seedReadyEnvironment(stack, operator, TENANT_A, "cas");
    const envId = seeded.envId;
    const detail = await apiInject(stack, operator, "GET", `/api/v1/environments/${envId}`);
    const stateVersion = (detail.json() as { environment: { environment: { generation: number; state_version: number } } }).environment.environment;

    // submit a deliberately stale CAS pair → typed 409 conflict "stale"
    const stale = await pagePost(stack, operator, `/environments/${envId}/execute`, {
      command_0: "echo",
      timeout_seconds: "60",
      side_effects: "none",
      workdir: "",
      expected_generation: String(stateVersion.generation),
      expected_state_version: String(stateVersion.state_version + 5),
    });
    expect(stale.statusCode).toBe(200);
    expect(attr(stale.body, "data-error-code", "data-error-code")).toBe("conflict");
    expect(stale.body).toContain("stale");
    // the re-read affordance is present and the form's hidden CAS fields are
    // REFRESHED from the fresh detail read (still the true current values)
    expect(stale.body).toContain("data-cas-reread");
    expect(attr(stale.body, "data-cas-generation", "value")).toBe(String(stateVersion.generation));
    expect(attr(stale.body, "data-cas-state-version", "value")).toBe(String(stateVersion.state_version));
    // no execution was created (no silent resubmit)
    const historyApi = await apiInject(stack, operator, "GET", `/api/v1/environments/${envId}/executions`);
    expect(((historyApi.json() as { executions: unknown[] }).executions).length).toBe(0);
  });
});

// -- UX002-LOG-STORAGE-UNCONFIGURED / LOG-CONTENT-UNREADABLE (FAILURE_MATRIX) ----------

describe("UX002-LOG-STORAGE-UNCONFIGURED and UX002-LOG-CONTENT-UNREADABLE", () => {
  it("a no-storage gateway renders the typed unavailable truth while status/exit still show from the result route", async () => {
    const noStorage = await buildUiStack({ secret: SECRET, withStorage: false });
    try {
      noStorage.adminStore.createUser("operator-ns", "operator-pw-ux002", "operator", TENANT_A);
      const op = sessionFor(noStorage, "operator-ns");
      const seeded = await seedReadyEnvironment(noStorage, op, TENANT_A, "log-nostorage");
      const envId = seeded.envId;
      const exec = await executeViaUi(noStorage, op, envId);
      const driven = await driveExecution(noStorage, TENANT_A, envId, exec.opId, ECHO_SPEC, {
        status: "TERMINAL",
        exitCode: 0,
        stdoutLines: UX002_P1_STDOUT_LINES,
      });
      const view = await pageGet(noStorage, op, `/environments/${envId}/executions/${driven.executionId}`);
      // status/exit still rendered from the result route
      expect(attr(view.body, "data-execution-view", "data-outcome-state")).toBe("succeeded");
      expect(attr(view.body, "data-exit-code", "data-exit-code")).toBe("0");
      // output region carries the typed unavailable error, zero fabricated output
      expect(view.body).toContain("data-output-unavailable");
      expect(view.body).toContain('data-error-code="unavailable"');
      expect(view.body).toContain("execution log storage is not configured");
      expect(view.body).not.toContain("hello from ux002 stdout");
    } finally {
      await noStorage.close();
    }
  });

  it("an unreadable storage object renders the same typed unavailable truth (no partial fabrication)", async () => {
    const seeded = await seedReadyEnvironment(stack, operator, TENANT_A, "log-unreadable");
    const envId = seeded.envId;
    const exec = await executeViaUi(stack, operator, envId);
    const driven = await driveExecution(stack, TENANT_A, envId, exec.opId, ECHO_SPEC, {
      status: "TERMINAL",
      exitCode: 0,
      stdoutLines: UX002_P1_STDOUT_LINES,
    });
    (stack.storage as MapStorage).failRefs.add(driven.stdoutRef as string);
    const view = await pageGet(stack, operator, `/environments/${envId}/executions/${driven.executionId}`);
    expect(attr(view.body, "data-execution-view", "data-outcome-state")).toBe("succeeded");
    expect(view.body).toContain("data-output-unavailable");
    expect(view.body).toContain("execution log content is not readable");
    expect(view.body).not.toContain("hello from ux002 stdout");
  });
});

// -- UX002-ASSERTION-CHANNEL-UNCONFIGURED (FAILURE_MATRIX) -------------------------------

describe("UX002-ASSERTION-CHANNEL-UNCONFIGURED", () => {
  it("an admin without the assertion secret renders the typed unavailable truth with zero fabricated rows", async () => {
    const noSecret = await buildUiStack({ withStorage: true });
    try {
      noSecret.adminStore.createUser("operator-nosec", "operator-pw-ux002", "operator", TENANT_A);
      const op = sessionFor(noSecret, "operator-nosec");
      // fail-closed happens before any env resolution — any envId surfaces it
      const history = await pageGet(noSecret, op, "/environments/env-nosec-fixture/executions");
      expect(history.statusCode).toBe(200);
      expect(history.body).toContain('data-error-code="unavailable"');
      expect(history.body).toContain("assertion channel is not configured");
      expect(history.body).not.toContain("data-execution-history");
      expect(history.body).not.toContain("data-execute-form");
      const picker = await pageGet(noSecret, op, "/executions");
      expect(picker.body).toContain('data-error-code="unavailable"');
    } finally {
      await noSecret.close();
    }
  });
});

// -- UX002-MN-no-domain-import -----------------------------------------------------------

describe("UX002-MN-no_domain_import", () => {
  it("the UX002 module tree imports no control-plane/CpClient/store/service module; the registration region is exactly one use() call", () => {
    const uiDir = fileURLToPath(new URL("../src/ui", import.meta.url));
    const modulePath = join(uiDir, "execution-pages.ts");
    const content = readFileSync(modulePath, "utf8");
    const forbidden = /control-plane|cp-client|application-gateway|store\/|environments\.ts|release-orchestration|resume-orchestration|checkpoint-save/;
    for (const match of content.matchAll(/from\s+["']([^"']*)["']/g)) {
      expect(match[1], `execution-pages.ts must not import domain modules (found ${match[1]})`).not.toMatch(forbidden);
    }
    expect(content).not.toMatch(/from\s+["']\.\.\/application-api\.ts["']/);

    // the server registration region: exactly ONE additive use() call through
    // the UX001 seam, importing only the UX002 module
    const server = readFileSync(fileURLToPath(new URL("../src/server.ts", import.meta.url)), "utf8");
    expect((server.match(/uiRouter\.use\(executionUiModule\(\)\)/g) ?? []).length).toBe(1);
    expect((server.match(/from\s+["']\.\/ui\/execution-pages\.ts["']/g) ?? []).length).toBe(1);
  });
});

// -- UX002-MN-no-client-inference ----------------------------------------------------------

describe("UX002-MN-no_client_inference", () => {
  it("no client/render path derives terminality from POST status, timers or absent error (static scan)", () => {
    const content = MODULE_CODE;
    expect(content).not.toMatch(/setTimeout|setInterval/);
    expect(content).not.toMatch(/status\s*===\s*200\s*\?/);
    expect(content).not.toMatch(/Date\.now/);
    // terminality reads only outcome.terminal / outcome.state
    expect(content).not.toMatch(/elapsed|Date\(\)|timeout_seconds\s*<|timeout_seconds\s*>/);
  });
});

// -- UX002-MN-escape-everywhere --------------------------------------------------------------

describe("UX002-MN-escape_everywhere", () => {
  it("no innerHTML and no raw template interpolation of API text in the UX002 module (static scan; behavioral proof in N4)", () => {
    const content = MODULE_CODE;
    expect(content).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write/);
    // every ${...} interpolation that touches API-derived text must route
    // through esc/escAttr/escapeOutputText/neutralizeControlChars
    for (const match of content.matchAll(/\$\{([^}]*)\}/g)) {
      const expression = match[1] ?? "";
      if (expression.includes("`")) continue; // nested template composition: its leaf interpolations are matched and checked individually
      const touchesApiText = /\.(text|message|reason|command|token|execution_id|owner_id|op_id|agent_incarnation_id|gate_id|env_id|revision_id|state|code|error)\b/.test(expression)
        || /error\.(code|message|reason)/.test(expression)
        || /entry\./.test(expression)
        || /execution\./.test(expression)
        || /outcome\./.test(expression)
        || /poll\./.test(expression)
        || /view\.environment\./.test(expression)
        || /revision\./.test(expression);
      if (!touchesApiText) continue;
      const wrapped = /^esc\(|^escAttr\(|^escapeOutputText\(|^neutralizeControlChars\(|^String\(esc\(|^esc\(String\(|^encodeURIComponent\(/.test(expression.trim())
        || /^(commandRows|envRows|streams|sections|truncationMarker|envTable|argvTokens|binding|casNote|hint|env)\(/.test(expression.trim())
        || /^(renderSpecEcho|renderExecutionDiagnostics|renderOutputLane|execStatusPill|envStatePill|checkpointPill|typedErrorHtml)\(/.test(expression.trim())
        || /^stream\.lines\.join/.test(expression.trim())
        || /^revisionDiag\b|^workdir\b/.test(expression.trim());
      expect(wrapped, `unescaped interpolation of API text: \${${expression}}`).toBe(true);
    }
  });
});

// -- UX002-MN-transient-response-only --------------------------------------------------------

describe("UX002-MN-transient_response_only", () => {
  it("the logs family is the ONLY output channel; no transient/signed_url surface is fetched, rendered or persisted", () => {
    const content = MODULE_CODE;
    expect(content).not.toMatch(/signed_url|signedUrl|getSignedUrl|transient|checkpoint\/artifact|\/evidence\b/);
    expect(content).toMatch(/\/logs/);
  });
});

// -- UX002-MN-legacy-regression ----------------------------------------------------------------

describe("UX002-MN-legacy_regression", () => {
  it("nav follows the frozen v0.5.1 six-menu IA; the 执行记录 entry renders exactly once through the seam; no route collisions", async () => {
    const dash = await pageGet(stack, operator, "/");
    expect(dash.statusCode).toBe(200);
    // U01 (#264) replaced the historical NAV_GROUPS with the frozen six-menu
    // IA (PRODUCT-FREEZE-v0.5.1 §3): 概览/负载/资源/环境/集成/设置; old roots
    // 计算/网络/存储/应用/配置 are gone as top-level groups (计算/存储/网络
    // survive only as 资源 subheads, 网关 under 网络).
    for (const label of ["概览", "负载", "资源", "环境", "集成", "设置", "审计", "执行记录"]) {
      expect(dash.body).toContain(label);
    }
    for (const old of ["应用", "配置"]) {
      expect(dash.body).not.toContain(`nav-summary">${old}<`);
    }
    expect((dash.body.match(/href="\/executions"/g) ?? []).length).toBe(1);
    expect((dash.body.match(/href="\/environments"/g) ?? []).length).toBe(1);
    // nav active keys do not collide: the executions page renders its own
    // surface without breaking the 环境 entry
    const history = await pageGet(stack, operator, "/executions");
    expect(history.statusCode).toBe(200);
    expect((history.body.match(/href="\/executions"/g) ?? []).length).toBe(1);
    // legacy API002 surface intact through the same stack
    const list = await apiInject(stack, operator, "GET", "/api/v1/environments");
    expect(list.statusCode).toBe(200);
    // anonymous page GET still redirects to /login?next=
    const anon = await stack.admin.inject({ method: "GET", url: "/executions" });
    expect(anon.statusCode).toBe(302);
    expect(anon.headers.location).toContain("/login?next=");
  });
});
