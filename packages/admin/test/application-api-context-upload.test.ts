/**
 * API002 context-upload family — admin-side route oracles (dispatch
 * v0.4-API002-CTX1, #212; AC-CTX-1/2 at the admin boundary).
 *
 * Real two-process topology (loopback CP application gateway + admin Fastify
 * app with the real fetch transport and shared assertion secret), matching
 * application-api.test.ts. Coverage: authorized upload via operator session
 * (CSRF) and machine Bearer, natural idempotency through the real channel,
 * end-to-end upload → build:create BuildSource consumption, the security
 * negatives (viewer denied, session-no-CSRF rejected, body/header tenant and
 * uploader carriers never read, S0 pre-validation with zero CP calls, N6
 * fail-closed), plus a registrar-level direct construction proving the
 * oversized body is type-rejected by the adapter BEFORE any transport call
 * (below the deployment body limit the Fastify layer rejects earlier still).
 */
import Fastify from "fastify";
import type { FastifyInstance } from "fastify";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  ApplicationContextUploadResponseSchema,
  ManifestDigestSchema,
  ManifestMediaTypeSchema,
  buildInputFingerprint,
} from "@ecf/contracts";
import type { BuildBackendCapability, BuildRequest, StorageObjectMeta } from "@ecf/contracts";
import { createAdminServer } from "../src/server.ts";
import type { AdminServerConfig } from "../src/server.ts";
import { registerApplicationApiRoutes } from "../src/application-api.ts";
import type { ApplicationApiRouteRegistrar, ApplicationTransport } from "../src/application-api.ts";
import { AllocationManager } from "../../control-plane/src/allocation.ts";
import type { EnvironmentAcquireInput, EnvironmentAcquireResult, EnvironmentReleaseInput, EnvironmentReleaseResult } from "../../control-plane/src/allocation.ts";
import {
  createApplicationGateway,
  createHmacApplicationAssertionVerifier,
  registerApplicationRoutes,
} from "../../control-plane/src/application-gateway.ts";
import { EnvironmentService } from "../../control-plane/src/environments.ts";
import { RuntimeRevisionService } from "../../control-plane/src/runtime-revisions.ts";
import type { RuntimeManifestVerificationInput, RuntimeManifestVerificationResult, RuntimeManifestVerifier } from "../../control-plane/src/runtime-revisions.ts";
import { SqliteStore } from "../../control-plane/src/store/sqlite.ts";

const TENANT_A = "tenant-alpha";
const TENANT_B = "tenant-beta";
const SECRET = "api002-ctx-admin-suite-shared-secret-0123456789abcdef";
const BOOTSTRAP_PW = "bootstrap-pw-api002-ctx-123";
const API_VERSION = "0.4.0-api001-r1";
const DIGEST = ManifestDigestSchema.parse(`sha256:${"f".repeat(64)}`);
const MEDIA = ManifestMediaTypeSchema.parse("application/vnd.oci.image.manifest.v1+json");
const CAPABILITY: BuildBackendCapability = {
  backend_id: "buildkit-ctx-admin-test",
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
      node_id: "node-api002-ctx-1",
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

/** Counted put + head + readback storage fake (the upload path needs a real head). */
class ContextStorage {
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
  async list(prefix: string): Promise<string[]> {
    return [...this.objects.keys()].filter((key) => key.startsWith(prefix));
  }
  async getSignedUrl(): Promise<string | undefined> {
    return undefined;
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
      evidence_ref: "evidence/ctx-verify.json",
    };
  },
};

class FakeBuildBackend {
  async execute(request: BuildRequest, capability: BuildBackendCapability): Promise<unknown> {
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
      platform: "linux/amd64",
      input_fingerprint: inputFingerprint,
      provenance_ref: "evidence/ctx-provenance.json",
      log_ref: "evidence/ctx-build.log",
    };
  }
}

interface Stack {
  admin: FastifyInstance;
  adminStore: ReturnType<typeof createAdminServer>["store"];
  cpApp: FastifyInstance;
  cpStore: SqliteStore;
  storage: ContextStorage;
  gatewayCalls: Map<string, number>;
  close: () => Promise<void>;
}

async function buildStack(options: { secret?: string } = {}): Promise<Stack> {
  const cpStore = new SqliteStore(":memory:");
  const revisions = new RuntimeRevisionService({ store: cpStore, backend: new FakeBuildBackend(), capability: CAPABILITY, verifier: fakeVerifier });
  const allocator = new FakeAllocator(cpStore) as unknown as AllocationManager;
  const environments = new EnvironmentService({ store: cpStore, revisions, allocations: allocator });
  const storage = new ContextStorage();
  const gateway = createApplicationGateway({
    verifier: options.secret == null ? undefined : createHmacApplicationAssertionVerifier({ secret: options.secret }),
    store: cpStore,
    environments,
    revisions,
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
    storage,
    gatewayCalls,
    close: async () => {
      await cpApp.close();
      admin.store.close();
      await admin.app.close();
      cpStore.close();
    },
  };
}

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

const CONTEXT_BYTES = new TextEncoder().encode("admin-upload-context-fixture\nFROM node:24\n");

function uploadPayload(contextBytes: Uint8Array = CONTEXT_BYTES, dockerfilePath = "Dockerfile"): Record<string, unknown> {
  return {
    api_version: API_VERSION,
    context_b64: Buffer.from(contextBytes).toString("base64"),
    dockerfile_path: dockerfilePath,
    source_revision: "0a308b3eafcb61a65976342500a5e4447aecdb2b",
  };
}

let stack: Stack;
let operator: Actor;
let viewer: Actor;
let operatorUserId: number;

beforeAll(async () => {
  stack = await buildStack({ secret: SECRET });
  stack.adminStore.createUser("operator-ctx", "operator-pw-ctx", "operator", TENANT_A);
  stack.adminStore.createUser("viewer-ctx", "viewer-pw-ctx", "viewer", TENANT_A);
  const operatorUser = stack.adminStore.findUser("operator-ctx");
  if (operatorUser == null) throw new Error("fixture operator missing");
  operatorUserId = operatorUser.id;
  operator = { session: sessionFor(stack, "operator-ctx") };
  viewer = { session: sessionFor(stack, "viewer-ctx") };
});

afterAll(async () => {
  await stack.close();
});

// -- AC-CTX-1 (admin boundary) ---------------------------------------------------

describe("API002-AC-CTX-1 upload_route_family (admin)", () => {
  it("uploads through the operator session with CSRF and returns the CP-derived content-addressed DTO", async () => {
    const response = await injectJson(stack, operator, "POST", "/api/v1/builds/context", uploadPayload());
    expect(response.statusCode, response.body).toBe(200);
    const parsed = ApplicationContextUploadResponseSchema.parse(response.json());
    expect(parsed.context_ref).toContain(`build-contexts/tenants/${TENANT_A}/sha256/`);
    expect(parsed.uploaded_by).toBe(`user:${operatorUserId}`);
    expect(parsed.dockerfile_path).toBe("Dockerfile");
    expect(stack.storage.objects.size).toBe(1);
    expect(await stack.storage.getBytes(parsed.context_ref)).toEqual(CONTEXT_BYTES);
  });

  it("uploads through a machine Bearer with no CSRF challenge and derives the machine subject", async () => {
    const token = stack.adminStore.createApiToken("ci-ctx-bot", "operator", TENANT_A).token;
    const bearer: Actor = { bearer: token };
    const response = await injectJson(stack, bearer, "POST", "/api/v1/builds/context", uploadPayload());
    expect(response.statusCode, response.body).toBe(200);
    const parsed = ApplicationContextUploadResponseSchema.parse(response.json());
    expect(parsed.uploaded_by).toBe("machine:token:ci-ctx-bot");
    expect(parsed.context_ref).toContain(`build-contexts/tenants/${TENANT_A}/`);
  });

  it("is naturally idempotent through the real channel: same bytes ⇒ same ref, zero duplicate objects", async () => {
    const first = await injectJson(stack, operator, "POST", "/api/v1/builds/context", uploadPayload());
    const again = await injectJson(stack, operator, "POST", "/api/v1/builds/context", uploadPayload());
    expect(first.statusCode).toBe(200);
    expect(again.statusCode).toBe(200);
    const refA = ApplicationContextUploadResponseSchema.parse(first.json()).context_ref;
    const refB = ApplicationContextUploadResponseSchema.parse(again.json()).context_ref;
    expect(refB).toBe(refA);
    expect(stack.storage.objects.size).toBe(1);
  });

  it("consumes the upload response verbatim as BuildSource in build:create (end-to-end)", async () => {
    const upload = await injectJson(stack, operator, "POST", "/api/v1/builds/context", uploadPayload(CONTEXT_BYTES, "app/Dockerfile"));
    expect(upload.statusCode, upload.body).toBe(200);
    const uploaded = ApplicationContextUploadResponseSchema.parse(upload.json());
    const build = await injectJson(stack, operator, "POST", "/api/v1/builds", {
      api_version: API_VERSION,
      idempotency_key: `ctx-build-${nextId("key")}`,
      build: {
        request_id: nextId("req"),
        source: {
          source_id: nextId("src"),
          tenant: TENANT_A,
          context_ref: uploaded.context_ref,
          context_hash: uploaded.context_hash,
          dockerfile_path: uploaded.dockerfile_path,
          uploaded_by: uploaded.uploaded_by,
          source_revision: "0a308b3eafcb61a65976342500a5e4447aecdb2b",
        },
        platform: "linux/amd64",
        args: {},
        secrets: [],
      },
    });
    expect(build.statusCode, build.body).toBe(200);
    const buildBody = build.json() as { operation: { phase: string; source_id: string } };
    expect(["BUILDING", "PUSHING", "PUBLISHED"]).toContain(buildBody.operation.phase);
  });
});

// -- AC-CTX-2 (admin boundary) ---------------------------------------------------

describe("API002-AC-CTX-2 security_negatives (admin)", () => {
  it("denies a viewer session with zero CP calls (viewer is read-only on the upload mutation)", async () => {
    const before = stack.gatewayCalls.get("handle") ?? 0;
    const putsBefore = stack.storage.putCalls;
    const response = await injectJson(stack, viewer, "POST", "/api/v1/builds/context", uploadPayload());
    expect(response.statusCode).toBe(403);
    expect((stack.gatewayCalls.get("handle") ?? 0) - before).toBe(0);
    expect(stack.storage.putCalls).toBe(putsBefore);
  });

  it("rejects a session mutation without the per-session CSRF token before any CP call", async () => {
    const before = stack.gatewayCalls.get("handle") ?? 0;
    const response = await stack.admin.inject({
      method: "POST",
      url: "/api/v1/builds/context",
      payload: JSON.stringify(uploadPayload()),
      headers: { cookie: operator.session?.cookie ?? "", "content-type": "application/json" },
    });
    expect(response.statusCode).toBe(403);
    expect((response.json() as { error: { message: string } }).error.message).toBe("bad csrf token");
    expect((stack.gatewayCalls.get("handle") ?? 0) - before).toBe(0);
  });

  it("type-rejects a malformed dockerfile_path / malformed base64 / wrong api_version at the S0 pre-validation with zero CP calls", async () => {
    const before = stack.gatewayCalls.get("handle") ?? 0;
    const cases: Record<string, unknown>[] = [
      uploadPayload(CONTEXT_BYTES, "../escape/Dockerfile"),
      { ...uploadPayload(), context_b64: "!!not-base64!!" },
      { ...uploadPayload(), api_version: "0.3.0-api000-r0" },
    ];
    for (const payload of cases) {
      const response = await injectJson(stack, operator, "POST", "/api/v1/builds/context", payload);
      expect(response.statusCode, JSON.stringify(payload).slice(0, 120)).toBe(400);
      expect((response.json() as { error: { code: string } }).error.code).toBe("invalid");
    }
    expect((stack.gatewayCalls.get("handle") ?? 0) - before).toBe(0);
  });

  it("rejects body-injected tenant/uploader carriers at the strict S0 DTO — they can never influence the derivation", async () => {
    const before = stack.gatewayCalls.get("handle") ?? 0;
    for (const injected of [{ tenant: TENANT_B }, { uploaded_by: "attacker" }, { context_ref: "forge" }]) {
      const response = await injectJson(stack, operator, "POST", "/api/v1/builds/context", { ...uploadPayload(), ...injected });
      expect(response.statusCode, JSON.stringify(injected)).toBe(400);
      expect((response.json() as { error: { code: string } }).error.code).toBe("invalid");
    }
    expect((stack.gatewayCalls.get("handle") ?? 0) - before).toBe(0);
  });

  it("never reads X-Tenant / X-Uploaded-By headers: the effective tenant stays the principal tenant", async () => {
    const response = await injectJson(stack, operator, "POST", "/api/v1/builds/context", uploadPayload(), {
      "x-tenant": TENANT_B,
      "x-uploaded-by": "attacker",
    });
    expect(response.statusCode, response.body).toBe(200);
    const parsed = ApplicationContextUploadResponseSchema.parse(response.json());
    expect(parsed.context_ref).toContain(`build-contexts/tenants/${TENANT_A}/`);
    expect(parsed.uploaded_by).toBe(`user:${operatorUserId}`);
  });

  it("forbids an operator cross-tenant selection before any CP call", async () => {
    const before = stack.gatewayCalls.get("handle") ?? 0;
    const response = await injectJson(stack, operator, "POST", `/api/v1/builds/context?tenant=${TENANT_B}&audit_reason=attempt`, uploadPayload());
    expect(response.statusCode).toBe(403);
    expect((response.json() as { error: { code: string } }).error.code).toBe("forbidden");
    expect((stack.gatewayCalls.get("handle") ?? 0) - before).toBe(0);
  });

  it("fail-closes with typed 503 when the assertion channel is unconfigured (N6)", async () => {
    const closed = await buildStack({ secret: undefined });
    try {
      closed.adminStore.createUser("operator-closed-ctx", "operator-pw-ctx", "operator", TENANT_A);
      const actor: Actor = { session: sessionFor(closed, "operator-closed-ctx") };
      const response = await injectJson(closed, actor, "POST", "/api/v1/builds/context", uploadPayload());
      expect(response.statusCode).toBe(503);
      expect((response.json() as { error: { code: string; message: string } }).error.code).toBe("unavailable");
      expect((response.json() as { error: { message: string } }).error.message).toContain("not configured");
    } finally {
      await closed.close();
    }
  });

  it("leaks no credentials or URLs in any upload failure body", async () => {
    const sensitivePattern = /https?:\/\/|\b(?:bearer|basic)\s+|\b(?:authorization|credential|password|passwd|secret|session|token|signature|sig|x-amz-credential|x-amz-signature|x-amz-security-token)\s*[:=]|\b(?:AKID|LTAI)[A-Za-z0-9]{8,}/i;
    const failures = [
      (await injectJson(stack, viewer, "POST", "/api/v1/builds/context", uploadPayload())).body,
      (await injectJson(stack, operator, "POST", "/api/v1/builds/context", uploadPayload(CONTEXT_BYTES, "../escape"))).body,
      (await injectJson(stack, operator, "POST", "/api/v1/builds/context", { ...uploadPayload(), context_b64: "%%%" })).body,
    ];
    for (const body of failures) {
      expect(body, body.slice(0, 160)).not.toMatch(sensitivePattern);
    }
  });
});

// -- AC-CTX-2 oversized bound at the adapter (registrar-level direct construction) --

describe("API002-AC-CTX-2 oversized_typed_rejected_before_forwarding (adapter direct construction)", () => {
  it("type-rejects context bytes above the 64 MiB bound BEFORE any transport call (no full decode, no CP round trip)", async () => {
    const posts = new Map<string, unknown>();
    const registrar: ApplicationApiRouteRegistrar = {
      get: () => () => undefined,
      post: (path, handler) => {
        posts.set(path, handler);
      },
    };
    let transportCalls = 0;
    const transport: ApplicationTransport = {
      invoke: async () => {
        transportCalls += 1;
        return {
          status: 503,
          body: { ok: false, error: { code: "unavailable", message: "must not be reached", operation_id: null, retryable: false } },
        };
      },
    };
    registerApplicationApiRoutes(
      registrar,
      { transport, audit: () => {} },
      {
        requireViewer: () => undefined,
        requireOperator: () => ({ user: { id: 1, username: "operator-ctx", role: "operator", tenant: TENANT_A }, via: "token" }),
      },
    );
    const handler = posts.get("/api/v1/builds/context") as
      | ((req: unknown, reply: unknown) => Promise<unknown> | unknown)
      | undefined;
    if (handler == null) throw new Error("upload route was not registered");
    // Padded-max carrier decoding one byte above the 64 MiB bound.
    const fullGroups = Math.floor((64 * 1024 * 1024) / 3);
    const overBound = "A".repeat(fullGroups * 4) + "AAA=";
    let statusCode = 0;
    let sent: unknown;
    const reply = {
      status: (code: number) => ({
        send: (body: unknown) => {
          statusCode = code;
          sent = body;
          return body;
        },
      }),
      send: (body: unknown) => body,
    };
    await handler(
      { method: "POST", url: "/api/v1/builds/context", body: { api_version: API_VERSION, context_b64: overBound, dockerfile_path: "Dockerfile" } },
      reply,
    );
    expect(statusCode).toBe(400);
    expect((sent as { error: { code: string } }).error.code).toBe("invalid");
    expect(transportCalls).toBe(0);
  });
});
