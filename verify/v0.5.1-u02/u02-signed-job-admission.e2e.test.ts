/**
 * #252 H-U02 E2 falsification suite — signed Job-from-Revision successor
 * compatibility over REAL components (no mocked cryptography, no handmade
 * principals).
 *
 * Real under test: packages/admin/src/application-api.ts signer + transport
 * discipline, packages/control-plane/src/application-gateway.ts verifier /
 * admission / legacy gateway, packages/contracts/src/application-api.ts S0
 * frozen schemas, real Fastify routes on both sides, real AdminStore session
 * + Bearer identity machinery.
 *
 * Allowed fake (Issue #252 boundary): ONLY the research successor Job submit
 * effect sink (counter + payload capture) in the isolated adapter file. The
 * legacy gateway runs against real SqliteStore/EnvironmentService/
 * RuntimeRevisionService instances exactly like the shipped admin suite.
 *
 * Topology per run: CP Fastify app on a real loopback port (legacy
 * /v1/application/invoke + research successor endpoint, ONE shared real HMAC
 * verifier instance so nonce single-use spans the whole channel) + real
 * createAdminServer app with the research successor facade route. Successor
 * negatives additionally exercise a no-verifier CP app and a no-secret admin
 * stack.
 */
import { readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";
import type { FastifyInstance } from "fastify";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  APPLICATION_API_CONTRACT_VERSION,
  ApplicationActionSchema,
  isApplicationMutation,
  ManifestDigestSchema,
  ManifestMediaTypeSchema,
  RUNTIME_REVISION_CONTRACT_VERSION,
  RuntimeRevisionRecordSchema,
  sha256Hex,
} from "../../packages/contracts/src/index.ts";
import type { BuildBackendCapability, BuildRequest, RuntimeRevisionRecord } from "../../packages/contracts/src/index.ts";
import { createAdminServer } from "../../packages/admin/src/server.ts";
import type { AdminServerConfig } from "../../packages/admin/src/server.ts";
import { signApplicationAssertion } from "../../packages/admin/src/application-api.ts";
import { AllocationManager } from "../../packages/control-plane/src/allocation.ts";
import type {
  EnvironmentAcquireInput,
  EnvironmentAcquireResult,
  EnvironmentReleaseInput,
  EnvironmentReleaseResult,
} from "../../packages/control-plane/src/allocation.ts";
import {
  createApplicationGateway,
  createHmacApplicationAssertionVerifier,
  registerApplicationRoutes,
} from "../../packages/control-plane/src/application-gateway.ts";
import { EnvironmentService } from "../../packages/control-plane/src/environments.ts";
import { RuntimeRevisionService } from "../../packages/control-plane/src/runtime-revisions.ts";
import type {
  RuntimeManifestVerificationInput,
  RuntimeManifestVerificationResult,
  RuntimeManifestVerifier,
} from "../../packages/control-plane/src/runtime-revisions.ts";
import { SqliteStore } from "../../packages/control-plane/src/store/sqlite.ts";
import {
  JOB_FROM_REVISION_CONTRACT_VERSION,
  SUCCESSOR_FACADE_PATH,
  SUCCESSOR_INVOKE_ENDPOINT,
  createSuccessorJobEffectSink,
  registerSuccessorJobFacadeRoute,
  registerSuccessorJobInvocationEndpoint,
} from "./successor-job-invocation.adapter.ts";

// ---------------------------------------------------------------------------
// Fixtures (mirroring packages/admin/test/application-api.test.ts).
// ---------------------------------------------------------------------------

const TENANT_A = "tenant-alpha";
const TENANT_B = "tenant-beta";
const SECRET = "u02-successor-suite-shared-secret-0123456789abcdef";
const ATTACKER_SECRET = "u02-attacker-channel-secret-fedcba9876543210";
const CP_SERVICE_TOKEN = "u02-cp-service-admin-token-0123456789abcdef";
const BOOTSTRAP_PW = "bootstrap-pw-u02-123";
const API_VERSION = "0.4.0-api001-r1";
const DIGEST = ManifestDigestSchema.parse(`sha256:${"d".repeat(64)}`);
const MEDIA = ManifestMediaTypeSchema.parse("application/vnd.oci.image.manifest.v1+json");
const CAPABILITY: BuildBackendCapability = {
  backend_id: "buildkit-u02-test",
  backend_version: "0.26.0",
  frontend: "dockerfile.v1",
  secret_references: true,
  supported_platforms: ["linux/amd64"],
};

/** sha256 over the frozen S0 contract file bytes at SOURCE_MAIN (LF-normalized). */
const FROZEN_S0_LF_SHA256 = "4ee8e54e28974bfa951d9354510767321a0b4354fee7286eda2d13d89f34a642";
const FROZEN_ACTION_LIST = [
  "build:read",
  "build:create",
  "build:context-upload",
  "runtime-revision:read",
  "runtime-evidence:read",
  "environment:list",
  "environment:read",
  "environment:create",
  "environment:execute",
  "environment:save",
  "environment:release",
  "environment:resume",
  "environment:delete",
  "execution:read",
  "log:read",
  "checkpoint:read",
  "transient-evidence:read",
];

let seq = 0;
function nextId(prefix: string): string {
  seq += 1;
  return `${prefix}-${seq.toString(36).padStart(4, "0")}`;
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
      node_id: "node-u02-1",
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

const fakeManifestVerifier: RuntimeManifestVerifier = {
  verify(_input: RuntimeManifestVerificationInput): RuntimeManifestVerificationResult {
    return {
      verified: true,
      repository: "registry.example.test/runx/runtime",
      manifest_digest: DIGEST,
      manifest_media_type: MEDIA,
      platform: "linux/amd64",
      evidence_ref: "evidence/u02-verify.json",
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
      provenance_ref: "evidence/u02-provenance.json",
      log_ref: "evidence/u02-build.log",
    };
  }
}

function makeRevision(tenant: string): RuntimeRevisionRecord {
  seq += 1;
  return RuntimeRevisionRecordSchema.parse({
    contract_version: RUNTIME_REVISION_CONTRACT_VERSION,
    revision_id: `rev-u02-${seq}`,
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

interface Stack {
  admin: FastifyInstance;
  adminStore: ReturnType<typeof createAdminServer>["store"];
  cpApp: FastifyInstance;
  cpUrl: string;
  cpStore: SqliteStore;
  effect: ReturnType<typeof createSuccessorJobEffectSink>;
  legacyHandleCalls(): number;
  lastSuccessorEnvelope(): Record<string, unknown> | undefined;
  signingChannel: { secret: string | null | undefined; keyId?: string; ttlSeconds?: number; now?: () => string };
  close: () => Promise<void>;
}

/**
 * Full two-process stack. ONE real HMAC verifier instance is shared between
 * the legacy gateway and the successor endpoint (single-deployment channel;
 * nonce single-use is channel-wide in-process).
 */
async function buildStack(options: { adminAssertionSecret?: string | null } = {}): Promise<Stack> {
  const adminSecret = options.adminAssertionSecret === undefined ? SECRET : options.adminAssertionSecret;
  const cpStore = new SqliteStore(":memory:");
  const revisions = new RuntimeRevisionService({
    store: cpStore,
    backend: new FakeBuildBackend(),
    capability: CAPABILITY,
    verifier: fakeManifestVerifier,
  });
  const allocator = new FakeAllocator(cpStore) as unknown as AllocationManager;
  const environments = new EnvironmentService({ store: cpStore, revisions, allocations: allocator });

  const effect = createSuccessorJobEffectSink();
  const realVerifier = adminSecret == null ? undefined : createHmacApplicationAssertionVerifier({ secret: adminSecret });

  const legacyGateway = createApplicationGateway({
    verifier: realVerifier,
    store: cpStore,
    environments,
    revisions,
  });
  let legacyCalls = 0;
  const countedLegacyGateway = new Proxy(legacyGateway, {
    get(target, property, receiver) {
      if (property === "handle") {
        return async (envelope: unknown) => {
          legacyCalls += 1;
          return target.handle(envelope);
        };
      }
      return Reflect.get(target, property, receiver);
    },
  });

  const cpApp = Fastify({ logger: false });
  registerApplicationRoutes(cpApp, countedLegacyGateway);
  registerSuccessorJobInvocationEndpoint(cpApp, {
    verifier: realVerifier,
    deploymentTenant: TENANT_A,
    effect,
  });
  await cpApp.listen({ host: "127.0.0.1", port: 0 });
  const cpAddress = cpApp.server.address() as AddressInfo;
  const cpUrl = `http://127.0.0.1:${cpAddress.port}`;

  const config: Record<string, unknown> = {
    dbPath: ":memory:",
    controlPlaneUrl: cpUrl,
    bootstrapPassword: BOOTSTRAP_PW,
    controlPlaneAdminToken: CP_SERVICE_TOKEN,
  };
  if (adminSecret !== null) config.applicationAssertionSecret = adminSecret;
  const admin = createAdminServer(config as AdminServerConfig);

  const signingChannel: Stack["signingChannel"] = {
    secret: adminSecret == null ? null : adminSecret,
  };
  let lastEnvelope: Record<string, unknown> | undefined;
  const captureFetch: typeof fetch = async (input, init) => {
    if (typeof init?.body === "string") {
      try {
        lastEnvelope = JSON.parse(init.body) as Record<string, unknown>;
      } catch {
        /* capture only */
      }
    }
    return globalThis.fetch(input, init);
  };
  registerSuccessorJobFacadeRoute(admin.app as unknown as Parameters<typeof registerSuccessorJobFacadeRoute>[0], {
    store: admin.store,
    deploymentTenant: TENANT_A,
    signingChannel,
    successorEndpointUrl: `${cpUrl}${SUCCESSOR_INVOKE_ENDPOINT}`,
    fetchImpl: captureFetch,
  });

  return {
    admin: admin.app,
    adminStore: admin.store,
    cpApp,
    cpUrl,
    cpStore,
    effect,
    legacyHandleCalls: () => legacyCalls,
    lastSuccessorEnvelope: () => lastEnvelope,
    signingChannel,
    close: async () => {
      await cpApp.close();
      admin.store.close();
      await admin.app.close();
      cpStore.close();
    },
  };
}

interface Actor {
  session?: { cookie: string; csrf: string };
  bearer?: string;
}

function sessionFor(stack: Stack, username: string): { cookie: string; csrf: string } {
  const user = stack.adminStore.findUser(username);
  if (user == null) throw new Error(`fixture user ${username} missing`);
  const session = stack.adminStore.createSession(user.id);
  return { cookie: `ecf_session=${encodeURIComponent(session.token)}`, csrf: session.csrf };
}

async function injectJson(
  stack: Stack,
  actor: Actor,
  method: "GET" | "POST",
  url: string,
  payload?: Record<string, unknown>,
): Promise<{ statusCode: number; body: string; json: () => any }> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (actor.bearer != null) headers.authorization = `Bearer ${actor.bearer}`;
  if (actor.session != null) headers.cookie = actor.session.cookie;
  const finalPayload =
    actor.session != null && method === "POST" ? { ...(payload ?? {}), _csrf: actor.session.csrf } : payload;
  const response = await stack.admin.inject({
    method,
    url,
    payload: finalPayload == null ? undefined : JSON.stringify(finalPayload),
    headers,
  });
  return { statusCode: response.statusCode, body: response.body, json: () => response.json() };
}

function successorBody(revisionId: string, key: string): Record<string, unknown> {
  return {
    api_version: JOB_FROM_REVISION_CONTRACT_VERSION,
    idempotency_key: key,
    revision_id: revisionId,
  };
}

/** Craft a successor envelope with the REAL admin signer (endpoint-level cases). */
function craftEnvelope(options: {
  secret: string;
  role: "viewer" | "operator" | "admin";
  tenant: string;
  subject: { kind: "user"; subject_id: string; username: string } | { kind: "machine"; subject_id: string; credential_name: string };
  body: string;
  operationKey?: string;
  path?: string;
  now?: () => string;
}): Record<string, unknown> {
  const principal = { subject: options.subject, role: options.role, tenant: options.tenant };
  const assertion = signApplicationAssertion({
    channel: { secret: options.secret, now: options.now },
    principal,
    effectiveTenant: options.tenant,
    method: "POST",
    path: options.path ?? SUCCESSOR_FACADE_PATH,
    body: options.body,
    operationKey: options.operationKey ?? "job:submit-from-revision",
  });
  return {
    assertion,
    principal: { tenant: options.tenant, role: options.role, subject: options.subject },
    request: { method: "POST", path: options.path ?? SUCCESSOR_FACADE_PATH, body: options.body },
  };
}

async function postEnvelope(stack: Stack, envelope: unknown): Promise<{ status: number; body: any }> {
  const response = await fetch(`${stack.cpUrl}${SUCCESSOR_INVOKE_ENDPOINT}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(envelope),
  });
  return { status: response.status, body: (await response.json()) as any };
}

// ---------------------------------------------------------------------------
// Suite.
// ---------------------------------------------------------------------------

let stack: Stack;
let closedStack: Stack;
let noVerifierApp: FastifyInstance;
let noVerifierUrl: string;
let operator: Actor;
let viewer: Actor;
let adminA: Actor;
let operatorB: Actor;
let operatorToken: string;
let revisionA: RuntimeRevisionRecord;
let operatorUserId: number;

beforeAll(async () => {
  stack = await buildStack();
  stack.adminStore.createUser("operator-a", "operator-pw-u02", "operator", TENANT_A);
  stack.adminStore.createUser("viewer-a", "viewer-pw-u02", "viewer", TENANT_A);
  stack.adminStore.createUser("admin-a", "admin-pw-u02", "admin", TENANT_A);
  stack.adminStore.createUser("operator-b", "operator-pw-u02-b", "operator", TENANT_B);
  operator = { session: sessionFor(stack, "operator-a") };
  viewer = { session: sessionFor(stack, "viewer-a") };
  adminA = { session: sessionFor(stack, "admin-a") };
  operatorB = { session: sessionFor(stack, "operator-b") };
  operatorToken = stack.adminStore.createApiToken("ci-bot", "operator", TENANT_A).token;
  revisionA = makeRevision(TENANT_A);
  stack.cpStore.insertPrebuiltReady(revisionA);
  operatorUserId = stack.adminStore.findUser("operator-a")?.id ?? -1;

  // C1: admin stack with an unconfigured assertion channel (fail-closed half).
  closedStack = await buildStack({ adminAssertionSecret: null });
  closedStack.adminStore.createUser("operator-closed", "operator-pw-u02", "operator", TENANT_A);

  // C2: CP app with an unconfigured verifier (fail-closed other half).
  noVerifierApp = Fastify({ logger: false });
  registerSuccessorJobInvocationEndpoint(noVerifierApp as unknown as Parameters<typeof registerSuccessorJobInvocationEndpoint>[0], {
    verifier: undefined,
    deploymentTenant: TENANT_A,
    effect: stack.effect, // shared sink: any call here would be visible
  });
  await noVerifierApp.listen({ host: "127.0.0.1", port: 0 });
  const nvAddress = noVerifierApp.server.address() as AddressInfo;
  noVerifierUrl = `http://127.0.0.1:${nvAddress.port}${SUCCESSOR_INVOKE_ENDPOINT}`;
}, 120_000);

afterAll(async () => {
  await stack.close();
  await closedStack.close();
  await noVerifierApp.close();
  rmSync(join(tmpdir(), "u02-unused"), { recursive: true, force: true });
});

// -- Positives -----------------------------------------------------------------

describe("U02-P valid signed admission (real ingress, real signer, real verifier)", () => {
  it("P1 session operator: exactly one research effect with the correct covered payload", async () => {
    const before = stack.effect.calls;
    const legacyBefore = stack.legacyHandleCalls();
    const response = await injectJson(stack, operator, "POST", SUCCESSOR_FACADE_PATH, successorBody(revisionA.revision_id, "p1-jfr"));
    expect(response.statusCode, response.body).toBe(200);
    const result = response.json() as {
      api_version: string;
      job: { job_id: string; state: string; revision_id: string; tenant: string };
      submitted_by: string;
      research_fake_downstream: boolean;
    };
    expect(result.api_version).toBe(JOB_FROM_REVISION_CONTRACT_VERSION);
    expect(result.job.state).toBe("Queued");
    expect(result.job.tenant).toBe(TENANT_A);
    expect(result.job.revision_id).toBe(revisionA.revision_id);
    expect(result.submitted_by).toBe(`user:${operatorUserId}`);
    expect(result.research_fake_downstream).toBe(true);
    expect(stack.effect.calls - before).toBe(1);
    const payload = stack.effect.payloads.at(-1);
    expect(payload).toEqual({
      tenant: TENANT_A,
      revision_id: revisionA.revision_id,
      idempotency_key: "p1-jfr",
      submitted_by: `user:${operatorUserId}`,
      operation_key: "job:submit-from-revision",
    });
    // the successor flow never enters the legacy gateway/domain
    expect(stack.legacyHandleCalls() - legacyBefore).toBe(0);
    // the successor envelope carries NO query field (strict typed envelope)
    const sent = stack.lastSuccessorEnvelope();
    expect(sent).toBeDefined();
    expect("query" in (sent as object)).toBe(false);
    expect(Object.keys((sent as { principal: object }).principal).sort()).toEqual(["role", "subject", "tenant"]);
  });

  it("P2 machine Bearer token: same single-effect admission with the machine subject", async () => {
    const before = stack.effect.calls;
    const bearer: Actor = { bearer: operatorToken };
    const response = await injectJson(stack, bearer, "POST", SUCCESSOR_FACADE_PATH, successorBody(revisionA.revision_id, "p2-jfr"));
    expect(response.statusCode, response.body).toBe(200);
    const result = response.json() as { submitted_by: string; job: { tenant: string } };
    expect(result.submitted_by).toBe("machine:token:ci-bot");
    expect(result.job.tenant).toBe(TENANT_A);
    expect(stack.effect.calls - before).toBe(1);
    expect(stack.effect.payloads.at(-1)?.idempotency_key).toBe("p2-jfr");
  });

  it("P3 same-tenant admin (no selection): allowed under the pinned deployment tenant", async () => {
    const before = stack.effect.calls;
    const response = await injectJson(stack, adminA, "POST", SUCCESSOR_FACADE_PATH, successorBody(revisionA.revision_id, "p3-jfr"));
    expect(response.statusCode, response.body).toBe(200);
    expect(stack.effect.calls - before).toBe(1);
    expect(stack.effect.payloads.at(-1)?.tenant).toBe(TENANT_A);
  });
});

// -- Ingress negatives ----------------------------------------------------------

describe("U02-N ingress denials (zero effects; pinned against the real legacy ingress)", () => {
  it("N1 no credentials: 401 with the exact legacy typed body", async () => {
    const before = stack.effect.calls;
    const successor = await stack.admin.inject({
      method: "POST",
      url: SUCCESSOR_FACADE_PATH,
      payload: JSON.stringify(successorBody(revisionA.revision_id, "n1")),
      headers: { "content-type": "application/json" },
    });
    expect(successor.statusCode).toBe(401);
    expect(successor.json()).toEqual({ error: { code: "unauthorized", message: "login required" } });
    const legacy = await stack.admin.inject({
      method: "POST",
      url: "/api/v1/environments",
      payload: JSON.stringify({}),
      headers: { "content-type": "application/json" },
    });
    expect(legacy.statusCode).toBe(401);
    expect(legacy.json()).toEqual(successor.json());
    expect(stack.effect.calls - before).toBe(0);
  });

  it("N2 viewer session: 403 role denial before signing (legacy parity: 403)", async () => {
    const before = stack.effect.calls;
    const response = await injectJson(stack, viewer, "POST", SUCCESSOR_FACADE_PATH, successorBody(revisionA.revision_id, "n2"));
    expect(response.statusCode).toBe(403);
    expect(response.json().error.code).toBe("forbidden");
    const legacyViewer = await injectJson(stack, viewer, "POST", "/api/v1/environments", successorBody(revisionA.revision_id, "n2-legacy"));
    expect(legacyViewer.statusCode).toBe(403);
    expect(stack.effect.calls - before).toBe(0);
  });

  it("N3 session without / with wrong CSRF: exact legacy body, zero effects", async () => {
    const before = stack.effect.calls;
    const missing = await stack.admin.inject({
      method: "POST",
      url: SUCCESSOR_FACADE_PATH,
      payload: JSON.stringify(successorBody(revisionA.revision_id, "n3-missing")),
      headers: { cookie: operator.session?.cookie ?? "", "content-type": "application/json" },
    });
    expect(missing.statusCode).toBe(403);
    expect(missing.json()).toEqual({ error: { code: "forbidden", message: "bad csrf token" } });
    const legacyMissing = await stack.admin.inject({
      method: "POST",
      url: "/api/v1/environments",
      payload: JSON.stringify({ api_version: API_VERSION }),
      headers: { cookie: operator.session?.cookie ?? "", "content-type": "application/json" },
    });
    expect(legacyMissing.json()).toEqual(missing.json());
    const wrong = await stack.admin.inject({
      method: "POST",
      url: SUCCESSOR_FACADE_PATH,
      payload: JSON.stringify({ ...successorBody(revisionA.revision_id, "n3-wrong"), _csrf: "not-the-session-token" }),
      headers: { cookie: operator.session?.cookie ?? "", "content-type": "application/json" },
    });
    expect(wrong.statusCode).toBe(403);
    expect(wrong.json()).toEqual(missing.json());
    expect(stack.effect.calls - before).toBe(0);
  });

  it("N4 unknown Bearer token: 401, zero effects", async () => {
    const before = stack.effect.calls;
    const response = await injectJson(stack, { bearer: "ecf-unknown-token" }, "POST", SUCCESSOR_FACADE_PATH, successorBody(revisionA.revision_id, "n4"));
    expect(response.statusCode).toBe(401);
    expect(response.json()).toEqual({ error: { code: "unauthorized", message: "login required" } });
    expect(stack.effect.calls - before).toBe(0);
  });

  it("N5 CP static service admin token alone never becomes the end-user principal", async () => {
    const before = stack.effect.calls;
    // bearer alone against the successor endpoint: envelope invalid (typed),
    // never an admission — no assertion, no principal.
    const bearerOnly = await fetch(`${stack.cpUrl}${SUCCESSOR_INVOKE_ENDPOINT}`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${CP_SERVICE_TOKEN}` },
      body: JSON.stringify({ service_token: CP_SERVICE_TOKEN }),
    });
    expect(bearerOnly.status).toBe(200);
    const bearerBody = (await bearerOnly.json()) as { ok: boolean; error?: { code: string } };
    expect(bearerBody.ok).toBe(false);
    expect(bearerBody.error?.code).toBe("invalid");
    // a well-formed envelope signed by a WRONG (attacker) channel secret:
    // proof fails closed at the real verifier.
    const forged = craftEnvelope({
      secret: ATTACKER_SECRET,
      role: "admin",
      tenant: TENANT_A,
      subject: { kind: "user", subject_id: "999", username: "attacker" },
      body: JSON.stringify(successorBody(revisionA.revision_id, "n5-forged")),
    });
    const forgedResult = await postEnvelope(stack, forged);
    expect(forgedResult.body.ok).toBe(false);
    expect(forgedResult.body.error.code).toBe("unauthenticated");
    expect(stack.effect.calls - before).toBe(0);
  });
});

// -- HMAC / assertion tamper negatives (endpoint-level, real signer + verifier) --

describe("U02-T assertion tamper (every denial before any effect)", () => {
  const tamperBody = () => JSON.stringify(successorBody(revisionA.revision_id, "tamper"));

  function craftValidOperator(): { envelope: Record<string, unknown>; subject: { kind: "user"; subject_id: string; username: string } } {
    const subject = { kind: "user" as const, subject_id: "42", username: "tamper-probe" };
    return {
      envelope: craftEnvelope({ secret: SECRET, role: "operator", tenant: TENANT_A, subject, body: tamperBody() }),
      subject,
    };
  }

  it("T1 altered body after signing: forbidden at the binding check", async () => {
    const before = stack.effect.calls;
    const { envelope } = craftValidOperator();
    const tampered = { ...envelope, request: { ...(envelope.request as object), body: JSON.stringify(successorBody(revisionA.revision_id, "tamper-CHANGED")) } };
    const result = await postEnvelope(stack, tampered);
    expect(result.body).toEqual({ ok: false, error: expect.objectContaining({ code: "forbidden" }) });
    expect(result.body.error.message).toBe("assertion request binding mismatch");
    expect(stack.effect.calls - before).toBe(0);
  });

  it("T2 altered tenant on the envelope: forbidden binding mismatch", async () => {
    const before = stack.effect.calls;
    const { envelope } = craftValidOperator();
    const tampered = { ...envelope, principal: { ...(envelope.principal as object), tenant: TENANT_B } };
    const result = await postEnvelope(stack, tampered);
    expect(result.body.error.code).toBe("forbidden");
    expect(result.body.error.message).toBe("assertion request binding mismatch");
    expect(stack.effect.calls - before).toBe(0);
  });

  it("T3 altered role on the envelope: forbidden binding mismatch", async () => {
    const before = stack.effect.calls;
    const { envelope } = craftValidOperator();
    const tampered = { ...envelope, principal: { ...(envelope.principal as object), role: "admin" } };
    const result = await postEnvelope(stack, tampered);
    expect(result.body.error.code).toBe("forbidden");
    expect(result.body.error.message).toBe("assertion request binding mismatch");
    expect(stack.effect.calls - before).toBe(0);
  });

  it("T4 altered subject after signing: unauthenticated (subject-bound proof fails)", async () => {
    const before = stack.effect.calls;
    const { envelope, subject } = craftValidOperator();
    const tampered = {
      ...envelope,
      principal: { ...(envelope.principal as object), subject: { ...subject, subject_id: "43" } },
    };
    const result = await postEnvelope(stack, tampered);
    expect(result.body.error.code).toBe("unauthenticated");
    expect(result.body.error.message).toBe("assertion verification failed");
    expect(stack.effect.calls - before).toBe(0);
  });

  it("T5 altered nonce in the signed payload: unauthenticated (proof covered)", async () => {
    const before = stack.effect.calls;
    const { envelope } = craftValidOperator();
    const assertion = JSON.parse(JSON.stringify((envelope as { assertion: object }).assertion)) as {
      payload: Record<string, unknown>;
      proof: string;
    };
    assertion.payload.nonce = `${assertion.payload.nonce as string}ff`;
    const result = await postEnvelope(stack, { ...envelope, assertion });
    expect(result.body.error.code).toBe("unauthenticated");
    expect(result.body.error.message).toBe("assertion verification failed");
    expect(stack.effect.calls - before).toBe(0);
  });

  it("T6 expired assertion window: unauthenticated before any effect (full facade flow)", async () => {
    const before = stack.effect.calls;
    const originalNow = stack.signingChannel.now;
    stack.signingChannel.now = () => new Date(Date.parse(originalNow?.() ?? new Date().toISOString()) - 10 * 60 * 1000).toISOString();
    try {
      const response = await injectJson(stack, operator, "POST", SUCCESSOR_FACADE_PATH, successorBody(revisionA.revision_id, "t6-expired"));
      expect(response.statusCode).toBe(401);
      expect(response.json()).toEqual({ ok: false, error: { code: "unauthenticated", message: "assertion is outside its validity window", operation_id: null, retryable: false } });
    } finally {
      stack.signingChannel.now = originalNow;
    }
    expect(stack.effect.calls - before).toBe(0);
  });

  it("T7 legacy operation key on the successor path: forbidden binding mismatch", async () => {
    const before = stack.effect.calls;
    const envelope = craftEnvelope({
      secret: SECRET,
      role: "operator",
      tenant: TENANT_A,
      subject: { kind: "user", subject_id: "42", username: "tamper-probe" },
      body: tamperBody(),
      operationKey: "environment:create",
    });
    const result = await postEnvelope(stack, envelope);
    expect(result.body.error.code).toBe("forbidden");
    expect(result.body.error.message).toBe("assertion request binding mismatch");
    expect(stack.effect.calls - before).toBe(0);
  });

  it("T8 duplicate nonce: the exact captured envelope replays once only", async () => {
    const before = stack.effect.calls;
    const response = await injectJson(stack, operator, "POST", SUCCESSOR_FACADE_PATH, successorBody(revisionA.revision_id, "t8-first"));
    expect(response.statusCode, response.body).toBe(200);
    expect(stack.effect.calls - before).toBe(1);
    const captured = stack.lastSuccessorEnvelope();
    expect(captured).toBeDefined();
    const replay = await fetch(`${stack.cpUrl}${SUCCESSOR_INVOKE_ENDPOINT}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(captured),
    });
    expect(replay.status).toBe(200);
    const replayBody = (await replay.json()) as { ok: boolean; error?: { code: string; message: string } };
    expect(replayBody.ok).toBe(false);
    expect(replayBody.error?.code).toBe("unauthenticated");
    expect(replayBody.error?.message).toBe("assertion verification failed");
    expect(stack.effect.calls - before).toBe(1);
  });
});

// -- Configuration / tenant / query negatives -----------------------------------

describe("U02-C fail-closed configuration and one-deployment tenant policy", () => {
  it("C1 unconfigured admin assertion channel: typed 503 before any network call", async () => {
    const actor: Actor = { session: sessionFor(closedStack, "operator-closed") };
    const before = stack.effect.calls;
    const response = await injectJson(closedStack, actor, "POST", SUCCESSOR_FACADE_PATH, successorBody(revisionA.revision_id, "c1"));
    expect(response.statusCode).toBe(503);
    expect(response.json()).toEqual({
      ok: false,
      error: { code: "unavailable", message: "application API assertion channel is not configured", operation_id: null, retryable: false },
    });
    expect(stack.effect.calls - before).toBe(0);
  });

  it("C2 unconfigured CP verifier: typed unavailable with zero effects", async () => {
    const before = stack.effect.calls;
    const envelope = craftEnvelope({
      secret: SECRET,
      role: "operator",
      tenant: TENANT_A,
      subject: { kind: "user", subject_id: "42", username: "c2-probe" },
      body: JSON.stringify(successorBody(revisionA.revision_id, "c2")),
    });
    const response = await fetch(noVerifierUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(envelope),
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as { ok: boolean; error?: { code: string; message: string } };
    expect(body.ok).toBe(false);
    expect(body.error?.code).toBe("unavailable");
    expect(body.error?.message).toBe("assertion verifier is not configured");
    expect(stack.effect.calls - before).toBe(0);
  });

  it("C3 historic foreign-tenant principal (operator-b): denied by the pre-sign deployment pin", async () => {
    const before = stack.effect.calls;
    const legacyBefore = stack.legacyHandleCalls();
    const response = await injectJson(stack, operatorB, "POST", SUCCESSOR_FACADE_PATH, successorBody(revisionA.revision_id, "c3"));
    expect(response.statusCode).toBe(403);
    expect(response.json()).toEqual({
      error: { code: "forbidden", message: "successor operation requires the deployment-effective tenant", operation_id: null, retryable: false },
    });
    expect(stack.effect.calls - before).toBe(0);
    expect(stack.legacyHandleCalls() - legacyBefore).toBe(0);
  });

  it("C4 audited admin cross-tenant selection (?tenant=foreign): rejected before signing; no audit row, no CP call", async () => {
    const before = stack.effect.calls;
    const legacyBefore = stack.legacyHandleCalls();
    const auditsBefore = stack.adminStore.listAudit(200).length;
    const response = await injectJson(stack, adminA, "POST", `${SUCCESSOR_FACADE_PATH}?tenant=${TENANT_B}&audit_reason=${encodeURIComponent("u02 c4 attempt")}`, successorBody(revisionA.revision_id, "c4"));
    expect(response.statusCode).toBe(400);
    expect(response.json()).toEqual({
      error: { code: "invalid", message: "successor operation accepts no query parameters", operation_id: null, retryable: false },
    });
    expect(stack.adminStore.listAudit(200).length).toBe(auditsBefore);
    expect(stack.effect.calls - before).toBe(0);
    expect(stack.legacyHandleCalls() - legacyBefore).toBe(0);
  });

  it("C5 even a same-tenant query is rejected on the successor (no query-controlled overrides)", async () => {
    const before = stack.effect.calls;
    const response = await injectJson(stack, operator, "POST", `${SUCCESSOR_FACADE_PATH}?tenant=${TENANT_A}`, successorBody(revisionA.revision_id, "c5"));
    expect(response.statusCode).toBe(400);
    expect(response.json().error.code).toBe("invalid");
    expect(stack.effect.calls - before).toBe(0);
  });

  it("C6 successor body schema is strict: extra field / missing key / wrong api_version denied before signing", async () => {
    const before = stack.effect.calls;
    const extra = await injectJson(stack, operator, "POST", SUCCESSOR_FACADE_PATH, { ...successorBody(revisionA.revision_id, "c6a"), tenant: TENANT_A });
    expect(extra.statusCode).toBe(400);
    expect(extra.json().error.code).toBe("invalid");
    const missingKey = await injectJson(stack, operator, "POST", SUCCESSOR_FACADE_PATH, { api_version: JOB_FROM_REVISION_CONTRACT_VERSION, revision_id: revisionA.revision_id });
    expect(missingKey.statusCode).toBe(400);
    const wrongVersion = await injectJson(stack, operator, "POST", SUCCESSOR_FACADE_PATH, { api_version: API_VERSION, idempotency_key: "c6c", revision_id: revisionA.revision_id });
    expect(wrongVersion.statusCode).toBe(400);
    expect(stack.effect.calls - before).toBe(0);
  });

  it("C7 CP-side viewer payload role is denied before the effect (mirror of the legacy dispatch rule)", async () => {
    const before = stack.effect.calls;
    const envelope = craftEnvelope({
      secret: SECRET,
      role: "viewer",
      tenant: TENANT_A,
      subject: { kind: "user", subject_id: "42", username: "viewer-probe" },
      body: JSON.stringify(successorBody(revisionA.revision_id, "c7")),
    });
    const result = await postEnvelope(stack, envelope);
    expect(result.body).toEqual({ ok: false, error: { code: "forbidden", message: "viewer is read-only", operation_id: null, retryable: false } });
    expect(stack.effect.calls - before).toBe(0);
  });
});

// -- Legacy behavior + frozen S0 preservation -----------------------------------

describe("U02-R legacy S0 behavior unchanged and frozen contract bytes intact", () => {
  it("R1 legacy environment create + list through the real stack keep their exact S0 shapes", async () => {
    const revision = makeRevision(TENANT_A);
    stack.cpStore.insertPrebuiltReady(revision);
    const created = await injectJson(stack, operator, "POST", "/api/v1/environments", {
      api_version: API_VERSION,
      idempotency_key: "u02-r1-create",
      revision_id: revision.revision_id,
      workspace: {
        root: "/workspace",
        excluded_metadata: ["uid", "gid", "acl", "xattr", "timestamps", "hard_link_identity", "outside_root", "rootfs", "memory", "process", "foreign_mounts"],
      },
      compute: { cpu: 1, memory_gib: 2, max_seconds: 600 },
      network: {},
    });
    expect(created.statusCode, created.body).toBe(200);
    const createdBody = created.json() as { api_version: string; operation: { kind: string; phase: string } };
    expect(createdBody.api_version).toBe(API_VERSION);
    expect(createdBody.operation.kind).toBe("CREATE");
    const list = await injectJson(stack, operator, "GET", "/api/v1/environments");
    expect(list.statusCode).toBe(200);
    expect((list.json() as { api_version: string }).api_version).toBe(API_VERSION);
  });

  it("R2 existing legacy query behavior is preserved over the real signed channel: tenant/audit params consumed admin-side; any remaining query hits the strict envelope", async () => {
    // same-tenant ?tenant= selection is consumed admin-side and never forwarded:
    const sameTenant = await injectJson(stack, adminA, "GET", `/api/v1/environments?tenant=${TENANT_A}&audit_reason=${encodeURIComponent("u02 r2 own tenant")}`);
    expect(sameTenant.statusCode).toBe(200);
    // any remaining (non-consumable) query is forwarded and REJECTED by the
    // strict legacy envelope — the preflight-flagged wire risk, documented:
    const limitQuery = await injectJson(stack, operator, "GET", "/api/v1/environments?limit=5");
    expect(limitQuery.statusCode).toBe(400);
    expect(limitQuery.json()).toEqual({
      ok: false,
      error: { code: "invalid", message: "application invoke envelope is invalid", operation_id: null, retryable: false },
    });
  });

  it("R3 the UNCHANGED legacy gateway refuses even a validly signed successor envelope (fallback necessity)", async () => {
    const before = stack.effect.calls;
    const legacyBefore = stack.legacyHandleCalls();
    const envelope = craftEnvelope({
      secret: SECRET,
      role: "operator",
      tenant: TENANT_A,
      subject: { kind: "user", subject_id: "42", username: "r3-probe" },
      body: JSON.stringify(successorBody(revisionA.revision_id, "r3")),
    });
    const response = await fetch(`${stack.cpUrl}/v1/application/invoke`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(envelope),
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as { ok: boolean; error?: { code: string; message: string } };
    expect(body.ok).toBe(false);
    expect(body.error?.code).toBe("not_visible");
    expect(body.error?.message).toBe("resource not visible");
    expect(stack.legacyHandleCalls() - legacyBefore).toBe(1);
    expect(stack.effect.calls - before).toBe(0);
  });

  it("R4 frozen S0: contract version, action enum, mutation set and exact file bytes are intact", async () => {
    expect(APPLICATION_API_CONTRACT_VERSION).toBe("0.4.0-api001-r1");
    expect([...ApplicationActionSchema.options]).toEqual(FROZEN_ACTION_LIST);
    expect(ApplicationActionSchema.safeParse("job:submit-from-revision").success).toBe(false);
    expect(isApplicationMutation("environment:create")).toBe(true);
    const raw = readFileSync(new URL("../../packages/contracts/src/application-api.ts", import.meta.url));
    const normalized = new TextDecoder().decode(raw).replaceAll("\r\n", "\n");
    expect(sha256Hex(normalized)).toBe(FROZEN_S0_LF_SHA256);
  });

  it("R5 final effect hygiene: exactly the positive effects happened, nothing else", () => {
    expect(stack.effect.calls).toBe(4);
    expect(stack.effect.payloads.map((payload) => payload.idempotency_key)).toEqual(["p1-jfr", "p2-jfr", "p3-jfr", "t8-first"]);
  });
});
