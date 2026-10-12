/**
 * WIR001 composition tests (K1/K3: N1-1..N1-5, DC-MN-COMP-1/2, DC-MN-CFG-1;
 * #128). Every assertion names its oracle. The composition helper and the
 * capability fail-closed matrix are exercised through the REAL
 * createControlPlane path (the production composition), plus the API002
 * application-gateway surface for the principal-channel row.
 */
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { EcfError, JobFromRevisionRequestSchema, buildInputFingerprint } from "@ecf/contracts";
import type {
  AgentTokenPayload,
  BuildBackendCapability,
  BuildBackendResultPort,
  HeartbeatRequest,
  StorageBackend,
  StorageObjectMeta,
} from "@ecf/contracts";
import { makeHarness, makeNode, makeSpec } from "./fakes.ts";
import { capabilityReason, composeEnvironmentDomainBase } from "../src/composition.ts";
import { RuntimeRevisionService } from "../src/runtime-revisions.ts";
import type { RuntimeManifestVerifier } from "../src/runtime-revisions.ts";
import {
  BUILD_BACKEND_UNCONFIGURED,
  CHECKPOINT_BACKING_NOT_DURABLE,
  GATE_INTENT_UNCONFIGURED,
  MANIFEST_VERIFIER_UNCONFIGURED,
  PRINCIPAL_CHANNEL_UNCONFIGURED,
  REGISTRY_UNCONFIGURED,
  RESUME_WORKER_IDENTITY_UNRESOLVED,
  STORAGE_UNCONFIGURED,
} from "../src/composition.ts";
import { applicationAssertionProof, ApplicationInvokeEnvelopeSchema } from "../src/application-gateway.ts";
import type { ApplicationInvokeEnvelope } from "../src/application-gateway.ts";

/** Structural in-test storage backend (control-plane has no @ecf/storage dep). */
function fakeStorage(): StorageBackend {
  const objects = new Map<string, Uint8Array>();
  return {
    scheme: "mem",
    async put(key, data) {
      const bytes = data instanceof Uint8Array ? data : new Uint8Array();
      objects.set(key, bytes);
      return {
        size_bytes: bytes.byteLength,
        sha256: "0".repeat(64),
        content_type: undefined,
        last_modified: new Date().toISOString(),
      } satisfies StorageObjectMeta;
    },
    async getBytes(key) {
      return objects.get(key);
    },
    async head(key) {
      const bytes = objects.get(key);
      return bytes == null ? undefined : { size_bytes: bytes.byteLength };
    },
    async delete(key) {
      objects.delete(key);
    },
    async list() {
      return [...objects.keys()].sort();
    },
    async getSignedUrl() {
      return undefined;
    },
  };
}

/** A structurally valid RT002 build group (registry credential absent). */
function buildGroup(credentialsRef: string | null): Record<string, unknown> {
  return {
    adapter: {
      capability: {
        backend_id: "buildkit-test",
        backend_version: "0.26.0",
        frontend: "dockerfile.v1",
        secret_references: false,
        supported_platforms: ["linux/amd64"],
      },
      builder_name: "wir001-test-builder",
      registry: {
        endpoint: "http://127.0.0.1:5000",
        namespace: "wir001/test",
        credentials_ref: credentialsRef,
      },
      quotas: { max_context_bytes: 1048576, max_context_members: 512 },
      staging_root: ".ecf/build-staging",
      log_dir: ".ecf/build-logs",
      timeouts: { build_ms: 60000, verify_ms: 30000 },
    },
  };
}

function sha256Hex(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/** Build an invoke envelope signed the way the admin transport would (mirror signer). */
function signedEnvelope(
  secret: string,
  input: { path: string; method?: "GET" | "POST"; tenant?: string; role?: "viewer" | "operator" | "admin"; operationKey: string; body?: string; now?: string },
): ApplicationInvokeEnvelope {
  const method = input.method ?? "GET";
  const tenant = input.tenant ?? "tenant-a";
  const role = input.role ?? "viewer";
  const issuedAt = input.now ?? new Date().toISOString();
  const payload = {
    method,
    path: input.path,
    body_sha256: sha256Hex(input.body ?? ""),
    tenant,
    role,
    issued_at: issuedAt,
    expires_at: new Date(Date.parse(issuedAt) + 60_000).toISOString(),
    nonce: `nonce-${Math.random()}`,
    operation_key: input.operationKey,
  };
  const envelope = {
    assertion: { key_id: "application-assertion-v1", payload, proof: applicationAssertionProof(secret, payload) },
    principal: { tenant, role },
    request: { method, path: input.path, ...(input.body != null ? { body: input.body } : {}) },
  };
  return ApplicationInvokeEnvelopeSchema.parse(envelope);
}

describe("WIR001 composition (K1/K3)", () => {
  it("WIR001-DC-MN-COMP-2: default composition wires the environment domain; legacy loops start unchanged", () => {
    const h = makeHarness();
    expect(h.cp.environmentAgents).not.toBeNull();
    expect(h.cp.environmentDomain).not.toBeNull();
    // Legacy Job path operational on the same assembled CP (N1 companion).
    h.pool.registerNode(makeNode({ node_id: "node-1" }));
    const job = h.jobs.submit(makeSpec()).job;
    expect(h.jobs.get(job.job_id)).toBeDefined();
    h.cp.start();
    h.cp.stop();
    h.cp.store.close();
  });

  it("WIR001-DC-MN-COMP-2b: environments.enabled=false leaves environmentAgents/domain null; legacy path unchanged", () => {
    const h = makeHarness({ environments: { enabled: false } });
    expect(h.cp.environmentAgents).toBeNull();
    expect(h.cp.environmentDomain).toBeNull();
    const job = h.jobs.submit(makeSpec()).job;
    expect(h.jobs.get(job.job_id)).toBeDefined();
    h.cp.store.close();
  });

  it("WIR001-DC-MN-COMP-1: the composition helper rejects unsupported dep keys and missing required deps (strict admission)", () => {
    const seed = makeHarness();
    const base = {
      store: seed.cp.store,
      config: seed.cp.config,
      leases: seed.cp.leases,
      pool: seed.cp.pool,
      offerEngine: seed.offerEngine,
    };
    expect(() => composeEnvironmentDomainBase({ ...base, sneaky: 1 } as never)).toThrowError(EcfError);
    expect(() => composeEnvironmentDomainBase({ ...base, leases: undefined } as never)).toThrowError(EcfError);
    expect(() => composeEnvironmentDomainBase({ ...base, store: null } as never)).toThrowError(EcfError);
    seed.cp.store.close();
  });

  it("WIR001-N1-1: missing build backend ⇒ build admission disabled with the exact reason; legacy Job path operational", async () => {
    const h = makeHarness();
    const status = h.cp.environmentDomain!.capabilityStatus;
    expect(status.build.enabled).toBe(false);
    expect(capabilityReason(status.build)).toBe(BUILD_BACKEND_UNCONFIGURED);
    expect(capabilityReason(status.registry)).toBe(REGISTRY_UNCONFIGURED);

    // The typed durable refusal: a build request admitted against the
    // disabled capability descriptor hits the disabled backend, which fails
    // the operation with the SAME stable reason verbatim (RT003 owner path).
    const record = await h.cp.environmentDomain!.runtimeRevisions.requestBuild({
      principal: { tenant: "tenant-a", isAdmin: true },
      requestKey: "n1-1-build-1",
      request: {
        request_id: "req-n1-1",
        source: {
          source_id: "src-1",
          tenant: "tenant-a",
          context_ref: "tenants/tenant-a/contexts/src-1.tar",
          context_hash: `sha256:${"c".repeat(64)}`,
          dockerfile_path: "Dockerfile",
          uploaded_by: "tester",
        },
        target: null,
        args: {},
        platform: "unconfigured", // present in the disabled descriptor → admitted
        secrets: [],
      },
    });
    expect(record.state).toBe("FAILED");
    expect(record.error).toBe(BUILD_BACKEND_UNCONFIGURED);

    // Companion positive: the prebuilt-image legacy Job path still works.
    h.pool.registerNode(makeNode({ node_id: "node-1" }));
    const job = h.jobs.submit(makeSpec()).job;
    expect(h.jobs.get(job.job_id)).toBeDefined();
    h.cp.store.close();
  });

  it("WIR001-N1-2: build group without registry credential ⇒ registry_unconfigured; with credential ⇒ build/registry admissions LIVE (Composition-Completion G1, #220)", () => {
    const noCreds = makeHarness({ build: buildGroup(null) }, { storage: fakeStorage() });
    expect(capabilityReason(noCreds.cp.environmentDomain!.capabilityStatus.build)).toBe(REGISTRY_UNCONFIGURED);
    expect(capabilityReason(noCreds.cp.environmentDomain!.capabilityStatus.registry)).toBe(REGISTRY_UNCONFIGURED);
    noCreds.cp.store.close();

    const withCreds = makeHarness({ build: buildGroup(".ecf/docker-config.json") }, { storage: fakeStorage() });
    const status = withCreds.cp.environmentDomain!.capabilityStatus;
    // The RT002 adapter is composed with the operator config validated AND is
    // handed to RT003: the production manifest verifier (RT002 owner
    // machinery over the registry group) closes the last admission gate
    // (Composition-Completion G1 — the former `manifest_verifier_unconfigured`
    // owner gap; the exact reason remains the typed refusal of the verifier
    // whenever no build group configures it, asserted in
    // composition-completion.test.ts).
    expect(withCreds.cp.environmentDomain!.buildAdapter).not.toBeNull();
    expect(status.build.enabled).toBe(true);
    expect(capabilityReason(status.build)).toBeNull();
    expect(status.registry.enabled).toBe(true);
    withCreds.cp.store.close();
  });

  it("WIR001-N1-2b: build group without a storage backend ⇒ storage_unconfigured (backend cannot be composed)", () => {
    const h = makeHarness({ build: buildGroup(".ecf/docker-config.json") }); // no deps.storage
    expect(capabilityReason(h.cp.environmentDomain!.capabilityStatus.build)).toBe(STORAGE_UNCONFIGURED);
    expect(h.cp.environmentDomain!.buildAdapter).toBeNull();
    h.cp.store.close();
  });

  it("WIR001-N1-3: mem storage ⇒ checkpoint-producing admissions disabled with the exact reason; the services stay composed", () => {
    const h = makeHarness({ storage: { scheme: "mem" } });
    const status = h.cp.environmentDomain!.capabilityStatus;
    expect(status.checkpointBacking.enabled).toBe(false);
    expect(capabilityReason(status.checkpointBacking)).toBe(CHECKPOINT_BACKING_NOT_DURABLE);
    expect(h.cp.environmentDomain!.checkpointSave).toBeDefined();
    expect(h.cp.environmentDomain!.release).toBeDefined();
    expect(h.cp.environmentDomain!.resume).toBeDefined();
    h.cp.store.close();

    const durable = makeHarness({ storage: { scheme: "fs" } });
    expect(durable.cp.environmentDomain!.capabilityStatus.checkpointBacking.enabled).toBe(true);
    durable.cp.store.close();
  });

  it("WIR001-N1-4: missing gate intent ⇒ Environment execution admission disabled with the exact reason; legacy ungated CP preserved", () => {
    const h = makeHarness();
    const status = h.cp.environmentDomain!.capabilityStatus;
    expect(status.gateIntent.enabled).toBe(false);
    expect(capabilityReason(status.gateIntent)).toBe(GATE_INTENT_UNCONFIGURED);
    // Legacy ungated semantics preserved: gate absent ⇒ assignments carry no
    // gate intent (config.ts:66-70 semantics).
    expect(h.cp.config.gate ?? null).toBeNull();
    const gated = makeHarness({ gate: { resolverIps: ["10.2.0.2"], enforcerId: "e1", enforcerRevision: "r1" } });
    expect(gated.cp.environmentDomain!.capabilityStatus.gateIntent.enabled).toBe(true);
    gated.cp.store.close();
    h.cp.store.close();
  });

  it("WIR001-N1-5: unconfigured principal channel ⇒ API002 application routes fail closed (typed unavailable); legacy routes unchanged", async () => {
    const h = makeHarness();
    const status = h.cp.environmentDomain!.capabilityStatus;
    expect(status.principalChannel.enabled).toBe(false);
    expect(capabilityReason(status.principalChannel)).toBe(PRINCIPAL_CHANNEL_UNCONFIGURED);

    const gateway = h.cp.environmentDomain!.applicationGateway;
    const envelope = signedEnvelope("x".repeat(32), { path: "/api/v1/environments", operationKey: "environment:list" });
    // Fail-closed: verifier undefined ⇒ typed unavailable, zero domain calls.
    const outcome = await gateway.handle(envelope);
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.error.code).toBe("unavailable");
    h.cp.store.close();
  });

  it("WIR001-N1-5b: configured principal channel ⇒ the same route admits a correctly signed assertion", async () => {
    const secret = "wir001-test-shared-secret";
    const h = makeHarness({ principalChannel: { secret } });
    expect(h.cp.environmentDomain!.capabilityStatus.principalChannel.enabled).toBe(true);
    const gateway = h.cp.environmentDomain!.applicationGateway;
    // The gateway admission clock stays in the signer's time domain (the
    // API002 module default, millisecond ISO) — sign with the real clock.
    const outcome = await gateway.handle(
      signedEnvelope(secret, { path: "/api/v1/environments", operationKey: "environment:list" }),
    );
    if (!outcome.ok) throw new Error(`expected admitted outcome, got ${JSON.stringify(outcome.error)}`);
    expect(outcome.ok).toBe(true);
    h.cp.store.close();
  });

  it("WIR001-Q6 / Composition-Completion G3: the resumeWorker derivation is composed; the exact reason stays the dispatch-time typed refusal", () => {
    const h = makeHarness();
    // G3 (#220): the WIR001-Q6 derivation (ENV003 registry live agent record)
    // is composed — the row reflects the live derivation. With no live agent
    // record the resolver keeps the exact `resume_worker_identity_unresolved`
    // typed refusal (asserted end-to-end in composition-completion.test.ts).
    expect(h.cp.environmentDomain!.capabilityStatus.resumeWorker.enabled).toBe(true);
    expect(() => h.cp.environmentDomain!.resumeWorker({ env_id: "env-none" })).toThrowError(
      new RegExp(`^${RESUME_WORKER_IDENTITY_UNRESOLVED.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`),
    );
    h.cp.store.close();
  });

  it("WIR001-DC-MN-CFG-1: invalid capability config fails closed at startup parse — never a default-on", () => {
    // Build group with a structurally invalid adapter (unknown field) — the
    // control-plane schema rejects it inside createControlPlane.
    const bad = buildGroup(null);
    (bad.adapter as Record<string, unknown>).unexpected = true;
    expect(() => makeHarness({ build: bad })).toThrow();
    // A short principal-channel secret is schema-invalid at parse time.
    expect(() => makeHarness({ principalChannel: { secret: "short" } })).toThrow();
    // A partial gate is schema-invalid (fail closed, no default gate).
    expect(() => makeHarness({ gate: { enforcerId: "e1" } as unknown as Record<string, unknown> })).toThrow();
  });

  it("Q03-P1 repair: real RT003 build + exact K01 binding drives libc-free execution identity to AgentGateway", async () => {
    const h = makeHarness();
    try {
      const digest = `sha256:${"a".repeat(64)}`;
      const repository = "registry.internal/example/node";
      const capability: BuildBackendCapability = {
        backend_id: "q03-buildkit",
        backend_version: "0.26.0",
        frontend: "dockerfile.v1",
        secret_references: false,
        supported_platforms: ["linux/amd64"],
      };
      const backend: BuildBackendResultPort = {
        async execute(request, backendCapability) {
          return {
            kind: "SUCCEEDED_PUBLISHED",
            repository,
            manifest_digest: digest,
            manifest_media_type: "application/vnd.oci.image.manifest.v1+json",
            platform: request.platform,
            input_fingerprint: buildInputFingerprint({
              context_hash: request.source.context_hash,
              dockerfile_path: request.source.dockerfile_path,
              target: request.target ?? null,
              args: request.args,
              platform: request.platform,
              backend_id: backendCapability.backend_id,
              frontend: backendCapability.frontend,
            }),
            provenance_ref: "provenance/q03-build.json",
            log_ref: "logs/q03-build.txt",
          };
        },
      };
      const verifier: RuntimeManifestVerifier = {
        async verify(input) {
          return {
            verified: true,
            repository: input.repository,
            manifest_digest: input.manifest_digest,
            manifest_media_type: input.manifest_media_type,
            platform: input.platform,
            evidence_ref: "verify/q03-ok.txt",
          };
        },
      };
      const buildReady = async (revisionId: string, key: string): Promise<void> => {
        const service = new RuntimeRevisionService({
          store: h.store,
          backend,
          capability,
          verifier,
          now: () => h.clock.now,
          operationId: () => `op-${key}`,
          operationToken: () => `token-${key}`,
          revisionId: () => revisionId,
        });
        const operation = await service.requestBuild({
          principal: { tenant: "default", isAdmin: true },
          requestKey: key,
          request: {
            request_id: `req-${key}`,
            source: {
              source_id: `src-${key}`,
              tenant: "default",
              context_ref: `tenants/default/contexts/${key}.tar`,
              context_hash: `sha256:${"7".repeat(64)}`,
              dockerfile_path: "Dockerfile",
              uploaded_by: "q03",
            },
            target: null,
            args: {},
            platform: "linux/amd64",
            secrets: [],
          },
        });
        const outcome = await service.verifyAndCommitReady(
          { tenant: "default", isAdmin: true },
          operation.operation_id,
        );
        expect(outcome.kind).toBe("ready");
        expect(h.store.getRevision(revisionId)?.requirements.libc).toBeNull();
      };

      // Two real owner-path READY revisions deliberately alias the same
      // repository@digest. The worker identity must follow K01's exact durable
      // Job↔Revision binding, never a reverse lookup by image bytes.
      await buildReady("runtime-q03-decoy-same-digest", "q03-decoy");
      await buildReady("runtime-q03-bound-null-libc", "q03-bound");

      // A foreign-tenant full legacy description on the same immutable bytes
      // must not leak into the default-tenant assignment merely because its
      // libc is established.
      const foreignService = new RuntimeRevisionService({
        store: h.store,
        backend,
        capability,
        verifier,
        now: () => h.clock.now,
      });
      await foreignService.registerPrebuilt({
        principal: { tenant: "foreign", isAdmin: true },
        revisionId: "runtime-q03-foreign-full",
        repository,
        manifestDigest: digest,
        manifestMediaType: "application/vnd.oci.image.manifest.v1+json",
        platform: "linux/amd64",
        prebuiltIndex: "q03-foreign",
        requirements: { kernel_min: null, libc: "glibc" },
      });

      const claim = h.jobs.submitForRevision({
        tenant: "default",
        request: JobFromRevisionRequestSchema.parse({
          api_version: "0.5.1-jfr001-r1",
          revision_id: "runtime-q03-bound-null-libc",
          idempotency_key: "q03-runtime-identity",
          compute: { cpu: 1, memory_gib: 2, max_seconds: 600 },
          execution: {
            command: ["node", "--version"],
            timeout_seconds: 600,
            side_effects: "none",
            env: {},
            workdir: null,
          },
        }),
      });
      expect(claim.created).toBe(true);

      const ref = claim.job.spec.runtime;
      // R3 remains untouched: unknown libc still cannot become the legacy full
      // RuntimeRevision description.
      expect(h.cp.environmentDomain!.runtimeRegistry(ref, "default")).toBeUndefined();
      expect(h.cp.environmentDomain!.runtimeRegistry(ref, "foreign")?.name).toBe("runtime-q03-foreign-full");

      expect(
        h.cp.environmentDomain!.runtimeIdentityRegistry(ref, "default", claim.job.job_id),
      ).toEqual({
        revision_id: "runtime-q03-bound-null-libc",
        repository,
        manifest_digest: digest,
        platform: "linux/amd64",
      });
      expect(h.cp.environmentDomain!.runtimeIdentityRegistry(ref, "foreign", claim.job.job_id)).toBeUndefined();
      expect(h.cp.environmentDomain!.runtimeIdentityRegistry(ref, "default", "job-unbound")).toBeUndefined();

      h.pool.registerNode(makeNode({ node_id: "node-q03" }));
      await h.scheduler.tick();
      expect(h.jobs.get(claim.job.job_id).state).toBe("Acquiring");

      const heartbeat: HeartbeatRequest = {
        agent_id: "agent-q03",
        lease_id: "node-q03",
        epoch: 1,
        role: "pool",
        state: "idle",
        running_job_id: null,
        idle_since: null,
        node_image_revision: null,
        resources: null,
        observed_at: h.clock.now,
        agent_version: "0.1.0",
      };
      const token: AgentTokenPayload = { agent_id: "agent-q03", lease_id: "node-q03", epoch: 1 };
      const response = await h.gateway.heartbeat(heartbeat, token);

      expect(response.assignment?.job_id).toBe(claim.job.job_id);
      expect(response.assignment?.runtime).toBeNull();
      expect(response.assignment?.runtime_revision).toEqual({
        revision_id: "runtime-q03-bound-null-libc",
        repository,
        manifest_digest: digest,
        platform: "linux/amd64",
      });
    } finally {
      h.cp.store.close();
    }
  });

  it("WIR001-K5 lookup semantics: the composed runtimeRegistry projects only exact READY matches (legacy projection shape)", () => {
    const h = makeHarness();
    const domain = h.cp.environmentDomain!;
    const digest = `sha256:${"b".repeat(64)}`;
    expect(domain.runtimeRegistry({ image: "registry.test/ns/rev-1", digest }, "default")).toBeUndefined();
    expect(domain.runtimeRegistry({ image: "busybox", digest: `sha256:${"d".repeat(64)}` }, "default")).toBeUndefined();
    h.cp.store.close();
  });
});
