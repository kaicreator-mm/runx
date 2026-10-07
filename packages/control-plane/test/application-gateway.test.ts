/**
 * API002 control-plane application gateway tests (dispatch v0.4-API002-B1).
 *
 * Direct-construction + boundary coverage for the bound TEST_MATRIX oracles
 * that live at the CP verification boundary: K1 assertion binding/nonce/expiry
 * (DC-K1-*), N2 not-visible truth with env-row-first polling (bound Q4),
 * N4/K2 tenant invariance, N6 fail-closed configuration, DC-K4 signed-URL
 * after-authz, K5 acceptance truth (DC-K5) and F2 idempotency at the gateway
 * surface. Every rejection leaves zero domain calls (call-counted proxies).
 * No host networking is used; the real multi-process channel is API002-P4
 * evidence.
 */
import { describe, expect, it } from "vitest";
import {
  ApplicationAcceptedOperationSchema,
  ApplicationBuildStatusResponseSchema,
  ApplicationOperationPollResponseSchema,
  EnvironmentOperationSchema,
  EnvironmentSchema,
  ManifestDigestSchema,
  ManifestMediaTypeSchema,
  RUNTIME_REVISION_CONTRACT_VERSION,
  RuntimeOwnerSchema,
  RuntimeRevisionRecordSchema,
  buildInputFingerprint,
  sha256Hex,
  stableStringify,
} from "@ecf/contracts";
import type { BuildBackendCapability, BuildRequest, Timestamp } from "@ecf/contracts";
import { AllocationManager } from "../src/allocation.ts";
import type { EnvironmentAcquireInput, EnvironmentAcquireResult, EnvironmentReleaseInput, EnvironmentReleaseResult } from "../src/allocation.ts";
import {
  APPLICATION_ASSERTION_TTL_SECONDS,
  applicationAssertionProof,
  createApplicationGateway,
  createHmacApplicationAssertionVerifier,
  matchApplicationRoute,
} from "../src/application-gateway.ts";
import type { ApplicationInvokeEnvelope } from "../src/application-gateway.ts";
import { CheckpointSaveService } from "../src/checkpoint-save.ts";
import { EnvironmentAgentRegistry } from "../src/environment-agent-registry.ts";
import { EnvironmentService } from "../src/environments.ts";
import { ReleaseOrchestrationService } from "../src/release-orchestration.ts";
import { ResumeOrchestrationService } from "../src/resume-orchestration.ts";
import { RuntimeRevisionService } from "../src/runtime-revisions.ts";
import type { RuntimeManifestVerificationInput, RuntimeManifestVerificationResult, RuntimeManifestVerifier } from "../src/runtime-revisions.ts";
import { EnvironmentStoreError, SqliteStore } from "../src/store/sqlite.ts";
import type { EnvironmentReadyFacts } from "../src/store/sqlite.ts";

const NOW: Timestamp = "2026-10-05T08:00:00Z";
const TENANT = "tenant-gw-a";
const OTHER_TENANT = "tenant-gw-b";
const SECRET = "api002-gw-shared-channel-secret-0123456789abcdef";
const AGENT_SECRET = "api002-agent-secret-should-never-admit-principals";
const DIGEST = ManifestDigestSchema.parse(`sha256:${"c".repeat(64)}`);
const MEDIA = ManifestMediaTypeSchema.parse("application/vnd.oci.image.manifest.v1+json");
const CAPABILITY: BuildBackendCapability = {
  backend_id: "buildkit-gw-test",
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

/**
 * Store-backed ENV002/RES001/RES002 allocator port (environment-lifecycle
 * fixture pattern): acquire seeds the durable allocation row and returns it;
 * release marks the exact row released under the supplied effect key.
 */
class FakeAllocator {
  private readonly store: SqliteStore;
  acquireCalls = 0;
  releaseCalls = 0;
  /**
   * Test disposition for the release call: RELEASED (default) or AMBIGUOUS —
   * the real ALLOC001 `markReleaseAmbiguous` semantics (row moves to
   * `ambiguous`, never `released`; the exact ownership release stays
   * unconfirmed), used to drive the #217 release-ambiguous window fixture.
   */
  releaseStatus: "RELEASED" | "AMBIGUOUS" = "RELEASED";
  constructor(store: SqliteStore) {
    this.store = store;
  }
  async acquireEnvironment(input: EnvironmentAcquireInput): Promise<EnvironmentAcquireResult> {
    this.acquireCalls += 1;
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
      node_id: "node-gw-1",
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
  async releaseEnvironment(input: EnvironmentReleaseInput): Promise<EnvironmentReleaseResult> {
    this.releaseCalls += 1;
    const record = this.store.getAllocation(input.allocationId);
    if (record == null) throw new Error("fixture allocation missing for release");
    if (this.releaseStatus === "AMBIGUOUS") {
      const ambiguous = this.store.updateAllocation(
        input.allocationId,
        { state: "ambiguous", release_effect_key: input.effectKey, release_outcome: "ambiguous", last_error: "fixture uncertain provider release" },
        NOW,
      );
      if (ambiguous == null) throw new Error("fixture allocation missing after the ambiguous release");
      return { status: "AMBIGUOUS", reason: "fixture uncertain provider release", allocation: ambiguous };
    }
    const updated = this.store.updateAllocation(
      input.allocationId,
      { state: "released", release_effect_key: input.effectKey, release_outcome: "RELEASED" },
      NOW,
    );
    if (updated == null) throw new Error("fixture allocation missing after release");
    return { status: "RELEASED", allocation: updated };
  }
}

function callCounter<T extends object>(target: T): { counted: T; counts: Map<string, number> } {
  const counts = new Map<string, number>();
  const counted = new Proxy(target, {
    get(actual, property, receiver) {
      const value = Reflect.get(actual, property, receiver);
      if (typeof value === "function") {
        return (...args: unknown[]) => {
          counts.set(String(property), (counts.get(String(property)) ?? 0) + 1);
          return value.apply(actual, args);
        };
      }
      return value;
    },
  });
  return { counted, counts };
}

// ---------------------------------------------------------------------------
// Fixtures (release-orchestration.test.ts / environment-lifecycle.test.ts
// wiring precedent: real store + services + registry seams, fake edges).
// ---------------------------------------------------------------------------

function makeRevision(tenant: string = TENANT) {
  return RuntimeRevisionRecordSchema.parse({
    contract_version: RUNTIME_REVISION_CONTRACT_VERSION,
    revision_id: nextId("rev"),
    tenant,
    source_kind: "prebuilt",
    prebuilt_index: "index-linux-amd64",
    platform: "linux/amd64",
    repository: "registry.example.test/runx/runtime",
    manifest_digest: DIGEST,
    manifest_media_type: MEDIA,
    state: "READY",
    publication: { complete: true, platform_verified: true, verified_at: NOW },
    created_at: NOW,
  });
}

function makeOwner(envId: string, generation: number, ownerId = nextId("own")) {
  return RuntimeOwnerSchema.parse({
    owner_id: ownerId,
    env_id: envId,
    generation,
    allocation: { kind: "fixed_pool", allocation_id: `pool-${ownerId}` },
    node_id: "node-gw-1",
    agent_incarnation_id: "agent-inc-gw-1",
    materialization_id: `mat-${ownerId}`,
    actual_digest: DIGEST,
    workspace_instance: `ws-${ownerId}`,
    capability_id: "env-cap-gw",
    enforcer_id: "enforcer-gw",
    ended_at: null,
  });
}

function readyEnvironment(store: SqliteStore, tenant: string = TENANT) {
  const revision = makeRevision(tenant);
  store.insertPrebuiltReady(revision);
  const envId = nextId("env");
  const ownerId = nextId("own");
  const owner = makeOwner(envId, 1, ownerId);
  const createdAt = NOW;
  const opId = nextId("op");
  const claim = store.claimEnvironmentCreate({
    environment: EnvironmentSchema.parse({
      env_id: envId,
      tenant,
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
      tenant,
      revision_id: revision.revision_id,
      consumer_kind: "environment",
      consumer_id: envId,
    },
    createdAt,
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
    node_id: "node-gw-1",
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
    fence: {
      envId,
      opId: claim.operation.op_id,
      operationToken: `tok-${envId}`,
      generation: 1,
      ownerId,
      stateVersion: 0,
    },
    allocationId,
    effectId: `effect-${allocationId}`,
    updatedAt: NOW,
  });
  const facts: EnvironmentReadyFacts = {
    owner,
    revisionId: revision.revision_id,
    actualDigest: DIGEST,
    rootMaterialized: true,
    enforcerReady: true,
  };
  const ready = store.commitEnvironmentReady({
    fence: {
      envId,
      opId: claim.operation.op_id,
      operationToken: `tok-${envId}`,
      generation: 1,
      ownerId: null,
      stateVersion: 0,
    },
    facts,
    updatedAt: NOW,
  });
  return { environment: ready, owner, revision, allocationId, opId: claim.operation.op_id };
}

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
      platform: request.platform,
      input_fingerprint: inputFingerprint,
      provenance_ref: "evidence/gw-provenance.json",
      log_ref: "evidence/gw-build.log",
    };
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
      evidence_ref: "evidence/gw-verify.json",
    };
  },
};

class SigningStorage {
  signCalls = 0;
  lastMode: string | null = null;
  readonly scheme = "oss" as const;
  private readonly canSign: boolean;
  constructor(canSign: boolean) {
    this.canSign = canSign;
  }
  async put(): Promise<never> {
    throw new Error("not needed");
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
  async getSignedUrl(_key: string, _ttlSeconds: number, mode: "read" | "write"): Promise<string | undefined> {
    this.signCalls += 1;
    this.lastMode = mode;
    if (!this.canSign) return undefined;
    return `https://oss.example.test/signed/gw-${this.signCalls}?signature=GWFAKE&expires=300`;
  }
}

interface Harness {
  store: SqliteStore & object;
  storeCounts: Map<string, number>;
  environments: EnvironmentService;
  envCounts: Map<string, number>;
  checkpointSave: CheckpointSaveService;
  gateway: ReturnType<typeof buildGateway>;
  storage: SigningStorage;
  owners: Map<string, ReturnType<typeof makeOwner>>;
  env: ReturnType<typeof readyEnvironment>;
  /** The fixture allocator (release disposition switchable per test). */
  allocator: FakeAllocator;
  revisions: RuntimeRevisionService;
}

function buildGateway(deps: {
  store: SqliteStore;
  environments: EnvironmentService;
  revisions: RuntimeRevisionService;
  release?: ReleaseOrchestrationService;
  checkpointSave?: CheckpointSaveService;
  resume?: ResumeOrchestrationService;
  owners?: Map<string, ReturnType<typeof makeOwner>>;
  storage?: SigningStorage;
  withVerifier?: boolean;
}) {
  return createApplicationGateway({
    verifier: deps.withVerifier === false ? undefined : createHmacApplicationAssertionVerifier({ secret: SECRET, now: () => NOW }),
    store: deps.store,
    environments: deps.environments,
    revisions: deps.revisions,
    release: deps.release,
    checkpointSave: deps.checkpointSave,
    resume: deps.resume,
    resumeWorker: () => ({ agent_incarnation_id: "agent-inc-gw-resume" }),
    ownerProjection: deps.owners == null
      ? undefined
      : (input) => {
          const owner = deps.owners?.get(`${input.env_id}:${input.owner_id}`);
          return owner ?? undefined;
        },
    storage: deps.storage,
    buildCapability: CAPABILITY,
    now: () => NOW,
  });
}

function harness(options: { withVerifier?: boolean; canSign?: boolean } = {}): Harness {
  const store = new SqliteStore(":memory:");
  const countedStore = callCounter(store);
  const backend = new FakeBuildBackend();
  const revisions = new RuntimeRevisionService({
    store,
    backend,
    capability: CAPABILITY,
    verifier: fakeVerifier,
    now: () => NOW,
  });
  const allocator = new FakeAllocator(store);
  const environments = new EnvironmentService({ store, revisions, allocations: allocator as unknown as AllocationManager, now: () => NOW });
  const countedEnvironments = callCounter(environments);
  const registry = new EnvironmentAgentRegistry({ store, environments, gate: null, now: () => NOW });
  const release = new ReleaseOrchestrationService({ store, registry, environments, allocator, now: () => NOW });
  const save = new CheckpointSaveService({ store, registry, now: () => NOW });
  const resume = new ResumeOrchestrationService({ store, registry, environments, allocator, now: () => NOW });
  const owners = new Map<string, ReturnType<typeof makeOwner>>();
  const env = readyEnvironment(store);
  owners.set(`${env.environment.env_id}:${env.owner.owner_id}`, env.owner);
  registry.registerReleaseCheckpointCaptureHandler(async (command) => ({
    disposition: "CAPTURED",
    checkpoint_id: command.checkpoint_id,
    manifest_identity_sha256: sha256Hex(`manifest:${command.command_id}`),
    entry_count: 2,
    archive: { sha256: sha256Hex(`archive:${command.command_id}`), size_bytes: 128 },
    manifest_object: { sha256: sha256Hex(`manifest-obj:${command.command_id}`), size_bytes: 64 },
    archive_object_ref: { storage_key: `${command.storage.op_prefix}archive.pax` },
    manifest_object_ref: { storage_key: `${command.storage.op_prefix}manifest.json` },
    backing: {
      object_present: true,
      put_completed: true,
      readback_completed: true,
      expected_archive_sha256: sha256Hex(`archive:${command.command_id}`),
      observed_archive_sha256: sha256Hex(`archive:${command.command_id}`),
      expected_archive_size_bytes: 128,
      observed_archive_size_bytes: 128,
      expected_manifest_sha256: sha256Hex(`manifest-obj:${command.command_id}`),
      observed_manifest_sha256: sha256Hex(`manifest-obj:${command.command_id}`),
      expected_manifest_size_bytes: 64,
      observed_manifest_size_bytes: 64,
    },
  }));
  const storage = new SigningStorage(options.canSign ?? true);
  const gateway = buildGateway({
    store,
    environments,
    revisions,
    release,
    checkpointSave: save,
    resume,
    owners,
    storage,
    withVerifier: options.withVerifier,
  });
  return {
    store: countedStore.counted as SqliteStore & object,
    storeCounts: countedStore.counts,
    environments: countedEnvironments.counted as EnvironmentService,
    envCounts: countedEnvironments.counts,
    checkpointSave: save,
    gateway,
    storage,
    owners,
    env,
    allocator,
    revisions,
  };
}

// ---------------------------------------------------------------------------
// Assertion envelope builders.
// ---------------------------------------------------------------------------

interface SignOptions {
  method?: "GET" | "POST";
  path: string;
  body?: string;
  tenant?: string;
  role?: "viewer" | "operator" | "admin";
  /** Overrides the SIGNED operation key (divergence probes only). */
  operationKey?: string;
  keyId?: string;
  issuedAt?: string;
  expiresAt?: string;
  nonce?: string;
  secret?: string;
  principalTenant?: string;
  principalRole?: "viewer" | "operator" | "admin";
  /** Divergence probes: SENT request facts that differ from the signed ones. */
  sendMethod?: "GET" | "POST";
  sendPath?: string;
  sendBody?: string;
}

function signEnvelope(options: SignOptions): ApplicationInvokeEnvelope {
  const method = options.method ?? "GET";
  const tenant = options.tenant ?? TENANT;
  const role = options.role ?? "operator";
  const issuedAt = options.issuedAt ?? NOW;
  const expiresAt = options.expiresAt ?? new Date(Date.parse(issuedAt) + APPLICATION_ASSERTION_TTL_SECONDS * 1000).toISOString();
  // The default operation key is derived from the actual request route so a
  // normally-signed envelope always binds; explicit overrides create the
  // divergence probes for DC-K1-binding-fields.
  const sendMethod = options.sendMethod ?? method;
  const sendPath = options.sendPath ?? options.path;
  const sendBody = options.sendBody ?? options.body;
  const derived = matchApplicationRoute(sendMethod, sendPath)?.operationKey ?? "unknown:route";
  const payload = {
    method,
    path: options.path,
    body_sha256: sha256Hex(options.body ?? ""),
    tenant,
    role,
    issued_at: issuedAt,
    expires_at: expiresAt,
    nonce: options.nonce ?? nextId("nonce"),
    operation_key: options.operationKey ?? derived,
  };
  const proof = applicationAssertionProof(options.secret ?? SECRET, payload);
  return {
    assertion: { key_id: options.keyId ?? "application-assertion-v1", payload, proof },
    principal: {
      tenant: options.principalTenant ?? tenant,
      role: options.principalRole ?? role,
    },
    request: { method: sendMethod, path: sendPath, body: sendBody },
  };
}

function errorOf(result: { ok: boolean; error?: { code: string; message: string; operation_id?: string | null } }): { code: string; message: string; operation_id?: string | null } {
  if (result.ok) throw new Error("expected the gateway call to fail");
  return result.error as { code: string; message: string; operation_id?: string | null };
}

// ---------------------------------------------------------------------------
// K1 — assertion integrity at the CP boundary.
// ---------------------------------------------------------------------------

describe("API002-N6 / API002-DC-K1-verifier-unconfigured", () => {
  it("fail-closes every route with typed unavailable and zero domain calls when the verifier is unconfigured", async () => {
    const h = harness({ withVerifier: false });
    const envelope = signEnvelope({ path: "/api/v1/environments" });
    const result = await h.gateway.handle(envelope);
    expect(result.ok).toBe(false);
    const error = errorOf(result);
    expect(error.code).toBe("unavailable");
    expect(error.message).toContain("verifier is not configured");
    expect(h.envCounts.get("list") ?? 0).toBe(0);
    expect(h.envCounts.get("get") ?? 0).toBe(0);
    expect(h.storeCounts.get("getEnvironmentOperation") ?? 0).toBe(0);

    const mutation = await h.gateway.handle(
      signEnvelope({
        method: "POST",
        path: `/api/v1/environments/${h.env.environment.env_id}/save`,
        body: JSON.stringify({
          api_version: "0.4.0-api001-r1",
          action: "save",
          env_id: h.env.environment.env_id,
          idempotency_key: "save-gw-1",
          expected_generation: 1,
          expected_state_version: 1,
        }),
        operationKey: "environment:save",
      }),
    );
    expect(mutation.ok).toBe(false);
    expect(errorOf(mutation).code).toBe("unavailable");
    expect(h.envCounts.get("claimOperation") ?? 0).toBe(0);
  });

  it("rejects the bare CP service token and agent-token-shaped proofs as principal proof (API002-DC-MN-no-agent-channel-reuse)", async () => {
    const h = harness();
    const agentSigned = signEnvelope({ path: "/api/v1/environments", secret: AGENT_SECRET });
    const result = await h.gateway.handle(agentSigned);
    expect(result.ok).toBe(false);
    expect(errorOf(result).code).toBe("unauthenticated");
    // A body carrying a service token instead of an assertion never parses.
    const bare = await h.gateway.handle({ service_token: "Bearer whatever", tenant: TENANT });
    expect(bare.ok).toBe(false);
    expect(errorOf(bare).code).toBe("invalid");
  });
});

describe("API002-N5 / API002-DC-K1-binding-fields", () => {
  it("admits a correctly signed, fresh, bound assertion", async () => {
    const h = harness();
    const result = await h.gateway.handle(signEnvelope({ path: "/api/v1/environments" }));
    expect(result.ok).toBe(true);
  });

  const cases: { name: string; mutate: (options: SignOptions) => SignOptions }[] = [
    { name: "path", mutate: (o) => ({ ...o, sendPath: "/api/v1/environments/divergent" }) },
    { name: "body", mutate: (o) => ({ ...o, body: '{"signed":true}', sendBody: '{"tampered":true}' }) },
    { name: "method", mutate: (o) => ({ ...o, sendMethod: "POST" }) },
    { name: "tenant", mutate: (o) => ({ ...o, principalTenant: OTHER_TENANT }) },
    { name: "role", mutate: (o) => ({ ...o, principalRole: "admin" }) },
    { name: "operation_key", mutate: (o) => ({ ...o, operationKey: "environment:read" }) },
  ];
  for (const testCase of cases) {
    it(`rejects a ${testCase.name} binding divergence as forbidden before any domain call (DC-K1-binding-fields)`, async () => {
      const h = harness();
      const envelope = signEnvelope(testCase.mutate({ path: "/api/v1/environments" }));
      const result = await h.gateway.handle(envelope);
      expect(result.ok).toBe(false);
      const error = errorOf(result);
      expect(error.code).toBe("forbidden");
      expect(error.message).toContain("binding mismatch");
      expect(h.envCounts.get("list") ?? 0).toBe(0);
    });
  }

  it("rejects a tampered proof as unauthenticated (API002-N5)", async () => {
    const h = harness();
    const envelope = signEnvelope({ path: "/api/v1/environments" });
    envelope.assertion.proof = envelope.assertion.proof.slice(0, -2) + (envelope.assertion.proof.endsWith("aa") ? "bb" : "aa");
    const result = await h.gateway.handle(envelope);
    expect(errorOf(result).code).toBe("unauthenticated");
    expect(h.envCounts.get("list") ?? 0).toBe(0);
  });

  it("rejects an unknown key_id as unauthenticated (API002-N5)", async () => {
    const h = harness();
    const result = await h.gateway.handle(signEnvelope({ path: "/api/v1/environments", keyId: "rogue-key" }));
    expect(errorOf(result).code).toBe("unauthenticated");
  });
});

describe("API002-DC-K1-expiry-boundary / API002-DC-K1-nonce-replay", () => {
  it("admits issued_at == now, rejects now == expires_at and expires_at == issued_at", async () => {
    const h = harness();
    const atIssuance = await h.gateway.handle(signEnvelope({ path: "/api/v1/environments", issuedAt: NOW }));
    expect(atIssuance.ok).toBe(true);

    const atExpiry = await h.gateway.handle(
      signEnvelope({
        path: "/api/v1/environments",
        issuedAt: new Date(Date.parse(NOW) - APPLICATION_ASSERTION_TTL_SECONDS * 1000).toISOString(),
        expiresAt: NOW,
      }),
    );
    expect(atExpiry.ok).toBe(false);
    expect(errorOf(atExpiry).code).toBe("unauthenticated");

    const zeroWindow = await h.gateway.handle(
      signEnvelope({ path: "/api/v1/environments", issuedAt: NOW, expiresAt: NOW }),
    );
    expect(zeroWindow.ok).toBe(false);
    expect(errorOf(zeroWindow).code).toBe("invalid");
  });

  it("accepts a nonce exactly once; the replayed serialized assertion is rejected (DC-K1-nonce-replay)", async () => {
    const h = harness();
    const envelope = signEnvelope({ path: "/api/v1/environments", nonce: "fixed-nonce-gw-1" });
    const first = await h.gateway.handle(envelope);
    expect(first.ok).toBe(true);
    const replay = await h.gateway.handle(envelope);
    expect(replay.ok).toBe(false);
    expect(errorOf(replay).code).toBe("unauthenticated");
    // A fresh nonce for the same logical request is admitted again.
    const fresh = await h.gateway.handle(signEnvelope({ path: "/api/v1/environments", nonce: "fixed-nonce-gw-2" }));
    expect(fresh.ok).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// K2 — tenant invariance at the gateway.
// ---------------------------------------------------------------------------

describe("API002-N4 / API002-DC-K2-tenant-invariance", () => {
  it("derives the trusted principal only from the verified payload; the envelope block cannot diverge", async () => {
    const h = harness();
    const result = await h.gateway.handle(signEnvelope({ path: "/api/v1/environments", principalTenant: OTHER_TENANT }));
    expect(result.ok).toBe(false);
    expect(errorOf(result).code).toBe("forbidden");
  });

  it("never reads forged scope carriers: unknown envelope fields are rejected and query tenant is not a scope input", async () => {
    const h = harness();
    const forged = signEnvelope({ path: "/api/v1/environments" }) as unknown as Record<string, unknown>;
    forged["x-tenant"] = OTHER_TENANT;
    forged["x-role"] = "admin";
    const result = await h.gateway.handle(forged);
    expect(result.ok).toBe(false);
    expect(errorOf(result).code).toBe("invalid");

    // The tenant query parameter is consumed admin-side only; the CP list is
    // scoped by the payload tenant regardless.
    const scoped = await h.gateway.handle(signEnvelope({ path: "/api/v1/environments", tenant: OTHER_TENANT }));
    expect(scoped.ok).toBe(true);
    if (scoped.ok) {
      const payload = scoped.result as { environments: { environment: { tenant: string } }[] };
      for (const view of payload.environments) {
        expect(view.environment.tenant).toBe(OTHER_TENANT);
      }
    }
  });
});

// ---------------------------------------------------------------------------
// K4 — not-visible truth + env-row-first polling (bound Q4).
// ---------------------------------------------------------------------------

describe("API002-N2 / API002-DC-K4-notvisible-shape", () => {
  it("returns the pinned not_visible shape for foreign/guessed ids of every kind, indistinguishable from absent", async () => {
    const h = harness();
    const foreignEnvId = h.env.environment.env_id;
    const foreignOpId = h.env.opId;

    const kinds: { name: string; envelope: ApplicationInvokeEnvelope }[] = [
      { name: "environment", envelope: signEnvelope({ path: `/api/v1/environments/${foreignEnvId}`, tenant: OTHER_TENANT }) },
      { name: "executions", envelope: signEnvelope({ path: `/api/v1/environments/${foreignEnvId}/executions`, tenant: OTHER_TENANT }) },
      { name: "execution", envelope: signEnvelope({ path: `/api/v1/environments/${foreignEnvId}/executions/exec-guess`, tenant: OTHER_TENANT }) },
      { name: "logs", envelope: signEnvelope({ path: `/api/v1/environments/${foreignEnvId}/executions/exec-guess/logs`, tenant: OTHER_TENANT }) },
      { name: "checkpoint", envelope: signEnvelope({ path: `/api/v1/environments/${foreignEnvId}/checkpoint`, tenant: OTHER_TENANT }) },
      { name: "checkpoint-artifact", envelope: signEnvelope({ path: `/api/v1/environments/${foreignEnvId}/checkpoint/artifact`, tenant: OTHER_TENANT }) },
      { name: "guessed-environment", envelope: signEnvelope({ path: "/api/v1/environments/env-guess", tenant: TENANT }) },
      { name: "guessed-revision", envelope: signEnvelope({ path: "/api/v1/runtime-revisions/rev-guess", tenant: TENANT }) },
      { name: "guessed-build", envelope: signEnvelope({ path: "/api/v1/builds/build-guess", tenant: TENANT }) },
      { name: "foreign-revision", envelope: signEnvelope({ path: `/api/v1/runtime-revisions/${h.env.revision.revision_id}`, tenant: OTHER_TENANT }) },
    ];
    for (const kind of kinds) {
      const result = await h.gateway.handle(kind.envelope);
      expect(result.ok, kind.name).toBe(false);
      const error = errorOf(result);
      expect(error.code, kind.name).toBe("not_visible");
      expect(error.message, kind.name).toBe("resource not visible");
      expect(error.operation_id, kind.name).toBeNull();
    }
  });

  it("establishes environment-row visibility BEFORE reading the op row: a foreign env id never touches the op row (bound Q4)", async () => {
    const h = harness();
    const before = h.storeCounts.get("getEnvironmentOperation") ?? 0;
    const result = await h.gateway.handle(
      signEnvelope({
        path: `/api/v1/environments/${h.env.environment.env_id}/operations/${h.env.opId}`,
        tenant: OTHER_TENANT,
      }),
    );
    expect(result.ok).toBe(false);
    expect(errorOf(result).code).toBe("not_visible");
    expect((h.storeCounts.get("getEnvironmentOperation") ?? 0) - before).toBe(0);

    // Same-tenant polling of the same op is admitted (and may read the row).
    const own = await h.gateway.handle(
      signEnvelope({ path: `/api/v1/environments/${h.env.environment.env_id}/operations/${h.env.opId}` }),
    );
    expect(own.ok).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Q5 — signed URLs only after per-object authorization.
// ---------------------------------------------------------------------------

describe("API002-DC-K4-signed-url-after-authz", () => {
  /** Drive a release so the fixture environment has a current checkpoint. */
  async function releasedHarness(canSign: boolean) {
    const h = harness({ canSign });
    const envId = h.env.environment.env_id;
    const post = await h.gateway.handle(
      signEnvelope({
        method: "POST",
        path: `/api/v1/environments/${envId}/release`,
        body: JSON.stringify({
          api_version: "0.4.0-api001-r1",
          action: "save_then_release",
          env_id: envId,
          idempotency_key: `release-signedurl-${String(canSign)}`,
          expected_generation: 1,
          expected_state_version: 1,
        }),
      }),
    );
    if (!post.ok) throw new Error(`fixture release failed: ${JSON.stringify(post)}`);
    return h;
  }

  it("never reaches storage when the authorization fails (a)", async () => {
    const h = await releasedHarness(true);
    const envId = h.env.environment.env_id;
    const before = h.storage.signCalls;
    const envelope = signEnvelope({ path: `/api/v1/environments/${envId}/checkpoint/artifact`, secret: "wrong-secret-0123456789abcdef" });
    const result = await h.gateway.handle(envelope);
    expect(result.ok).toBe(false);
    expect(h.storage.signCalls).toBe(before);
  });

  it("returns typed unavailable on a backend that cannot sign — no fabricated URL (b)", async () => {
    const h = await releasedHarness(false);
    const envId = h.env.environment.env_id;
    const result = await h.gateway.handle(signEnvelope({ path: `/api/v1/environments/${envId}/checkpoint/artifact` }));
    expect(result.ok).toBe(false);
    const error = errorOf(result);
    expect(error.code).toBe("unavailable");
    expect(JSON.stringify(error)).not.toMatch(/https?:\/\//);
    expect(h.storage.signCalls).toBe(1);
    expect(h.storage.lastMode).toBe("read");
  });

  it("returns a short-lived signed URL exactly once after authorization on a signing backend; durable_ref stays opaque (c)", async () => {
    const h = await releasedHarness(true);
    const envId = h.env.environment.env_id;
    const result = await h.gateway.handle(signEnvelope({ path: `/api/v1/environments/${envId}/checkpoint/artifact` }));
    expect(result.ok).toBe(true);
    if (result.ok) {
      const payload = result.result as { durable_ref: string; signed_url: string; expires_at: string };
      expect(payload.signed_url).toMatch(/^https:\/\//);
      expect(payload.durable_ref.startsWith("checkpoint:")).toBe(true);
      expect(payload.durable_ref).not.toMatch(/https?:\/\//);
      expect(Date.parse(payload.expires_at) - Date.parse(NOW)).toBeLessThanOrEqual(300 * 1000);
      expect(h.storage.signCalls).toBe(1);
    }
  });
});

// ---------------------------------------------------------------------------
// K4/K5 — views, builds, lifecycle truth, idempotency at the gateway.
// ---------------------------------------------------------------------------

describe("API002-P1 fragments / API002-DC-K4-owner-projection", () => {
  it("projects the environment view with the injected owner and absent checkpoint", async () => {
    const h = harness();
    const detail = await h.gateway.handle(signEnvelope({ path: `/api/v1/environments/${h.env.environment.env_id}` }));
    expect(detail.ok).toBe(true);
    if (detail.ok) {
      const payload = detail.result as { environment: { owner: { owner_id: string }; allocation: { allocated: boolean }; checkpoint: { status: string } } };
      expect(payload.environment.owner?.owner_id).toBe(h.env.owner.owner_id);
      expect(payload.environment.allocation.allocated).toBe(true);
      expect(payload.environment.checkpoint.status).toBe("absent");
    }
    const list = await h.gateway.handle(signEnvelope({ path: "/api/v1/environments" }));
    expect(list.ok).toBe(true);
    if (list.ok) {
      const payload = list.result as { environments: unknown[] };
      expect(payload.environments.length).toBe(1);
    }
  });

  it("fail-closed typed unavailable for owned-environment views when the owner projection seam is unconfigured", async () => {
    const store = new SqliteStore(":memory:");
    const backend = new FakeBuildBackend();
    const revisions = new RuntimeRevisionService({ store, backend, capability: CAPABILITY, verifier: fakeVerifier, now: () => NOW });
    const allocator = new FakeAllocator(store) as unknown as AllocationManager;
    const environments = new EnvironmentService({ store, revisions, allocations: allocator, now: () => NOW });
    const gateway = buildGateway({ store, environments, revisions });
    const env = readyEnvironment(store);
    const result = await gateway.handle(signEnvelope({ path: `/api/v1/environments/${env.environment.env_id}` }));
    expect(result.ok).toBe(false);
    expect(errorOf(result).code).toBe("unavailable");
  });

  it("creates a build through RT003 with the payload tenant as source tenant (K2 override), nonterminal phase", async () => {
    const h = harness();
    const body = JSON.stringify({
      api_version: "0.4.0-api001-r1",
      idempotency_key: "build-gw-1",
      build: {
        request_id: "req-gw-1",
        source: {
          source_id: "src-gw-1",
          tenant: OTHER_TENANT, // forged caller value — overridden by the gateway
          context_ref: "contexts/src-gw-1.tar",
          context_hash: "context-hash-gw",
          dockerfile_path: "Dockerfile",
          uploaded_by: "user-gw",
        },
        platform: "linux/amd64",
        args: {},
        secrets: [],
      },
    });
    const result = await h.gateway.handle(
      signEnvelope({ method: "POST", path: "/api/v1/builds", body, operationKey: "build:create", role: "operator" }),
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      const parsed = ApplicationBuildStatusResponseSchema.parse(result.result);
      // The backend result is admitted to VERIFYING (DTO phase PUSHING) — a
      // truthful nonterminal state; PUBLISHED needs the verification commit.
      expect(parsed.operation.phase).toBe("PUSHING");
      expect(parsed.operation.private_log_refs.length).toBeGreaterThan(0);
    }
    const operations = h.store.listRecoverableBuildOperations();
    expect(operations.length).toBe(1);
    expect(operations[0]?.tenant).toBe(TENANT);
  });
});

describe("API002-F1 / API002-F2 gateway truth", () => {
  it("release POST reports the durable terminal truth and polling observes the same (release_terminal_via_polling)", async () => {
    const h = harness();
    const envId = h.env.environment.env_id;
    const body = JSON.stringify({
      api_version: "0.4.0-api001-r1",
      action: "save_then_release",
      env_id: envId,
      idempotency_key: "release-gw-1",
      expected_generation: 1,
      expected_state_version: 1,
    });
    const post = await h.gateway.handle(
      signEnvelope({ method: "POST", path: `/api/v1/environments/${envId}/release`, body, operationKey: "environment:release" }),
    );
    expect(post.ok).toBe(true);
    let releaseOpId = "";
    if (post.ok) {
      const payload = post.result as { operation: { op_id: string; phase: string }; outcome: { state: string; terminal: boolean }; environment_state: string };
      expect(payload.operation.phase).toBe("COMPLETED");
      expect(payload.outcome.state).toBe("succeeded");
      expect(payload.outcome.terminal).toBe(true);
      expect(payload.environment_state).toBe("RELEASED");
      releaseOpId = payload.operation.op_id;
    }
    const poll = await h.gateway.handle(signEnvelope({ path: `/api/v1/environments/${envId}/operations/${releaseOpId}` }));
    expect(poll.ok).toBe(true);
    if (poll.ok) {
      const payload = poll.result as { outcome: { state: string }; environment_state: string };
      expect(payload.outcome.state).toBe("succeeded");
      expect(payload.environment_state).toBe("RELEASED");
    }
  });

  it("save POST returns the nonterminal acceptance; a later capture failure surfaces the truthful failed terminal with a safe error via polling (API002-F1)", async () => {
    const h = harness();
    const envId = h.env.environment.env_id;
    const body = JSON.stringify({
      api_version: "0.4.0-api001-r1",
      action: "save",
      env_id: envId,
      idempotency_key: "save-gw-f1",
      expected_generation: 1,
      expected_state_version: 1,
    });
    const post = await h.gateway.handle(
      signEnvelope({ method: "POST", path: `/api/v1/environments/${envId}/save`, body, operationKey: "environment:save" }),
    );
    expect(post.ok).toBe(true);
    let saveOpId = "";
    if (post.ok) {
      const payload = post.result as { operation: { op_id: string; phase: string; kind: string }; outcome: { terminal: boolean; state: string } };
      expect(payload.operation.kind).toBe("SAVE");
      expect(["ADMITTED", "RUNNING"]).toContain(payload.operation.phase);
      expect(payload.outcome.terminal).toBe(false);
      saveOpId = payload.operation.op_id;
    }
    // The capture later fails at the node seam: the CHK002 dedicated failure
    // terminalizer runs (op FAILED, READY restored, current retained).
    const token = h.store.getEnvironmentOperationToken(saveOpId);
    if (token == null) throw new Error("fixture save token missing");
    const envNow = h.store.getEnvironment(envId);
    if (envNow == null) throw new Error("fixture environment missing");
    h.checkpointSave.fail({
      env_id: envId,
      op_id: saveOpId,
      operation_token: token,
      generation: 1,
      state_version: envNow.state_version,
      error_text: "checkpoint capture failed at the node seam",
    });
    const poll = await h.gateway.handle(signEnvelope({ path: `/api/v1/environments/${envId}/operations/${saveOpId}` }));
    expect(poll.ok).toBe(true);
    if (poll.ok) {
      const payload = poll.result as {
        outcome: { state: string; terminal: boolean; error: { code: string; message: string } | null };
        environment_state: string;
      };
      expect(payload.outcome.state).toBe("failed");
      expect(payload.outcome.terminal).toBe(true);
      expect(payload.outcome.error?.code).toBe("operation_failure");
      expect(payload.environment_state).toBe("READY");
    }
  });

  it("same idempotency key + same input observes the same durable op; same key + different input conflicts (API002-F2)", async () => {
    const h = harness();
    const baseBody = {
      api_version: "0.4.0-api001-r1",
      revision_id: h.env.revision.revision_id,
      workspace: { root: "/workspace", excluded_metadata: ["uid", "gid", "acl", "xattr", "timestamps", "hard_link_identity", "outside_root", "rootfs", "memory", "process", "foreign_mounts"] },
      compute: { cpu: 1, memory_gib: 2, max_seconds: 600 },
      network: {},
    };
    const bodyA = JSON.stringify({ ...baseBody, idempotency_key: "create-gw-f2" });
    const first = await h.gateway.handle(
      signEnvelope({ method: "POST", path: "/api/v1/environments", body: bodyA, operationKey: "environment:create" }),
    );
    expect(first.ok).toBe(true);
    const retry = await h.gateway.handle(
      signEnvelope({ method: "POST", path: "/api/v1/environments", body: bodyA, operationKey: "environment:create" }),
    );
    expect(retry.ok).toBe(true);
    if (first.ok && retry.ok) {
      const a = first.result as { operation: { op_id: string } };
      const b = retry.result as { operation: { op_id: string } };
      expect(b.operation.op_id).toBe(a.operation.op_id);
    }
    const bodyB = JSON.stringify({
      ...baseBody,
      idempotency_key: "create-gw-f2",
      compute: { cpu: 4, memory_gib: 8, max_seconds: 600 },
    });
    const conflict = await h.gateway.handle(
      signEnvelope({ method: "POST", path: "/api/v1/environments", body: bodyB, operationKey: "environment:create" }),
    );
    expect(conflict.ok).toBe(false);
    expect(errorOf(conflict).code).toBe("conflict");
  });

  it("delete claims truthfully; a finalized delete tombstone hides from list and polling (delete_tombstone_hidden_from_list)", async () => {
    const h = harness();
    const envId = h.env.environment.env_id;
    const body = JSON.stringify({
      api_version: "0.4.0-api001-r1",
      action: "delete",
      env_id: envId,
      idempotency_key: "delete-gw-1",
      expected_generation: 1,
      expected_state_version: 1,
    });
    const post = await h.gateway.handle(
      signEnvelope({ method: "POST", path: `/api/v1/environments/${envId}/delete`, body, operationKey: "environment:delete" }),
    );
    expect(post.ok).toBe(true);
    let deleteOpId = "";
    if (post.ok) {
      const payload = post.result as { operation: { op_id: string; phase: string }; outcome: { terminal: boolean } };
      expect(payload.operation.phase).toBe("ADMITTED");
      expect(payload.outcome.terminal).toBe(false);
      deleteOpId = payload.operation.op_id;
    }
    // Drive the ownership closure + finalization through the ENV002 service
    // surface (the agent-side driver outside the application API surface).
    h.store.updateAllocation(h.env.allocationId, { state: "released", release_outcome: "RELEASED" }, NOW);
    const token = h.store.getEnvironmentOperationToken(deleteOpId);
    if (token == null) throw new Error("fixture delete token missing");
    const envNow = h.store.getEnvironment(envId);
    if (envNow == null) throw new Error("fixture environment missing");
    h.environments.finalizeDelete(
      { tenant: TENANT, isAdmin: false },
      {
        envId,
        opId: deleteOpId,
        operationToken: token,
        generation: 1,
        ownerId: h.env.owner.owner_id,
        stateVersion: envNow.state_version,
      },
      { kind: "allocation_released", allocationId: h.env.allocationId },
      "PENDING",
    );
    const list = await h.gateway.handle(signEnvelope({ path: "/api/v1/environments" }));
    expect(list.ok).toBe(true);
    if (list.ok) {
      const payload = list.result as { environments: unknown[] };
      expect(payload.environments.length).toBe(0);
    }
    const poll = await h.gateway.handle(signEnvelope({ path: `/api/v1/environments/${envId}/operations/${deleteOpId}` }));
    expect(poll.ok).toBe(false);
    expect(errorOf(poll).code).toBe("not_visible");
  });
});

describe("API002-DC-K5-acceptance-truth", () => {
  it("S0 schemas make optimistic success unrepresentable (direct construction)", () => {
    const operation = {
      op_id: "op-dc-k5",
      env_id: "env-dc-k5",
      expected_generation: 1,
      expected_state_version: 1,
      kind: "SAVE",
      idempotency_key: "dc-k5",
      input_hash: `sha256:${"3".repeat(64)}`,
      phase: "COMPLETED",
      pinned_owner_id: null,
      pinned_checkpoint_id: null,
      effect_ids: [],
      result: null,
      error: null,
    };
    expect(() =>
      ApplicationAcceptedOperationSchema.parse({
        api_version: "0.4.0-api001-r1",
        operation,
        outcome: { operation_id: "op-dc-k5", state: "succeeded", terminal: true, error: null },
      }),
    ).toThrow();
    expect(() =>
      ApplicationOperationPollResponseSchema.parse({
        api_version: "0.4.0-api001-r1",
        operation,
        outcome: {
          operation_id: "op-dc-k5",
          state: "ambiguous",
          terminal: false,
          error: { code: "ambiguous", message: "ambiguous", operation_id: "op-dc-k5", retryable: false },
        },
        environment_state: "READY",
      }),
    ).toThrow();
  });
});

// ---------------------------------------------------------------------------
// #217 / dispatch v0.4-API002-OUT1 — outcome-mapping fidelity.
// ---------------------------------------------------------------------------

interface DetailView {
  environment: { state: string; active_operation_id: string | null; current_checkpoint_id: string | null };
  allocation: { allocated: boolean };
  allocation_release_ambiguous:
    | { release_operation_id: string; checkpoint_id: string; checkpoint_revision: number }
    | null
    | undefined;
}

async function detailView(h: Harness, envId: string): Promise<DetailView> {
  const result = await h.gateway.handle(signEnvelope({ path: `/api/v1/environments/${envId}` }));
  if (!result.ok) throw new Error(`fixture detail view failed: ${JSON.stringify(result.error)}`);
  return (result.result as { environment: DetailView }).environment;
}

describe("API002-OUT1 outcome-mapping fidelity (#217)", () => {
  it("Save while an operation is active maps to the frozen conflict outcome — never unavailable (AC-OUT-1a)", async () => {
    const h = harness();
    const envId = h.env.environment.env_id;
    const first = await h.gateway.handle(
      signEnvelope({
        method: "POST",
        path: `/api/v1/environments/${envId}/save`,
        body: JSON.stringify({
          api_version: "0.4.0-api001-r1",
          action: "save",
          env_id: envId,
          idempotency_key: "save-out1-first",
          expected_generation: 1,
          expected_state_version: 1,
        }),
        operationKey: "environment:save",
      }),
    );
    expect(first.ok).toBe(true);
    const envAfter = h.store.getEnvironment(envId);
    if (envAfter == null) throw new Error("fixture environment missing after the first save");
    // Fresh (post-claim) fence so the second claim reaches the ENV001
    // admission instead of failing the earlier stale-fence CAS check — this
    // is exactly the UI double-submit shape from Finding A.
    const second = await h.gateway.handle(
      signEnvelope({
        method: "POST",
        path: `/api/v1/environments/${envId}/save`,
        body: JSON.stringify({
          api_version: "0.4.0-api001-r1",
          action: "save",
          env_id: envId,
          idempotency_key: "save-out1-second",
          expected_generation: envAfter.generation,
          expected_state_version: envAfter.state_version,
        }),
        operationKey: "environment:save",
      }),
    );
    expect(second.ok).toBe(false);
    const error = errorOf(second);
    // The frozen API001 outcome matrix: an active-operation admission denial
    // is the 409-class conflict, NOT the 503-class unavailable degradation
    // that the unmapped EnvironmentStoreError previously produced.
    expect(error.code).toBe("conflict");
    expect(error.code).not.toBe("unavailable");
    expect(error.message).toContain("already active");
    expect(error.message).toContain("ENV001 admission rejected the Save claim");
    // Zero second durable op: the denied claim mutated nothing.
    const history = h.store.listEnvironmentHistory(envId, 100);
    expect(history.operations.filter((op) => op.idempotency_key === "save-out1-second")).toHaveLength(0);
  });

  it("Release while an operation is active maps to the frozen conflict outcome too (AC-OUT-1c variant)", async () => {
    const h = harness();
    const envId = h.env.environment.env_id;
    const save = await h.gateway.handle(
      signEnvelope({
        method: "POST",
        path: `/api/v1/environments/${envId}/save`,
        body: JSON.stringify({
          api_version: "0.4.0-api001-r1",
          action: "save",
          env_id: envId,
          idempotency_key: "save-out1c-first",
          expected_generation: 1,
          expected_state_version: 1,
        }),
        operationKey: "environment:save",
      }),
    );
    expect(save.ok).toBe(true);
    const envAfter = h.store.getEnvironment(envId);
    if (envAfter == null) throw new Error("fixture environment missing after the first save");
    const release = await h.gateway.handle(
      signEnvelope({
        method: "POST",
        path: `/api/v1/environments/${envId}/release`,
        body: JSON.stringify({
          api_version: "0.4.0-api001-r1",
          action: "save_then_release",
          env_id: envId,
          idempotency_key: "release-out1c",
          expected_generation: envAfter.generation,
          expected_state_version: envAfter.state_version,
        }),
        operationKey: "environment:release",
      }),
    );
    expect(release.ok).toBe(false);
    const error = errorOf(release);
    expect(error.code).toBe("conflict");
    expect(error.code).not.toBe("unavailable");
    expect(error.message).toContain("already active");
    expect(error.message).toContain("ENV001 admission rejected the Release claim");
  });

  it("maps every EnvironmentStoreError code to its frozen outcome class at the boundary (direct construction)", async () => {
    const cases: Array<{
      code: "validation" | "conflict" | "not_found" | "tombstoned" | "incompatible_schema";
      expected: string;
    }> = [
      { code: "conflict", expected: "conflict" },
      { code: "validation", expected: "invalid" },
      { code: "not_found", expected: "not_visible" },
      { code: "tombstoned", expected: "not_visible" },
      { code: "incompatible_schema", expected: "invalid" },
    ];
    const h = harness();
    const envId = h.env.environment.env_id;
    for (const testCase of cases) {
      const stub = {
        claim: () => {
          throw new EnvironmentStoreError(testCase.code, `fixture store rejection (${testCase.code})`);
        },
      } as unknown as CheckpointSaveService;
      const gateway = buildGateway({ store: h.store, environments: h.environments, revisions: h.revisions, checkpointSave: stub });
      const result = await gateway.handle(
        signEnvelope({
          method: "POST",
          path: `/api/v1/environments/${envId}/save`,
          body: JSON.stringify({
            api_version: "0.4.0-api001-r1",
            action: "save",
            env_id: envId,
            idempotency_key: `save-map-${testCase.code}`,
            expected_generation: 1,
            expected_state_version: 1,
          }),
          operationKey: "environment:save",
        }),
      );
      expect(result.ok).toBe(false);
      expect(errorOf(result).code).toBe(testCase.expected);
    }
  });
});

describe("API002-OUT2 allocation ambiguous-release projection (#217 Finding B)", () => {
  it("projects the observation exactly inside the post-C2 ambiguous window; the allocation fact stays truthfully allocated (AC-OUT-2)", async () => {
    const h = harness();
    // Real ALLOC001 ambiguous semantics: the provider release outcome is
    // uncertain — row `ambiguous`, Environment stays non-terminal RELEASING.
    h.allocator.releaseStatus = "AMBIGUOUS";
    const envId = h.env.environment.env_id;

    const before = await detailView(h, envId);
    expect(before.environment.state).toBe("READY");
    expect(before.allocation.allocated).toBe(true);
    expect(before.allocation_release_ambiguous ?? null).toBeNull();

    const release = await h.gateway.handle(
      signEnvelope({
        method: "POST",
        path: `/api/v1/environments/${envId}/release`,
        body: JSON.stringify({
          api_version: "0.4.0-api001-r1",
          action: "save_then_release",
          env_id: envId,
          idempotency_key: "release-out2",
          expected_generation: 1,
          expected_state_version: 1,
        }),
        operationKey: "environment:release",
      }),
    );
    expect(release.ok).toBe(true);
    if (!release.ok) return;
    const payload = release.result as { outcome: { state: string }; environment_state: string; operation: { op_id: string } };
    expect(payload.outcome.state).toBe("ambiguous");
    expect(payload.environment_state).toBe("RELEASING");
    const releaseOpId = payload.operation.op_id;

    const during = await detailView(h, envId);
    expect(during.environment.state).toBe("RELEASING");
    // Unconfirmed exact ownership release: the allocation fact keeps
    // reporting allocated (never optimistically freed), and the additive
    // observation marks the ambiguity for the allocation row.
    expect(during.allocation.allocated).toBe(true);
    const ambiguity = during.allocation_release_ambiguous ?? null;
    expect(ambiguity).not.toBeNull();
    expect(ambiguity?.release_operation_id).toBe(releaseOpId);
    expect(ambiguity?.release_operation_id).toBe(during.environment.active_operation_id);
    // The C2 checkpoint is committed and is the current one.
    expect(ambiguity?.checkpoint_revision).toBe(1);
    expect(ambiguity?.checkpoint_id).toBe(during.environment.current_checkpoint_id);
    // The durable allocation row itself is in the ambiguous state.
    const allocationRow = h.store.findLiveAllocation("environment", envId, 1);
    expect(allocationRow?.state).toBe("ambiguous");
  });

  it("non-ambiguous states carry nothing: READY, SAVING (active non-RELEASE op), pre-C2 RELEASING and terminal RELEASED (AC-OUT-2 adversarial negative)", async () => {
    // READY: allocated, no observation.
    const h = harness();
    const envId = h.env.environment.env_id;
    const ready = await detailView(h, envId);
    expect(ready.environment.state).toBe("READY");
    expect(ready.allocation.allocated).toBe(true);
    expect(ready.allocation_release_ambiguous ?? null).toBeNull();

    // SAVING: an active SAVE op holds the slot — not the release window.
    const save = await h.gateway.handle(
      signEnvelope({
        method: "POST",
        path: `/api/v1/environments/${envId}/save`,
        body: JSON.stringify({
          api_version: "0.4.0-api001-r1",
          action: "save",
          env_id: envId,
          idempotency_key: "save-out2-neg",
          expected_generation: 1,
          expected_state_version: 1,
        }),
        operationKey: "environment:save",
      }),
    );
    expect(save.ok).toBe(true);
    const saving = await detailView(h, envId);
    expect(saving.environment.state).toBe("SAVING");
    expect(saving.allocation.allocated).toBe(true);
    expect(saving.allocation_release_ambiguous ?? null).toBeNull();

    // Pre-C2 RELEASING: the release claim moved the environment to RELEASING
    // with the live RELEASE op, but no committed release-internal checkpoint
    // fact yet — the internal save phase is not the ambiguous window.
    const h2 = harness();
    const envId2 = h2.env.environment.env_id;
    h2.store.claimEnvironmentRelease({
      tenant: TENANT,
      env_id: envId2,
      request_key: "release-out2-pre-c2",
      input_hash: `sha256:${"4".repeat(64)}`,
      expected_generation: 1,
      expected_state_version: 1,
      now: NOW,
    });
    const preC2 = await detailView(h2, envId2);
    expect(preC2.environment.state).toBe("RELEASING");
    expect(preC2.allocation.allocated).toBe(true);
    expect(preC2.allocation_release_ambiguous ?? null).toBeNull();

    // Terminal RELEASED: no owner, not allocated, no observation.
    const h3 = harness();
    const envId3 = h3.env.environment.env_id;
    const release = await h3.gateway.handle(
      signEnvelope({
        method: "POST",
        path: `/api/v1/environments/${envId3}/release`,
        body: JSON.stringify({
          api_version: "0.4.0-api001-r1",
          action: "save_then_release",
          env_id: envId3,
          idempotency_key: "release-out2-done",
          expected_generation: 1,
          expected_state_version: 1,
        }),
        operationKey: "environment:release",
      }),
    );
    expect(release.ok).toBe(true);
    const released = await detailView(h3, envId3);
    expect(released.environment.state).toBe("RELEASED");
    expect(released.allocation.allocated).toBe(false);
    expect(released.allocation_release_ambiguous ?? null).toBeNull();
  });
});
