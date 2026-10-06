/**
 * API002 context-upload family — CP gateway oracles (dispatch
 * v0.4-API002-CTX1, #212; AC-CTX-1..3 direct construction).
 *
 * Direct-construction coverage at the CP verification boundary for the
 * authorized context upload: admission (viewer denied, forged assertion
 * rejected), CP-derived tenant-scoped content-addressed refs with natural
 * idempotency (identical bytes+principal ⇒ identical ref, zero duplicate
 * objects), CHK002-style completed-put + readback verification (a corrupted or
 * missing readback is a typed failure, never a success), the 64 MiB typed
 * bound enforced BEFORE any storage effect, and the end-to-end
 * upload → build:create BuildSource consumption. Every rejection leaves zero
 * storage calls (call-counted fake). No host networking.
 */
import { describe, expect, it } from "vitest";
import {
  APPLICATION_CONTEXT_UPLOAD_MAX_B64_CHARS,
  APPLICATION_CONTEXT_UPLOAD_MAX_BYTES,
  ApplicationContextUploadResponseSchema,
  BuildRequestSchema,
  ManifestDigestSchema,
  ManifestMediaTypeSchema,
  buildInputFingerprint,
  sha256Hex,
} from "@ecf/contracts";
import type { BuildBackendCapability, BuildRequest, StorageObjectMeta, Timestamp } from "@ecf/contracts";
import { AllocationManager } from "../src/allocation.ts";
import type { EnvironmentAcquireInput, EnvironmentAcquireResult, EnvironmentReleaseInput, EnvironmentReleaseResult } from "../src/allocation.ts";
import {
  APPLICATION_ASSERTION_TTL_SECONDS,
  applicationAssertionProof,
  buildContextObjectKey,
  createApplicationGateway,
  createHmacApplicationAssertionVerifier,
  matchApplicationRoute,
} from "../src/application-gateway.ts";
import type { ApplicationInvokeEnvelope } from "../src/application-gateway.ts";
import { EnvironmentService } from "../src/environments.ts";
import { RuntimeRevisionService } from "../src/runtime-revisions.ts";
import type { RuntimeManifestVerificationInput, RuntimeManifestVerificationResult, RuntimeManifestVerifier } from "../src/runtime-revisions.ts";
import { SqliteStore } from "../src/store/sqlite.ts";

const NOW: Timestamp = "2026-10-06T08:00:00Z";
const TENANT = "tenant-ctx-a";
const OTHER_TENANT = "tenant-ctx-b";
const SECRET = "api002-ctx-shared-channel-secret-0123456789abcdef";
const DIGEST = ManifestDigestSchema.parse(`sha256:${"e".repeat(64)}`);
const MEDIA = ManifestMediaTypeSchema.parse("application/vnd.oci.image.manifest.v1+json");
const CAPABILITY: BuildBackendCapability = {
  backend_id: "buildkit-ctx-test",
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
// Fixtures.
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
      node_id: "node-ctx-1",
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
    const record = this.store.getAllocation(input.allocationId);
    if (record == null) throw new Error("fixture allocation missing for release");
    const updated = this.store.updateAllocation(
      input.allocationId,
      { state: "released", release_effect_key: input.effectKey, release_outcome: "RELEASED" },
      NOW,
    );
    if (updated == null) throw new Error("fixture allocation missing after release");
    return { status: "RELEASED", allocation: updated };
  }
}

/** Counted, corruption-scriptable storage backend (put + head + readback). */
class ContextTestStorage {
  readonly scheme = "mem" as const;
  readonly objects = new Map<string, Uint8Array>();
  putCalls = 0;
  headCalls = 0;
  getBytesCalls = 0;
  failPut: "throw" | "null" | null = null;
  flipReadbackByte = false;
  dropReadback = false;
  async put(key: string, data: Uint8Array): Promise<StorageObjectMeta> {
    this.putCalls += 1;
    if (this.failPut === "throw") throw new Error("storage put failed");
    if (this.failPut === "null") return undefined as unknown as StorageObjectMeta;
    const bytes = new Uint8Array(data);
    this.objects.set(key, bytes);
    return { size_bytes: bytes.byteLength, etag: `etag-${this.putCalls}` };
  }
  async head(key: string): Promise<StorageObjectMeta | undefined> {
    this.headCalls += 1;
    const object = this.objects.get(key);
    return object == null ? undefined : { size_bytes: object.byteLength };
  }
  async getBytes(key: string): Promise<Uint8Array | undefined> {
    this.getBytesCalls += 1;
    const object = this.objects.get(key);
    if (object == null || this.dropReadback) return undefined;
    if (this.flipReadbackByte) {
      const corrupted = new Uint8Array(object);
      corrupted[0] = corrupted[0]! ^ 0xff;
      return corrupted;
    }
    return object;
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
      provenance_ref: "evidence/ctx-provenance.json",
      log_ref: "evidence/ctx-build.log",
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
      evidence_ref: "evidence/ctx-verify.json",
    };
  },
};

interface Harness {
  store: SqliteStore;
  gateway: ReturnType<typeof createApplicationGateway>;
  storage: ContextTestStorage | undefined;
}

function harness(options: { storage?: ContextTestStorage | null; verifier?: boolean } = {}): Harness {
  const store = new SqliteStore(":memory:");
  const revisions = new RuntimeRevisionService({
    store,
    backend: new FakeBuildBackend(),
    capability: CAPABILITY,
    verifier: fakeVerifier,
    now: () => NOW,
  });
  const allocator = new FakeAllocator(store) as unknown as AllocationManager;
  const environments = new EnvironmentService({ store, revisions, allocations: allocator, now: () => NOW });
  const storage = options.storage === null ? undefined : (options.storage ?? new ContextTestStorage());
  const gateway = createApplicationGateway({
    verifier: options.verifier === false ? undefined : createHmacApplicationAssertionVerifier({ secret: SECRET, now: () => NOW }),
    store,
    environments,
    revisions,
    ...(storage != null ? { storage } : {}),
    buildCapability: CAPABILITY,
    now: () => NOW,
  });
  return { store, gateway, storage: storage as ContextTestStorage | undefined };
}

// ---------------------------------------------------------------------------
// Envelope builders.
// ---------------------------------------------------------------------------

interface SignOptions {
  path?: string;
  body?: string;
  tenant?: string;
  role?: "viewer" | "operator" | "admin";
  subject?: { kind: "user" | "machine"; subject_id: string; username?: string; credential_name?: string } | null;
  operationKey?: string;
  secret?: string;
  keyId?: string;
  principalTenant?: string;
  sendPath?: string;
  sendBody?: string;
  forgedEnvelopeField?: Record<string, unknown>;
  forgedPrincipal?: Record<string, unknown>;
}

const UPLOAD_PATH = "/api/v1/builds/context";

function uploadBody(contextBytes: Uint8Array, dockerfilePath = "Dockerfile"): string {
  return JSON.stringify({
    api_version: "0.4.0-api001-r1",
    context_b64: Buffer.from(contextBytes).toString("base64"),
    dockerfile_path: dockerfilePath,
  });
}

function signEnvelope(options: SignOptions = {}): ApplicationInvokeEnvelope {
  const tenant = options.tenant ?? TENANT;
  const role = options.role ?? "operator";
  const path = options.path ?? UPLOAD_PATH;
  const method = "POST";
  const sendPath = options.sendPath ?? path;
  const sendBody = options.sendBody ?? options.body;
  const derived = matchApplicationRoute(method, sendPath)?.operationKey ?? "unknown:route";
  const payload = {
    method,
    path,
    body_sha256: sha256Hex(options.body ?? ""),
    tenant,
    role,
    issued_at: NOW,
    expires_at: new Date(Date.parse(NOW) + APPLICATION_ASSERTION_TTL_SECONDS * 1000).toISOString(),
    nonce: nextId("nonce"),
    operation_key: options.operationKey ?? derived,
  };
  // #214 subject binding: the proof covers the canonical payload PLUS the
  // exact subject riding the envelope principal block (the admin signer and
  // this mirror signer follow the same domain).
  const subject = options.subject === null ? undefined : (options.subject ?? { kind: "user", subject_id: "7", username: "operator-ctx" });
  const principal: Record<string, unknown> = {
    tenant: options.principalTenant ?? tenant,
    role,
    subject,
  };
  return {
    assertion: { key_id: options.keyId ?? "application-assertion-v1", payload, proof: applicationAssertionProof(options.secret ?? SECRET, payload, subject) },
    principal: { ...principal, ...(options.forgedPrincipal ?? {}) } as ApplicationInvokeEnvelope["principal"],
    request: { method, path: sendPath, body: sendBody },
    ...(options.forgedEnvelopeField ?? {}),
  } as ApplicationInvokeEnvelope;
}

function errorOf(result: { ok: boolean; error?: { code: string; message: string } }): { code: string; message: string } {
  if (result.ok) throw new Error("expected the gateway call to fail");
  return result.error as { code: string; message: string };
}

function storageOf(h: Harness): ContextTestStorage {
  if (h.storage == null) throw new Error("test harness requires storage");
  return h.storage;
}

const CONTEXT_BYTES = new TextEncoder().encode("docker-build-context-fixture-bytes\n");

// ---------------------------------------------------------------------------
// Route table.
// ---------------------------------------------------------------------------

describe("API002-CTX route table", () => {
  it("maps POST /api/v1/builds/context to the build:context-upload action key", () => {
    const match = matchApplicationRoute("POST", UPLOAD_PATH);
    expect(match?.action).toBe("build:context-upload");
    expect(match?.operationKey).toBe("build:context-upload");
    expect(matchApplicationRoute("POST", "/api/v1/builds/context/sub")).toBeUndefined();
    expect(matchApplicationRoute("GET", "/api/v1/builds/context")?.action).toBe("build:read");
  });
});

// ---------------------------------------------------------------------------
// AC-CTX-1: authorized upload + BuildSource consumption.
// ---------------------------------------------------------------------------

describe("API002-AC-CTX-1 upload_route_family", () => {
  it("stores the context under a CP-derived tenant-scoped content-addressed key with verified readback and returns the response DTO", async () => {
    const h = harness();
    const result = await h.gateway.handle(signEnvelope({ body: uploadBody(CONTEXT_BYTES) }));
    expect(result.ok, JSON.stringify(result)).toBe(true);
    if (!result.ok) throw new Error("unreachable");
    const response = ApplicationContextUploadResponseSchema.parse(result.result);
    const expectedHash = sha256Hex(Buffer.from(CONTEXT_BYTES).toString("utf8"));
    expect(response.context_hash).toBe(expectedHash);
    expect(response.context_ref).toBe(buildContextObjectKey(TENANT, expectedHash));
    expect(response.context_ref).toBe(`build-contexts/tenants/${TENANT}/sha256/${expectedHash}/context.bin`);
    expect(response.uploaded_by).toBe("user:7");
    expect(response.dockerfile_path).toBe("Dockerfile");
    expect(h.storage?.objects.size).toBe(1);
    expect(h.storage?.putCalls).toBe(1);
    expect(h.storage?.headCalls).toBe(1);
    expect(h.storage?.getBytesCalls).toBe(1);
    expect(await h.storage?.getBytes(response.context_ref)).toEqual(CONTEXT_BYTES);
  });

  it("consumes the upload response as BuildSource verbatim in build:create (end-to-end admission)", async () => {
    const h = harness();
    const upload = await h.gateway.handle(signEnvelope({ body: uploadBody(CONTEXT_BYTES, "apps/worker/Dockerfile") }));
    expect(upload.ok).toBe(true);
    if (!upload.ok) throw new Error("unreachable");
    const response = ApplicationContextUploadResponseSchema.parse(upload.result);
    const buildBody = JSON.stringify({
      api_version: "0.4.0-api001-r1",
      idempotency_key: "ctx-build-1",
      build: {
        request_id: "req-ctx-1",
        source: {
          source_id: "src-ctx-1",
          tenant: OTHER_TENANT, // forged caller value — overridden by the gateway (K2)
          context_ref: response.context_ref,
          context_hash: response.context_hash,
          dockerfile_path: response.dockerfile_path,
          uploaded_by: response.uploaded_by,
          source_revision: "0a308b3eafcb61a65976342500a5e4447aecdb2b",
        },
        platform: "linux/amd64",
        args: {},
        secrets: [],
      },
    });
    const build = await h.gateway.handle(
      signEnvelope({ path: "/api/v1/builds", body: buildBody, operationKey: "build:create" }),
    );
    expect(build.ok, JSON.stringify(build)).toBe(true);
    if (!build.ok) throw new Error("unreachable");
    const buildPayload = build.result as { operation: { build_id: string; phase: string; source_id: string } };
    expect(["BUILDING", "PUSHING", "PUBLISHED"]).toContain(buildPayload.operation.phase);
    const record = h.store.getBuildOperation(buildPayload.operation.build_id);
    expect(record).toBeDefined();
    if (record != null) {
      expect(record.tenant).toBe(TENANT);
      const source = BuildRequestSchema.parse({ ...record.request, source: { ...record.request.source, tenant: record.request.source.tenant } }).source;
      expect(source.context_ref).toBe(response.context_ref);
      expect(source.context_hash).toBe(response.context_hash);
      expect(source.dockerfile_path).toBe("apps/worker/Dockerfile");
      expect(source.uploaded_by).toBe("user:7");
    }
  });
});

// ---------------------------------------------------------------------------
// AC-CTX-3: idempotency + readback fidelity.
// ---------------------------------------------------------------------------

describe("API002-AC-CTX-3 idempotency_and_fidelity", () => {
  it("identical bytes + principal ⇒ identical ref with zero duplicate objects; different bytes ⇒ different ref", async () => {
    const h = harness();
    const first = await h.gateway.handle(signEnvelope({ body: uploadBody(CONTEXT_BYTES) }));
    const again = await h.gateway.handle(signEnvelope({ body: uploadBody(CONTEXT_BYTES) }));
    expect(first.ok && again.ok).toBe(true);
    if (!first.ok || !again.ok) throw new Error("unreachable");
    const refA = ApplicationContextUploadResponseSchema.parse(first.result).context_ref;
    const refB = ApplicationContextUploadResponseSchema.parse(again.result).context_ref;
    expect(refB).toBe(refA);
    expect(h.storage?.objects.size).toBe(1);
    expect(h.storage?.putCalls).toBe(2);

    const different = new TextEncoder().encode("different-context-bytes\n");
    const third = await h.gateway.handle(signEnvelope({ body: uploadBody(different) }));
    expect(third.ok).toBe(true);
    if (third.ok) {
      const refC = ApplicationContextUploadResponseSchema.parse(third.result).context_ref;
      expect(refC).not.toBe(refA);
      expect(h.storage?.objects.size).toBe(2);
    }
  });

  it("scopes refs by the payload tenant: the same bytes under another tenant produce another ref (tenant is the only tenant input)", async () => {
    const h = harness();
    const own = await h.gateway.handle(signEnvelope({ body: uploadBody(CONTEXT_BYTES) }));
    const foreign = await h.gateway.handle(signEnvelope({ body: uploadBody(CONTEXT_BYTES), tenant: OTHER_TENANT, principalTenant: OTHER_TENANT }));
    expect(own.ok && foreign.ok).toBe(true);
    if (!own.ok || !foreign.ok) throw new Error("unreachable");
    const refOwn = ApplicationContextUploadResponseSchema.parse(own.result).context_ref;
    const refForeign = ApplicationContextUploadResponseSchema.parse(foreign.result).context_ref;
    expect(refForeign).not.toBe(refOwn);
    expect(refForeign).toContain(`build-contexts/tenants/${OTHER_TENANT}/`);
    expect(h.storage?.objects.size).toBe(2);
  });

  it("a corrupted readback (same size, flipped byte) is a typed conflict failure — never a success", async () => {
    const h = harness({ storage: new ContextTestStorage() });
    storageOf(h).flipReadbackByte = true;
    const result = await h.gateway.handle(signEnvelope({ body: uploadBody(CONTEXT_BYTES) }));
    expect(result.ok).toBe(false);
    const error = errorOf(result);
    expect(error.code).toBe("conflict");
    expect(error.message).toContain("readback");
  });

  it("a missing readback or failed put is a typed operation_failure — never a success", async () => {
    const dropped = harness();
    storageOf(dropped).dropReadback = true;
    const dropResult = await dropped.gateway.handle(signEnvelope({ body: uploadBody(CONTEXT_BYTES) }));
    expect(dropResult.ok).toBe(false);
    expect(errorOf(dropResult).code).toBe("operation_failure");

    const throwing = harness();
    storageOf(throwing).failPut = "throw";
    const throwResult = await throwing.gateway.handle(signEnvelope({ body: uploadBody(CONTEXT_BYTES) }));
    expect(throwResult.ok).toBe(false);
    expect(errorOf(throwResult).code).toBe("operation_failure");

    const nulling = harness();
    storageOf(nulling).failPut = "null";
    const nullResult = await nulling.gateway.handle(signEnvelope({ body: uploadBody(CONTEXT_BYTES) }));
    expect(nullResult.ok).toBe(false);
    expect(errorOf(nullResult).code).toBe("operation_failure");
  });

  it("unconfigured storage fail-closes the upload route with typed unavailable and zero puts", async () => {
    const h = harness({ storage: null });
    const result = await h.gateway.handle(signEnvelope({ body: uploadBody(CONTEXT_BYTES) }));
    expect(result.ok).toBe(false);
    expect(errorOf(result).code).toBe("unavailable");
  });
});

// ---------------------------------------------------------------------------
// AC-CTX-2: security posture (direct construction).
// ---------------------------------------------------------------------------

describe("API002-AC-CTX-2 security_negatives", () => {
  it("denies a viewer principal with typed forbidden before any storage call", async () => {
    const h = harness();
    const result = await h.gateway.handle(signEnvelope({ body: uploadBody(CONTEXT_BYTES), role: "viewer" }));
    expect(result.ok).toBe(false);
    expect(errorOf(result).code).toBe("forbidden");
    expect(h.storage?.putCalls).toBe(0);
  });

  it("rejects forged assertions: wrong secret, tampered proof, unknown key_id, envelope tenant divergence", async () => {
    const h = harness();
    const wrongSecret = await h.gateway.handle(signEnvelope({ body: uploadBody(CONTEXT_BYTES), secret: "wrong-secret-0123456789abcdef" }));
    expect(wrongSecret.ok).toBe(false);
    expect(errorOf(wrongSecret).code).toBe("unauthenticated");

    const tampered = signEnvelope({ body: uploadBody(CONTEXT_BYTES) });
    tampered.assertion.proof = tampered.assertion.proof.slice(0, -2) + (tampered.assertion.proof.endsWith("aa") ? "bb" : "aa");
    const tamperedResult = await h.gateway.handle(tampered);
    expect(tamperedResult.ok).toBe(false);
    expect(errorOf(tamperedResult).code).toBe("unauthenticated");

    const unknownKey = await h.gateway.handle(signEnvelope({ body: uploadBody(CONTEXT_BYTES), keyId: "rogue-key" }));
    expect(unknownKey.ok).toBe(false);
    expect(errorOf(unknownKey).code).toBe("unauthenticated");

    const divergent = await h.gateway.handle(signEnvelope({ body: uploadBody(CONTEXT_BYTES), principalTenant: OTHER_TENANT }));
    expect(divergent.ok).toBe(false);
    expect(errorOf(divergent).code).toBe("forbidden");

    expect(h.storage?.putCalls).toBe(0);
  });

  it("never reads forged scope carriers: unknown envelope fields are invalid", async () => {
    const h = harness();
    const forged = signEnvelope({ body: uploadBody(CONTEXT_BYTES) }) as unknown as Record<string, unknown>;
    forged["x-tenant"] = OTHER_TENANT;
    forged["x-uploaded-by"] = "attacker";
    const result = await h.gateway.handle(forged);
    expect(result.ok).toBe(false);
    expect(errorOf(result).code).toBe("invalid");
    expect(h.storage?.putCalls).toBe(0);
  });

  it("rejects body-injected tenant/uploader fields at the strict S0 DTO (they can never influence the derivation)", async () => {
    const h = harness();
    for (const injected of [{ tenant: OTHER_TENANT }, { uploaded_by: "attacker" }, { context_ref: "forge" }]) {
      const body = JSON.stringify({
        api_version: "0.4.0-api001-r1",
        context_b64: Buffer.from(CONTEXT_BYTES).toString("base64"),
        dockerfile_path: "Dockerfile",
        ...injected,
      });
      const result = await h.gateway.handle(signEnvelope({ body }));
      expect(result.ok, JSON.stringify(injected)).toBe(false);
      expect(errorOf(result).code).toBe("invalid");
    }
    expect(h.storage?.putCalls).toBe(0);
  });

  it("type-rejects a malformed dockerfile_path before any storage effect", async () => {
    const h = harness();
    for (const path of ["../escape/Dockerfile", "/abs/Dockerfile", ""]) {
      const result = await h.gateway.handle(signEnvelope({ body: uploadBody(CONTEXT_BYTES, path) }));
      expect(result.ok, path).toBe(false);
      expect(errorOf(result).code).toBe("invalid");
    }
    expect(h.storage?.putCalls).toBe(0);
  });

  it("type-rejects oversized context bytes BEFORE any storage effect (64 MiB decoded bound)", async () => {
    const h = harness();
    // Padded-max carrier decoding one byte above the bound: rejected by the
    // decoded-length rule without allocating the decoded buffer.
    const fullGroups = Math.floor(APPLICATION_CONTEXT_UPLOAD_MAX_BYTES / 3);
    const overBound = "A".repeat(fullGroups * 4) + "AAA=";
    expect(overBound.length).toBe(APPLICATION_CONTEXT_UPLOAD_MAX_B64_CHARS);
    const body = JSON.stringify({
      api_version: "0.4.0-api001-r1",
      context_b64: overBound,
      dockerfile_path: "Dockerfile",
    });
    expect(body.length).toBeGreaterThan(APPLICATION_CONTEXT_UPLOAD_MAX_B64_CHARS);
    const result = await h.gateway.handle(signEnvelope({ body }));
    expect(result.ok).toBe(false);
    expect(errorOf(result).code).toBe("invalid");
    expect(h.storage?.putCalls).toBe(0);
  });

  it("fails closed with typed unavailable when the principal subject identity is absent", async () => {
    const h = harness();
    const result = await h.gateway.handle(signEnvelope({ body: uploadBody(CONTEXT_BYTES), subject: null }));
    expect(result.ok).toBe(false);
    expect(errorOf(result).code).toBe("unavailable");
    expect(h.storage?.putCalls).toBe(0);
  });

  it("keeps the 1 MiB envelope transport bound for every non-upload route while the upload route may exceed it", async () => {
    const h = harness();
    const bigReadBody = JSON.stringify({ api_version: "0.4.0-api001-r1", filler: "x".repeat(1024 * 1024 + 64) });
    const bigRead = await h.gateway.handle(signEnvelope({ path: "/api/v1/environments", body: bigReadBody, operationKey: "environment:list" }));
    expect(bigRead.ok).toBe(false);
    expect(errorOf(bigRead).code).toBe("invalid");

    const mediumContext = new Uint8Array(1024 * 1024 + 4096);
    const upload = await h.gateway.handle(signEnvelope({ body: uploadBody(mediumContext) }));
    expect(upload.ok, JSON.stringify(upload)).toBe(true);
  });

  it("leaks no credentials, URLs or foreign existence in any upload error body", async () => {
    const h = harness();
    const sensitivePattern = /https?:\/\/|\b(?:bearer|basic)\s+|\b(?:authorization|credential|password|passwd|secret|session|token|signature|sig|x-amz-credential|x-amz-signature|x-amz-security-token)\s*[:=]|\b(?:AKID|LTAI)[A-Za-z0-9]{8,}/i;
    const failures = [
      errorOf(await h.gateway.handle(signEnvelope({ body: uploadBody(CONTEXT_BYTES), role: "viewer" }))),
      errorOf(await h.gateway.handle(signEnvelope({ body: uploadBody(CONTEXT_BYTES), secret: "wrong-secret-0123456789abcdef" }))),
      errorOf(await h.gateway.handle(signEnvelope({ body: uploadBody(CONTEXT_BYTES, "../escape"), }))),
    ];
    for (const failure of failures) {
      expect(JSON.stringify(failure)).not.toMatch(sensitivePattern);
    }
  });
});
