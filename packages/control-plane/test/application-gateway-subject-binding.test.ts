/**
 * API002 principal-subject binding — CP gateway oracles (dispatch
 * `v0.4-API002-SUBJ1`, #214; from PR #213 review finding F1).
 *
 * Direct-construction proof that `principal.subject` is covered by the
 * assertion HMAC (AC-SUBJ-1) and that the coverage is enforced channel-wide at
 * admission, BEFORE any domain entry (AC-SUBJ-2):
 *  (a) a tampered/swapped/altered subject on the wire ⇒ typed unauthenticated
 *      with zero domain and zero storage calls;
 *  (b) an absent subject stays fail-closed (subject-less legacy shape still
 *      fail-closes the upload handler; a subject stripped after signing is
 *      rejected at admission);
 *  (c) the canonical binding input is stable for the same subject and diverges
 *      for any altered field / kind / presence (mirror of the admin signer);
 *  (d) one variant through a DIFFERENT action (`environment:list` read, plus a
 *      mutation) proves the binding is channel-wide, not upload-specific.
 * The frozen S0 payload schema is untouched: the proof covers payload + subject
 * through the HMAC input-domain extension only.
 */
import { describe, expect, it } from "vitest";
import {
  ApplicationContextUploadResponseSchema,
  ManifestDigestSchema,
  ManifestMediaTypeSchema,
  sha256Hex,
} from "@ecf/contracts";
import type {
  ApplicationPrincipalSubject,
  BuildBackendCapability,
  BuildRequest,
  StorageObjectMeta,
  Timestamp,
} from "@ecf/contracts";
import { AllocationManager } from "../src/allocation.ts";
import type {
  EnvironmentAcquireInput,
  EnvironmentAcquireResult,
  EnvironmentReleaseInput,
  EnvironmentReleaseResult,
} from "../src/allocation.ts";
import {
  APPLICATION_ASSERTION_TTL_SECONDS,
  APPLICATION_SUBJECT_BINDING_DOMAIN,
  applicationAssertionProof,
  applicationSubjectBindingInput,
  createApplicationGateway,
  createHmacApplicationAssertionVerifier,
  matchApplicationRoute,
} from "../src/application-gateway.ts";
import type { ApplicationInvokeEnvelope } from "../src/application-gateway.ts";
import type { ApplicationAssertionVerifier } from "@ecf/contracts";
import { EnvironmentService } from "../src/environments.ts";
import { RuntimeRevisionService } from "../src/runtime-revisions.ts";
import type {
  RuntimeManifestVerificationInput,
  RuntimeManifestVerificationResult,
  RuntimeManifestVerifier,
} from "../src/runtime-revisions.ts";
import { SqliteStore } from "../src/store/sqlite.ts";

const NOW: Timestamp = "2026-10-06T10:00:00Z";
const TENANT = "tenant-subj-a";
const SECRET = "api002-subj-shared-channel-secret-0123456789abcdef";
const DIGEST = ManifestDigestSchema.parse(`sha256:${"b".repeat(64)}`);
const MEDIA = ManifestMediaTypeSchema.parse("application/vnd.oci.image.manifest.v1+json");
const CAPABILITY: BuildBackendCapability = {
  backend_id: "buildkit-subj-test",
  backend_version: "0.26.0",
  frontend: "dockerfile.v1",
  secret_references: true,
  supported_platforms: ["linux/amd64"],
};
const DEFAULT_SUBJECT: ApplicationPrincipalSubject = { kind: "user", subject_id: "7", username: "operator-subj" };
const UPLOAD_PATH = "/api/v1/builds/context";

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
      node_id: "node-subj-1",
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

class CountingStorage {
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

class FakeBuildBackend {
  async execute(request: BuildRequest, capability: BuildBackendCapability): Promise<unknown> {
    return {
      kind: "SUCCEEDED_PUBLISHED",
      repository: "registry.example.test/runx/runtime",
      manifest_digest: DIGEST,
      manifest_media_type: MEDIA,
      platform: request.platform,
      input_fingerprint: `sha256:${request.source.context_hash}`,
      provenance_ref: "evidence/subj-provenance.json",
      log_ref: "evidence/subj-build.log",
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
      evidence_ref: "evidence/subj-verify.json",
    };
  },
};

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

interface Harness {
  gateway: ReturnType<typeof createApplicationGateway>;
  storage: CountingStorage;
  envCounts: Map<string, number>;
  verifier?: ApplicationAssertionVerifier;
}

function harness(options: { verifier?: ApplicationAssertionVerifier } = {}): Harness {
  const store = new SqliteStore(":memory:");
  const revisions = new RuntimeRevisionService({
    store,
    backend: new FakeBuildBackend(),
    capability: CAPABILITY,
    verifier: fakeManifestVerifier,
    now: () => NOW,
  });
  const allocator = new FakeAllocator(store) as unknown as AllocationManager;
  const environments = new EnvironmentService({ store, revisions, allocations: allocator, now: () => NOW });
  const countedEnvironments = callCounter(environments);
  const storage = new CountingStorage();
  const verifier = options.verifier ?? createHmacApplicationAssertionVerifier({ secret: SECRET, now: () => NOW });
  const gateway = createApplicationGateway({
    verifier,
    store,
    environments: countedEnvironments.counted,
    revisions,
    storage,
    buildCapability: CAPABILITY,
    now: () => NOW,
  });
  return { gateway, storage, envCounts: countedEnvironments.counts, verifier };
}

// ---------------------------------------------------------------------------
// Envelope builder: the SIGNED subject and the WIRE subject are independent
// knobs so every tamper shape is a direct construction.
// ---------------------------------------------------------------------------

interface SignOptions {
  method?: "GET" | "POST";
  path?: string;
  body?: string;
  tenant?: string;
  role?: "viewer" | "operator" | "admin";
  /** Subject covered by the proof (null = sign the canonical absent line). */
  signedSubject?: ApplicationPrincipalSubject | null;
  /** Subject riding the envelope (defaults to the signed one; undefined = stripped). */
  wireSubject?: ApplicationPrincipalSubject | null;
  operationKey?: string;
  secret?: string;
}

function signedEnvelope(options: SignOptions = {}): ApplicationInvokeEnvelope {
  const method = options.method ?? "POST";
  const tenant = options.tenant ?? TENANT;
  const role = options.role ?? "operator";
  const path = options.path ?? UPLOAD_PATH;
  const derived = matchApplicationRoute(method, path)?.operationKey ?? "unknown:route";
  const signedSubject = options.signedSubject === null ? null : (options.signedSubject ?? DEFAULT_SUBJECT);
  const wireSubject = "wireSubject" in options ? options.wireSubject : signedSubject;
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
  return {
    assertion: {
      key_id: "application-assertion-v1",
      payload,
      proof: applicationAssertionProof(options.secret ?? SECRET, payload, signedSubject),
    },
    principal: {
      tenant,
      role,
      ...(wireSubject != null ? { subject: wireSubject } : {}),
    },
    request: { method, path, body: options.body },
  } as ApplicationInvokeEnvelope;
}

function errorOf(result: { ok: boolean; error?: { code: string; message: string } }): { code: string; message: string } {
  if (result.ok) throw new Error("expected the gateway call to fail");
  return result.error as { code: string; message: string };
}

const CONTEXT_BYTES = new TextEncoder().encode("subject-binding-fixture-context\n");

function uploadBody(): string {
  return JSON.stringify({
    api_version: "0.4.0-api001-r1",
    context_b64: Buffer.from(CONTEXT_BYTES).toString("base64"),
    dockerfile_path: "Dockerfile",
  });
}

// ---------------------------------------------------------------------------
// AC-SUBJ-1 — canonical binding domain (direct construction).
// ---------------------------------------------------------------------------

describe("API002-SUBJ-1 canonical_subject_binding_domain", () => {
  it("computes a stable canonical line per subject and diverges on every altered field", () => {
    const user: ApplicationPrincipalSubject = { kind: "user", subject_id: "7", username: "alice" };
    expect(applicationSubjectBindingInput(user)).toBe(applicationSubjectBindingInput({ ...user }));
    expect(applicationSubjectBindingInput(null)).toBe(`${APPLICATION_SUBJECT_BINDING_DOMAIN}:null`);
    expect(applicationSubjectBindingInput(undefined)).toBe(applicationSubjectBindingInput(null));

    // Every identity-bearing alteration diverges.
    expect(applicationSubjectBindingInput(user)).not.toBe(applicationSubjectBindingInput({ kind: "user", subject_id: "8", username: "alice" }));
    expect(applicationSubjectBindingInput(user)).not.toBe(applicationSubjectBindingInput({ kind: "user", subject_id: "7", username: "mallory" }));
    expect(applicationSubjectBindingInput(user)).not.toBe(applicationSubjectBindingInput({ kind: "user", subject_id: "7" }));
    expect(applicationSubjectBindingInput(user)).not.toBe(applicationSubjectBindingInput({ kind: "machine", subject_id: "7", credential_name: "alice" }));
    expect(applicationSubjectBindingInput({ kind: "machine", subject_id: "token:ci", credential_name: "ci" }))
      .not.toBe(applicationSubjectBindingInput({ kind: "machine", subject_id: "token:ci", credential_name: "other" }));
    expect(applicationSubjectBindingInput(user)).not.toBe(applicationSubjectBindingInput(null));
  });

  it("mirrors the admin signer's canonical form exactly (single wire format; admin suite asserts the cross-package equality)", () => {
    // Structural mirror discipline (same as applicationAssertionSigningInput):
    // the admin suite (application-api-subject-binding.test.ts) imports THIS
    // helper and asserts equality over the full subject matrix; here the
    // domain tag and absent-line shape are pinned locally.
    expect(APPLICATION_SUBJECT_BINDING_DOMAIN).toBe("application-assertion-subject-v1");
    expect(applicationSubjectBindingInput(null)).toBe(`${APPLICATION_SUBJECT_BINDING_DOMAIN}:null`);
    expect(applicationSubjectBindingInput(undefined)).toBe(applicationSubjectBindingInput(null));
  });

  it("proof covers payload + subject: subject presence and value each change the proof", () => {
    const payload = signedEnvelope().assertion.payload;
    const a = applicationAssertionProof(SECRET, payload, { kind: "user", subject_id: "7", username: "alice" });
    const b = applicationAssertionProof(SECRET, payload, { kind: "user", subject_id: "999", username: "alice" });
    const subjectless = applicationAssertionProof(SECRET, payload);
    expect(a).not.toBe(b);
    expect(a).not.toBe(subjectless);
    expect(b).not.toBe(subjectless);
    expect(applicationAssertionProof(SECRET, payload, null)).toBe(subjectless);
  });
});

// ---------------------------------------------------------------------------
// AC-SUBJ-2 (a)/(b) — upload-route admission tamper oracles.
// ---------------------------------------------------------------------------

describe("API002-SUBJ-2 upload_route_tamper_rejection", () => {
  const tampers: { name: string; wire: ApplicationPrincipalSubject }[] = [
    { name: "swapped subject_id (user:7 -> user:999)", wire: { kind: "user", subject_id: "999", username: "operator-subj" } },
    { name: "swapped kind (user -> machine, same id)", wire: { kind: "machine", subject_id: "7", credential_name: "operator-subj" } },
    { name: "altered username only", wire: { kind: "user", subject_id: "7", username: "mallory" } },
    { name: "dropped username only", wire: { kind: "user", subject_id: "7" } },
    { name: "machine identity swap", wire: { kind: "machine", subject_id: "token:attacker", credential_name: "attacker" } },
  ];

  for (const tamper of tampers) {
    it(`rejects a ${tamper.name} on the wire as unauthenticated BEFORE any domain or storage call`, async () => {
      const h = harness();
      const result = await h.gateway.handle(signedEnvelope({ body: uploadBody(), wireSubject: tamper.wire }));
      expect(result.ok, JSON.stringify(result)).toBe(false);
      const error = errorOf(result);
      expect(error.code).toBe("unauthenticated");
      expect(h.storage.putCalls).toBe(0);
      expect(h.envCounts.get("list") ?? 0).toBe(0);
    });
  }

  it("rejects a subject STRIPPED after signing as unauthenticated before any storage call", async () => {
    const h = harness();
    const result = await h.gateway.handle(signedEnvelope({ body: uploadBody(), wireSubject: null }));
    expect(result.ok).toBe(false);
    expect(errorOf(result).code).toBe("unauthenticated");
    expect(h.storage.putCalls).toBe(0);
  });

  it("rejects a subject INJECTED onto a subject-less signature (absence is covered too)", async () => {
    const h = harness();
    const result = await h.gateway.handle(
      signedEnvelope({ body: uploadBody(), signedSubject: null, wireSubject: { kind: "user", subject_id: "999", username: "attacker" } }),
    );
    expect(result.ok).toBe(false);
    expect(errorOf(result).code).toBe("unauthenticated");
    expect(h.storage.putCalls).toBe(0);
  });

  it("keeps the absent-subject fail-closed outcome unchanged for the pre-subject legacy shape (unavailable, zero puts)", async () => {
    const h = harness();
    const result = await h.gateway.handle(signedEnvelope({ body: uploadBody(), signedSubject: null, wireSubject: null }));
    expect(result.ok).toBe(false);
    const error = errorOf(result);
    expect(error.code).toBe("unavailable");
    expect(error.message).toContain("principal subject identity");
    expect(h.storage.putCalls).toBe(0);
  });

  it("admits an untampered subject-carrying upload and derives uploaded_by from the covered value only", async () => {
    const h = harness();
    const result = await h.gateway.handle(
      signedEnvelope({ body: uploadBody(), signedSubject: DEFAULT_SUBJECT, wireSubject: DEFAULT_SUBJECT }),
    );
    expect(result.ok, JSON.stringify(result)).toBe(true);
    if (!result.ok) throw new Error("unreachable");
    const response = ApplicationContextUploadResponseSchema.parse(result.result);
    expect(response.uploaded_by).toBe("user:7");
    expect(h.storage.putCalls).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// AC-SUBJ-2 (d) — channel-wide binding through DIFFERENT actions.
// ---------------------------------------------------------------------------

describe("API002-SUBJ-2 channel_wide_binding", () => {
  it("rejects a swapped subject on the environment:list READ route with zero domain calls", async () => {
    const h = harness();
    const tampered = await h.gateway.handle(
      signedEnvelope({
        method: "GET",
        path: "/api/v1/environments",
        wireSubject: { kind: "user", subject_id: "999", username: "operator-subj" },
      }),
    );
    expect(tampered.ok).toBe(false);
    expect(errorOf(tampered).code).toBe("unauthenticated");
    expect(h.envCounts.get("list") ?? 0).toBe(0);

    // The identical envelope with the COVERED subject is admitted: only the
    // subject differs, so the rejection is attributable to the binding alone.
    const honest = await h.gateway.handle(
      signedEnvelope({ method: "GET", path: "/api/v1/environments", signedSubject: DEFAULT_SUBJECT, wireSubject: DEFAULT_SUBJECT }),
    );
    expect(honest.ok, JSON.stringify(honest)).toBe(true);
    expect(h.envCounts.get("list") ?? 0).toBe(1);
  });

  it("rejects a swapped subject on the build:create MUTATION route before the domain entry", async () => {
    const h = harness();
    const body = JSON.stringify({
      api_version: "0.4.0-api001-r1",
      idempotency_key: "build-subj-1",
      build: {
        request_id: "req-subj-1",
        source: {
          source_id: "src-subj-1",
          tenant: TENANT,
          context_ref: "contexts/src-subj-1.tar",
          context_hash: `sha256:${"a".repeat(64)}`,
          dockerfile_path: "Dockerfile",
          uploaded_by: "user:999",
        },
        platform: "linux/amd64",
        args: {},
        secrets: [],
      },
    });
    const result = await h.gateway.handle(
      signedEnvelope({
        method: "POST",
        path: "/api/v1/builds",
        body,
        operationKey: "build:create",
        wireSubject: { kind: "user", subject_id: "999", username: "operator-subj" },
      }),
    );
    expect(result.ok).toBe(false);
    expect(errorOf(result).code).toBe("unauthenticated");
    expect(h.envCounts.get("list") ?? 0).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Defensive branch — a verifier that never adopted the subject-binding domain.
// ---------------------------------------------------------------------------

describe("API002-SUBJ-2 non_subject_bound_verifier_fail_closed", () => {
  const blindVerifier: ApplicationAssertionVerifier = {
    async verify() {
      return { verified: true, nonce_accepted: true };
    },
  };

  it("fail-closes a subject-carrying envelope (an uncovered identity may never ride the channel)", async () => {
    const h = harness({ verifier: blindVerifier });
    const result = await h.gateway.handle(signedEnvelope({ body: uploadBody(), wireSubject: DEFAULT_SUBJECT }));
    expect(result.ok).toBe(false);
    expect(errorOf(result).code).toBe("unauthenticated");
    expect(h.storage.putCalls).toBe(0);
  });

  it("still delegates a subject-less envelope to the custom verifier (read-style flows unchanged)", async () => {
    const h = harness({ verifier: blindVerifier });
    const result = await h.gateway.handle(
      signedEnvelope({ method: "GET", path: "/api/v1/environments", signedSubject: null, wireSubject: null }),
    );
    expect(result.ok, JSON.stringify(result)).toBe(true);
    expect(h.envCounts.get("list") ?? 0).toBe(1);
  });
});
