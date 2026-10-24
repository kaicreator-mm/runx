/**
 * T02 (#605) — authenticated application query channel, real Admin
 * transport → CP gateway regression (F-B02 / F-B04).
 *
 * The stack is the real two-process topology (application-api.test.ts
 * precedent): the CP application gateway listens on a real loopback port and
 * the admin service reaches it with the REAL assertion transport (fetch).
 * Before T02 a request carrying any query string never reached the verifier
 * stage at all (the strict CP envelope rejected the undocumented `query`
 * field), so list/filter/pagination was broken end to end. These tests pin
 * the corrected channel:
 *  - `?limit=1` is accepted by the shared envelope schema, authenticated by
 *    the same assertion (canonical-query digest) and observed by the handler;
 *  - a one-character query change in flight is rejected (binding divergence);
 *  - ambiguous duplicate and oversized queries fail closed typed admin-side
 *    before any assertion is signed.
 */
import Fastify from "fastify";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  EnvironmentOperationSchema,
  EnvironmentSchema,
  ManifestDigestSchema,
  ManifestMediaTypeSchema,
  RUNTIME_REVISION_CONTRACT_VERSION,
  RuntimeOwnerSchema,
  RuntimeRevisionRecordSchema,
} from "@ecf/contracts";
import type { BuildBackendCapability, BuildRequest, RuntimeOwner, RuntimeRevisionRecord, Timestamp } from "@ecf/contracts";
import { createAdminServer } from "../src/server.ts";
import type { AdminServerConfig } from "../src/server.ts";
import { AllocationManager } from "../../control-plane/src/allocation.ts";
import type { EnvironmentAcquireInput, EnvironmentAcquireResult } from "../../control-plane/src/allocation.ts";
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
const SECRET = "api002-query-suite-shared-secret-0123456789abcdef";
const BOOTSTRAP_PW = "bootstrap-pw-api002-query-123";
const NOW: Timestamp = "2026-10-05T08:00:00Z";
const API_VERSION = "0.4.0-api001-r1";
const DIGEST = ManifestDigestSchema.parse(`sha256:${"d".repeat(64)}`);
const MEDIA = ManifestMediaTypeSchema.parse("application/vnd.oci.image.manifest.v1+json");
const CAPABILITY: BuildBackendCapability = {
  backend_id: "buildkit-query-test",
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
      node_id: "node-query-1",
      cpu: input.requirement.cpu,
      memory_gib: input.requirement.memory_gib,
      lease_id: null,
      lease_epoch: null,
      state: "live",
      release_effect_key: null,
      release_outcome: null,
      last_error: null,
      created_at: NOW,
      updated_at: NOW,
    });
    const record = this.store.getAllocation(allocationId);
    if (record == null) throw new Error("fixture allocation missing after claim");
    return { status: "allocated", allocation: record };
  }
}

class MapStorage {
  readonly scheme = "oss" as const;
  async put(key: string, data: Uint8Array): Promise<{ size_bytes: number }> {
    void key;
    void data;
    return { size_bytes: 0 };
  }
  async getBytes(): Promise<Uint8Array | undefined> {
    return undefined;
  }
  async head(): Promise<undefined> {
    return undefined;
  }
  async delete(): Promise<void> {}
  async list(): Promise<string[]> {
    return [];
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
      evidence_ref: "evidence/query-verify.json",
    };
  },
};

class FakeBuildBackend {
  async execute(_request: BuildRequest, _capability: BuildBackendCapability): Promise<unknown> {
    return {
      kind: "SUCCEEDED_PUBLISHED",
      repository: "registry.example.test/runx/runtime",
      manifest_digest: DIGEST,
      manifest_media_type: MEDIA,
      platform: "linux/amd64",
      input_fingerprint: `sha256:${"4".repeat(64)}`,
      provenance_ref: "evidence/query-provenance.json",
      log_ref: "evidence/query-build.log",
    };
  }
}

interface Stack {
  admin: ReturnType<typeof createAdminServer>["app"];
  adminStore: ReturnType<typeof createAdminServer>["store"];
  cpStore: SqliteStore;
  owners: Map<string, RuntimeOwner>;
  close: () => Promise<void>;
}

function makeRevision(tenant: string): RuntimeRevisionRecord {
  seq += 1;
  return RuntimeRevisionRecordSchema.parse({
    contract_version: RUNTIME_REVISION_CONTRACT_VERSION,
    revision_id: `rev-query-${seq}`,
    tenant,
    source_kind: "prebuilt",
    prebuilt_index: `index-query-${seq}`,
    platform: "linux/amd64",
    repository: "registry.example.test/runx/runtime",
    manifest_digest: DIGEST,
    manifest_media_type: MEDIA,
    state: "READY",
    publication: { complete: true, platform_verified: true, verified_at: NOW },
    created_at: NOW,
  });
}

function makeOwner(envId: string, generation: number, ownerId: string, allocationId: string): RuntimeOwner {
  return RuntimeOwnerSchema.parse({
    owner_id: ownerId,
    env_id: envId,
    generation,
    allocation: { kind: "fixed_pool", allocation_id: allocationId },
    node_id: "node-query-1",
    agent_incarnation_id: "agent-inc-query-1",
    materialization_id: `mat-${ownerId}`,
    actual_digest: DIGEST,
    workspace_instance: `ws-${ownerId}`,
    capability_id: "env-cap-query",
    enforcer_id: "enforcer-query",
    ended_at: null,
  });
}

/** Store-seeded READY environment (application-gateway.test.ts fixture pattern). */
function seedReadyEnvironment(store: SqliteStore, owners: Map<string, RuntimeOwner>): string {
  const revision = makeRevision(TENANT_A);
  store.insertPrebuiltReady(revision);
  const envId = nextId("env");
  const ownerId = nextId("own");
  const owner = makeOwner(envId, 1, ownerId, `pool-${ownerId}`);
  const opId = nextId("op");
  const claim = store.claimEnvironmentCreate({
    environment: EnvironmentSchema.parse({
      env_id: envId,
      tenant: TENANT_A,
      revision_id: revision.revision_id,
      workspace_contract: { root: "/workspace/env", contract_version: "0.4.0-chk001-r1" },
      compute: { cpu: 2, memory_gib: 4, max_seconds: 1800 },
      network: {},
      state: "CREATING",
      generation: 1,
      state_version: 0,
      current_owner_id: null,
      current_checkpoint_id: null,
      next_checkpoint_revision: 1,
      active_operation_id: null,
      deleted_at: null,
    }),
    operation: EnvironmentOperationSchema.parse({
      op_id: opId,
      env_id: envId,
      expected_generation: 1,
      expected_state_version: 0,
      kind: "CREATE",
      idempotency_key: `create-${envId}`,
      input_hash: `sha256:${"1".repeat(64)}`,
      phase: "ADMITTED",
      pinned_owner_id: null,
      pinned_checkpoint_id: null,
      effect_ids: [],
      result: null,
      error: null,
    }),
    operationToken: `tok-${envId}`,
    consumerReference: {
      tenant: TENANT_A,
      revision_id: revision.revision_id,
      consumer_kind: "environment",
      consumer_id: envId,
    },
    createdAt: NOW,
  });
  if (claim.kind !== "created") throw new Error("fixture create did not converge");
  const allocationId = `pool-${ownerId}`;
  store.claimAllocationIntent({
    allocation_id: allocationId,
    consumer_kind: "environment",
    consumer_id: envId,
    generation: 1,
    owner_id: ownerId,
    acquire_effect_key: `effect-${allocationId}`,
    input_hash: `sha256:${"2".repeat(64)}`,
    resource_kind: "fixed_pool",
    node_id: "node-query-1",
    cpu: 2,
    memory_gib: 4,
    lease_id: null,
    lease_epoch: null,
    state: "live",
    release_effect_key: null,
    release_outcome: null,
    last_error: null,
    created_at: NOW,
    updated_at: NOW,
  });
  store.recordEnvironmentAllocation({
    fence: { envId, opId: claim.operation.op_id, operationToken: `tok-${envId}`, generation: 1, ownerId, stateVersion: 0 },
    allocationId,
    effectId: `effect-${allocationId}`,
    updatedAt: NOW,
  });
  store.commitEnvironmentReady({
    fence: { envId, opId: claim.operation.op_id, operationToken: `tok-${envId}`, generation: 1, ownerId: null, stateVersion: 0 },
    facts: {
      owner,
      revisionId: revision.revision_id,
      actualDigest: DIGEST,
      rootMaterialized: true,
      enforcerReady: true,
    },
    updatedAt: NOW,
  });
  owners.set(`${envId}:${ownerId}`, owner);
  return envId;
}

async function buildStack(): Promise<Stack> {
  const cpStore = new SqliteStore(":memory:");
  const revisions = new RuntimeRevisionService({
    store: cpStore,
    backend: new FakeBuildBackend(),
    capability: CAPABILITY,
    verifier: fakeVerifier,
    now: () => NOW,
  });
  const environments = new EnvironmentService({
    store: cpStore,
    revisions,
    allocations: new FakeAllocator(cpStore) as unknown as AllocationManager,
    now: () => NOW,
  });
  const owners = new Map<string, RuntimeOwner>();
  const gateway = createApplicationGateway({
    verifier: createHmacApplicationAssertionVerifier({ secret: SECRET }),
    store: cpStore,
    environments,
    revisions,
    ownerProjection: (input) => owners.get(`${input.env_id}:${input.owner_id}`),
    storage: new MapStorage(),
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
    applicationAssertionSecret: SECRET,
  };
  const admin = createAdminServer(config as AdminServerConfig);
  return {
    admin: admin.app,
    adminStore: admin.store,
    cpStore,
    owners,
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

let stack: Stack;
let operatorCookie: string;

beforeAll(async () => {
  stack = await buildStack();
  stack.adminStore.createUser("operator-q", "operator-pw-query", "operator", TENANT_A);
  operatorCookie = sessionFor(stack, "operator-q").cookie;
  // Two READY environments so a limit=1 page is observable.
  seedReadyEnvironment(stack.cpStore, stack.owners);
  seedReadyEnvironment(stack.cpStore, stack.owners);
});

afterAll(async () => {
  await stack.close();
});

async function adminGet(url: string): Promise<{ statusCode: number; json: () => any }> {
  const response = await stack.admin.inject({
    method: "GET",
    url,
    headers: { cookie: operatorCookie },
  });
  return { statusCode: response.statusCode, json: () => response.json() };
}

describe("T02 F-B02 — real Admin transport -> CP gateway query channel", () => {
  it("carries ?limit=1 end to end: accepted by the shared envelope schema, authenticated, and observed by the CP handler", async () => {
    const response = await adminGet("/api/v1/environments?limit=1");
    expect(response.statusCode, JSON.stringify(response.json())).toBe(200);
    const body = response.json() as { environments: unknown[] };
    expect(Array.isArray(body.environments)).toBe(true);
    expect(body.environments.length).toBe(1);
  });

  it("carries a multi-parameter filter/pagination query end to end", async () => {
    const response = await adminGet("/api/v1/environments?limit=2&state=READY");
    expect(response.statusCode, JSON.stringify(response.json())).toBe(200);
    const body = response.json() as { environments: unknown[] };
    expect(Array.isArray(body.environments)).toBe(true);
  });

  it("still serves the no-query list (regression floor: absence keeps the historical unsigned-adjacent-free shape)", async () => {
    const response = await adminGet("/api/v1/environments");
    expect(response.statusCode, JSON.stringify(response.json())).toBe(200);
    const body = response.json() as { environments: unknown[] };
    expect(body.environments.length).toBe(2);
  });

  it("rejects a one-character in-flight query change (real transport, tampered envelope) as a forbidden binding divergence", async () => {
    // Wrap the REAL admin transport fetch: forward to the real CP gateway but
    // flip one character of the canonical query after signing.
    const originalFetch = globalThis.fetch;
    const tamper = async (url: string | URL | globalThis.Request, init?: RequestInit): Promise<Response> => {
      if (init?.body != null && typeof init.body === "string") {
        const envelope = JSON.parse(init.body) as { query?: string };
        if (envelope.query === "limit=1") {
          envelope.query = "limit=2";
          init = { ...init, body: JSON.stringify(envelope) };
        }
      }
      return originalFetch(url, init);
    };
    globalThis.fetch = tamper as typeof fetch;
    try {
      const response = await adminGet("/api/v1/environments?limit=1");
      expect(response.statusCode).toBe(403);
      const body = response.json() as { ok: boolean; error: { code: string; message: string } };
      expect(body.ok).toBe(false);
      expect(body.error.code).toBe("forbidden");
      expect(body.error.message).toContain("binding mismatch");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

describe("T02 F-B04 — admin-side canonical query fail-closed (before any assertion is signed)", () => {
  it("rejects ambiguous duplicate query parameters with typed 400 invalid", async () => {
    const response = await adminGet("/api/v1/environments?limit=1&limit=2");
    expect(response.statusCode).toBe(400);
    const body = response.json() as { ok: boolean; error: { code: string; message: string } };
    expect(body.error.code).toBe("invalid");
    expect(body.error.message).toContain("ambiguous");
  });

  it("rejects an oversized query with typed 400 invalid", async () => {
    const response = await adminGet(`/api/v1/environments?pad=${"x".repeat(5000)}`);
    expect(response.statusCode).toBe(400);
    const body = response.json() as { ok: boolean; error: { code: string } };
    expect(body.error.code).toBe("invalid");
  });
});
