/**
 * API002 principal-subject binding — admin-side signer oracles (dispatch
 * `v0.4-API002-SUBJ1`, #214; from PR #213 review finding F1).
 *
 * Direct-construction proof of the SIGNER half of the binding (AC-SUBJ-1):
 * the admin assertion proof covers the canonical payload PLUS the canonical
 * principal subject (HMAC input-domain extension; the frozen S0 payload
 * schema is untouched), and the exact subject riding the invoke envelope is
 * the covered one. The canonical helper mirrors the control-plane gateway's
 * byte for byte (cross-package equality over the full subject matrix).
 *
 * On-the-wire replay (AC-SUBJ-2): envelopes produced by the REAL transport
 * are replayed against a REAL loopback CP application gateway with the shared
 * secret — a subject swapped or stripped on the wire is rejected typed
 * `unauthenticated` before any storage effect, while the untampered envelope
 * is admitted and `uploaded_by` derives from the covered value only. One
 * variant runs through a DIFFERENT action (`environment:list`) proving the
 * binding is channel-wide.
 */
import Fastify from "fastify";
import type { FastifyInstance } from "fastify";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  ApplicationContextUploadResponseSchema,
  ManifestDigestSchema,
  ManifestMediaTypeSchema,
} from "@ecf/contracts";
import type {
  ApplicationPrincipalSubject,
  BuildBackendCapability,
  BuildRequest,
  StorageObjectMeta,
} from "@ecf/contracts";
import {
  APPLICATION_SUBJECT_BINDING_DOMAIN,
  applicationAssertionProof,
  applicationSubjectBindingInput,
  createApplicationAssertionTransport,
  resolveApplicationPrincipal,
} from "../src/application-api.ts";
import type { ApplicationAuthContext } from "../src/application-api.ts";
import {
  applicationSubjectBindingInput as gatewaySubjectBindingInput,
  createApplicationGateway,
  createHmacApplicationAssertionVerifier,
  registerApplicationRoutes,
} from "../../control-plane/src/application-gateway.ts";
import { AllocationManager } from "../../control-plane/src/allocation.ts";
import type {
  EnvironmentAcquireInput,
  EnvironmentAcquireResult,
  EnvironmentReleaseInput,
  EnvironmentReleaseResult,
} from "../../control-plane/src/allocation.ts";
import { EnvironmentService } from "../../control-plane/src/environments.ts";
import { RuntimeRevisionService } from "../../control-plane/src/runtime-revisions.ts";
import type {
  RuntimeManifestVerificationInput,
  RuntimeManifestVerificationResult,
  RuntimeManifestVerifier,
} from "../../control-plane/src/runtime-revisions.ts";
import { SqliteStore } from "../../control-plane/src/store/sqlite.ts";

const TENANT = "tenant-subj-admin";
const SECRET = "api002-subj-admin-suite-secret-0123456789abcdef";
const DIGEST = ManifestDigestSchema.parse(`sha256:${"9".repeat(64)}`);
const MEDIA = ManifestMediaTypeSchema.parse("application/vnd.oci.image.manifest.v1+json");
const CAPABILITY: BuildBackendCapability = {
  backend_id: "buildkit-subj-admin-test",
  backend_version: "0.26.0",
  frontend: "dockerfile.v1",
  secret_references: true,
  supported_platforms: ["linux/amd64"],
};

const CONTEXT_BYTES = new TextEncoder().encode("admin-subject-binding-context\nFROM node:24\n");

function uploadBody(): string {
  return JSON.stringify({
    api_version: "0.4.0-api001-r1",
    context_b64: Buffer.from(CONTEXT_BYTES).toString("base64"),
    dockerfile_path: "Dockerfile",
  });
}

// ---------------------------------------------------------------------------
// Canonical mirror (AC-SUBJ-1): one wire format, both ends.
// ---------------------------------------------------------------------------

describe("API002-SUBJ-1 canonical_mirror", () => {
  it("the admin signer's canonical subject line equals the gateway verifier's byte for byte over the full subject matrix", () => {
    const subjects: (ApplicationPrincipalSubject | null | undefined)[] = [
      { kind: "user", subject_id: "7", username: "operator-subj" },
      { kind: "user", subject_id: "42", username: null },
      { kind: "user", subject_id: "42" },
      { kind: "machine", subject_id: "token:ci-bot", credential_name: "ci-bot" },
      { kind: "machine", subject_id: "token:ci-bot" },
      null,
      undefined,
    ];
    for (const subject of subjects) {
      expect(applicationSubjectBindingInput(subject), JSON.stringify(subject)).toBe(gatewaySubjectBindingInput(subject));
    }
    expect(APPLICATION_SUBJECT_BINDING_DOMAIN).toBe("application-assertion-subject-v1");
  });
});

// ---------------------------------------------------------------------------
// Signer half (AC-SUBJ-1): the proof covers the subject.
// ---------------------------------------------------------------------------

describe("API002-SUBJ-1 signer_covers_subject", () => {
  function sessionAuth(userId: number, username: string): ApplicationAuthContext {
    return { user: { id: userId, username, role: "operator", tenant: TENANT }, via: "session" };
  }

  it("signs the upload assertion over the canonical payload PLUS the resolved session subject; the same subject rides the envelope", async () => {
    const seen: Record<string, unknown>[] = [];
    const transport = createApplicationAssertionTransport({
      baseUrl: "http://signer-recorder.invalid",
      channel: { secret: SECRET },
      fetchImpl: (async (_url: unknown, init?: { body?: string }) => {
        seen.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return new Response(JSON.stringify({ ok: true, result: {} }), { status: 200, headers: { "content-type": "application/json" } });
      }) as unknown as typeof fetch,
    });
    const auth = sessionAuth(7, "operator-subj");
    const principal = resolveApplicationPrincipal(auth);
    await transport.invoke({
      method: "POST",
      path: "/api/v1/builds/context",
      body: uploadBody(),
      query: undefined,
      principal,
      effectiveTenant: TENANT,
      operationKey: "build:context-upload",
    });
    expect(seen.length).toBe(1);
    const envelope = seen[0] as {
      assertion: { payload: Parameters<typeof applicationAssertionProof>[1]; proof: string };
      principal: { subject: ApplicationPrincipalSubject };
    };
    // The proof is exactly the one computed over payload + the resolved subject.
    expect(envelope.assertion.proof).toBe(applicationAssertionProof(SECRET, envelope.assertion.payload, principal.subject));
    // ...and it diverges from every other subject coverage (incl. none).
    expect(envelope.assertion.proof).not.toBe(applicationAssertionProof(SECRET, envelope.assertion.payload));
    expect(envelope.assertion.proof).not.toBe(
      applicationAssertionProof(SECRET, envelope.assertion.payload, { kind: "user", subject_id: "999", username: "operator-subj" }),
    );
    // The covered subject is exactly the one riding the envelope.
    expect(envelope.principal.subject).toEqual(principal.subject);
  });

  it("covers the machine subject for Bearer-driven principals the same way", async () => {
    const seen: Record<string, unknown>[] = [];
    const transport = createApplicationAssertionTransport({
      baseUrl: "http://signer-recorder.invalid",
      channel: { secret: SECRET },
      fetchImpl: (async (_url: unknown, init?: { body?: string }) => {
        seen.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return new Response(JSON.stringify({ ok: true, result: {} }), { status: 200, headers: { "content-type": "application/json" } });
      }) as unknown as typeof fetch,
    });
    const principal = resolveApplicationPrincipal({ user: { id: 0, username: "token:ci-subj-bot", role: "operator", tenant: TENANT }, via: "token" });
    expect(principal.subject.kind).toBe("machine");
    await transport.invoke({
      method: "POST",
      path: "/api/v1/builds/context",
      body: uploadBody(),
      query: undefined,
      principal,
      effectiveTenant: TENANT,
      operationKey: "build:context-upload",
    });
    const envelope = seen[0] as {
      assertion: { payload: Parameters<typeof applicationAssertionProof>[1]; proof: string };
      principal: { subject: ApplicationPrincipalSubject };
    };
    expect(envelope.assertion.proof).toBe(applicationAssertionProof(SECRET, envelope.assertion.payload, principal.subject));
    expect(envelope.assertion.proof).not.toBe(applicationAssertionProof(SECRET, envelope.assertion.payload));
    expect(envelope.principal.subject).toEqual(principal.subject);
  });
});

// ---------------------------------------------------------------------------
// Real-channel replay (AC-SUBJ-2): the transport's own envelopes against the
// real loopback CP gateway.
// ---------------------------------------------------------------------------

class ReplayStorage {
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
      node_id: "node-subj-admin-1",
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

class FakeBuildBackend {
  async execute(request: BuildRequest, _capability: BuildBackendCapability): Promise<unknown> {
    return {
      kind: "SUCCEEDED_PUBLISHED",
      repository: "registry.example.test/runx/runtime",
      manifest_digest: DIGEST,
      manifest_media_type: MEDIA,
      platform: request.platform,
      input_fingerprint: `sha256:${request.source.context_hash}`,
      provenance_ref: "evidence/subj-admin-provenance.json",
      log_ref: "evidence/subj-admin-build.log",
    };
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
      evidence_ref: "evidence/subj-admin-verify.json",
    };
  },
};

interface ReplayStack {
  cpUrl: string;
  storage: ReplayStorage;
  close: () => Promise<void>;
}

let stack: ReplayStack;

beforeAll(async () => {
  const cpStore = new SqliteStore(":memory:");
  const revisions = new RuntimeRevisionService({
    store: cpStore,
    backend: new FakeBuildBackend(),
    capability: CAPABILITY,
    verifier: fakeManifestVerifier,
  });
  const allocator = new FakeAllocator(cpStore) as unknown as AllocationManager;
  const environments = new EnvironmentService({ store: cpStore, revisions, allocations: allocator });
  const storage = new ReplayStorage();
  const gateway = createApplicationGateway({
    verifier: createHmacApplicationAssertionVerifier({ secret: SECRET }),
    store: cpStore,
    environments,
    revisions,
    storage,
    buildCapability: CAPABILITY,
  });
  const cpApp: FastifyInstance = Fastify({ logger: false });
  registerApplicationRoutes(cpApp, gateway);
  await cpApp.listen({ host: "127.0.0.1", port: 0 });
  const address = cpApp.server.address() as AddressInfo;
  stack = {
    cpUrl: `http://127.0.0.1:${address.port}`,
    storage,
    close: async () => {
      await cpApp.close();
      cpStore.close();
    },
  };
});

afterAll(async () => {
  await stack.close();
});

/** Produce a REAL transport-signed envelope for the given action (no network side effects). */
async function recordedEnvelope(input: {
  method: "GET" | "POST";
  path: string;
  body?: string;
  subject: ApplicationPrincipalSubject;
  operationKey: string;
}): Promise<Record<string, unknown>> {
  const seen: Record<string, unknown>[] = [];
  const transport = createApplicationAssertionTransport({
    baseUrl: "http://signer-recorder.invalid",
    channel: { secret: SECRET },
    fetchImpl: (async (_url: unknown, init?: { body?: string }) => {
      seen.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return new Response(JSON.stringify({ ok: true, result: {} }), { status: 200, headers: { "content-type": "application/json" } });
    }) as unknown as typeof fetch,
  });
  await transport.invoke({
    method: input.method,
    path: input.path,
    body: input.body,
    query: undefined,
    principal: { subject: input.subject, role: "operator", tenant: TENANT },
    effectiveTenant: TENANT,
    operationKey: input.operationKey,
  });
  if (seen.length !== 1) throw new Error("transport did not record exactly one envelope");
  return seen[0] as Record<string, unknown>;
}

async function postEnvelope(envelope: unknown): Promise<{ ok: boolean; result?: unknown; error?: { code: string; message: string } }> {
  const response = await fetch(`${stack.cpUrl}/v1/application/invoke`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(envelope),
  });
  return (await response.json()) as { ok: boolean; result?: unknown; error?: { code: string; message: string } };
}

const OPERATOR_SUBJECT: ApplicationPrincipalSubject = { kind: "user", subject_id: "7", username: "operator-subj" };

describe("API002-SUBJ-2 on_the_wire_replay_against_real_cp", () => {
  it("(a) a subject swapped on the wire is rejected typed unauthenticated with zero storage effects", async () => {
    const envelope = await recordedEnvelope({
      method: "POST",
      path: "/api/v1/builds/context",
      body: uploadBody(),
      subject: OPERATOR_SUBJECT,
      operationKey: "build:context-upload",
    });
    const putsBefore = stack.storage.putCalls;
    const tampered = structuredClone(envelope) as { principal: { subject: unknown } };
    tampered.principal.subject = { kind: "user", subject_id: "999", username: "attacker" };
    const result = await postEnvelope(tampered);
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe("unauthenticated");
    expect(stack.storage.putCalls).toBe(putsBefore);
  });

  it("(b) a subject stripped on the wire is rejected fail-closed (never a subject-less upload)", async () => {
    const envelope = await recordedEnvelope({
      method: "POST",
      path: "/api/v1/builds/context",
      body: uploadBody(),
      subject: OPERATOR_SUBJECT,
      operationKey: "build:context-upload",
    });
    const putsBefore = stack.storage.putCalls;
    const stripped = structuredClone(envelope) as { principal: { subject?: unknown } };
    delete stripped.principal.subject;
    const result = await postEnvelope(stripped);
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe("unauthenticated");
    expect(stack.storage.putCalls).toBe(putsBefore);
  });

  it("positive control: the untampered envelope is admitted and uploaded_by derives from the covered subject only", async () => {
    const envelope = await recordedEnvelope({
      method: "POST",
      path: "/api/v1/builds/context",
      body: uploadBody(),
      subject: OPERATOR_SUBJECT,
      operationKey: "build:context-upload",
    });
    const result = await postEnvelope(envelope);
    expect(result.ok, JSON.stringify(result)).toBe(true);
    const response = ApplicationContextUploadResponseSchema.parse(result.result);
    expect(response.uploaded_by).toBe("user:7");
  });

  it("(d) channel-wide: a swapped subject is rejected on the environment:list READ route too", async () => {
    const envelope = await recordedEnvelope({
      method: "GET",
      path: "/api/v1/environments",
      subject: OPERATOR_SUBJECT,
      operationKey: "environment:list",
    });
    const tampered = structuredClone(envelope) as { principal: { subject: unknown } };
    tampered.principal.subject = { kind: "machine", subject_id: "token:attacker", credential_name: "attacker" };
    const rejected = await postEnvelope(tampered);
    expect(rejected.ok).toBe(false);
    expect(rejected.error?.code).toBe("unauthenticated");

    const honest = await postEnvelope(envelope);
    expect(honest.ok, JSON.stringify(honest)).toBe(true);
  });
});
