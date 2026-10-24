/**
 * Composition-Completion (#220) — CP-side seam tests (§3c per seam).
 *
 *  - G1: the production RuntimeManifestVerifier composed over the RT002 owner
 *    machinery. No build group ⇒ the typed disabled verifier keeps the EXACT
 *    `manifest_verifier_unconfigured` refusal (registerPrebuilt fails closed
 *    with the same reason). Build group present ⇒ the verifier is LIVE: a real
 *    local HTTP registry positively serving repository@digest admits
 *    registerPrebuilt; anything else fails closed typed (never READY).
 *  - G3: the WIR001-Q6 resumeWorker derivation from the ENV003 registry's live
 *    agent record; an unresolved identity keeps the exact
 *    `resume_worker_identity_unresolved` typed refusal.
 *  - G4: the node-facing agent-authenticated revision read route.
 *
 * The G5 CP↔node dispatch bridge (queue/wait/deliver/resolve mechanics over
 * the ENV003 command channel) is covered in checkpoint-save.test.ts against
 * the real minted capture command.
 */
import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import fastify from "fastify";
import { EcfError } from "@ecf/contracts";
import type { StorageBackend, StorageObjectMeta } from "@ecf/contracts";
import { makeHarness } from "./fakes.ts";
import { ApplicationGatewayError } from "../src/application-gateway.ts";
import { capabilityReason } from "../src/composition.ts";
import { MANIFEST_VERIFIER_UNCONFIGURED, RESUME_WORKER_IDENTITY_UNRESOLVED } from "../src/composition.ts";
import type { TrustedRuntimePrincipal } from "../src/runtime-revisions.ts";
import { RuntimeRevisionServiceError } from "../src/runtime-revisions.ts";

function fakeStorage(): StorageBackend {
  const objects = new Map<string, Uint8Array>();
  return {
    scheme: "fs",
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

function buildGroup(endpoint: string, credentialsRef: string | null): Record<string, unknown> {
  return {
    adapter: {
      capability: {
        backend_id: "buildkit-test",
        backend_version: "0.26.0",
        frontend: "dockerfile.v1",
        secret_references: false,
        supported_platforms: ["linux/amd64"],
      },
      builder_name: "compg-test-builder",
      registry: {
        endpoint,
        namespace: "compg/test",
        credentials_ref: credentialsRef,
      },
      quotas: { max_context_bytes: 1048576, max_context_members: 512 },
      staging_root: ".ecf/build-staging",
      log_dir: ".ecf/build-logs",
      timeouts: { build_ms: 60000, verify_ms: 5000 },
    },
  };
}

const ADMIN: TrustedRuntimePrincipal = { tenant: "tenant-a", isAdmin: true };
const MEDIA = "application/vnd.oci.image.manifest.v1+json";
const GOOD_DIGEST = `sha256:${"1".repeat(64)}`;
const FOREIGN_DIGEST = `sha256:${"9".repeat(64)}`;

/** A tiny real OCI-registry-shaped HTTP server serving one manifest by digest. */
function startRegistry(servedDigest: string | null): Promise<{ server: http.Server; url: string; close(): Promise<void> }> {
  const server = http.createServer((req, res) => {
    const url = req.url ?? "";
    const match = /^\/v2\/(.+)\/manifests\/(sha256:[0-9a-f]{64})$/.exec(url);
    if (match == null) {
      res.statusCode = 404;
      res.end("{}");
      return;
    }
    const digest = match[2] ?? "";
    if (digest !== GOOD_DIGEST || servedDigest == null) {
      res.statusCode = servedDigest === null ? 404 : 404;
      res.end("{}");
      return;
    }
    res.statusCode = 200;
    res.setHeader("content-type", servedDigest);
    res.setHeader("docker-content-digest", digest);
    res.end(JSON.stringify({ schemaVersion: 2, mediaType: MEDIA }));
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address() as AddressInfo;
      resolve({
        server,
        url: `http://127.0.0.1:${address.port}`,
        close: () => new Promise<void>((done) => server.close(() => done())),
      });
    });
  });
}

let registryOk: Awaited<ReturnType<typeof startRegistry>>;
let registryEmpty: Awaited<ReturnType<typeof startRegistry>>;

beforeAll(async () => {
  registryOk = await startRegistry(MEDIA);
  registryEmpty = await startRegistry(null);
});

afterAll(async () => {
  await registryOk.close();
  await registryEmpty.close();
});

function registerPrebuilt(h: ReturnType<typeof makeHarness>, repository: string, digest: string) {
  return h.cp.environmentDomain!.runtimeRevisions.registerPrebuilt({
    principal: ADMIN,
    revisionId: `runtime-compg-${digest.slice(7, 19)}`,
    repository,
    manifestDigest: digest,
    manifestMediaType: MEDIA,
    platform: "linux/amd64",
    prebuiltIndex: "compg-index",
  });
}

describe("Composition-Completion G1 — production manifest verifier (§3c)", () => {
  it("COMPG-G1-neg: no build group ⇒ registerPrebuilt fails closed with the EXACT `manifest_verifier_unconfigured` reason", async () => {
    const h = makeHarness();
    await expect(registerPrebuilt(h, "registry.test/ns/rev-1", GOOD_DIGEST)).rejects.toMatchObject({
      code: "verification",
      message: MANIFEST_VERIFIER_UNCONFIGURED,
    });
    // The disabled direction is the composed typed surface, not a thrown
    // wiring error: RuntimeRevisionServiceError carries it verbatim.
    await expect(registerPrebuilt(h, "registry.test/ns/rev-1", GOOD_DIGEST)).rejects.toBeInstanceOf(
      RuntimeRevisionServiceError,
    );
    expect(h.cp.store.getRevision(`runtime-compg-${GOOD_DIGEST.slice(7, 19)}`)).toBeUndefined();
    h.cp.store.close();
  });

  it("COMPG-G1-pos: build group present ⇒ the production verifier is live against the real registry; registerPrebuilt lands a READY revision", async () => {
    const host = registryOk.url.replace(/^http:\/\//, "");
    const h = makeHarness({ build: buildGroup(registryOk.url, null) }, { storage: fakeStorage() });
    const record = await registerPrebuilt(h, `${host}/compg/rev-1`, GOOD_DIGEST);
    expect(record.state).toBe("READY");
    expect(record.evidence_ref).toBe("oci-registry-manifest-verification");
    expect(h.cp.store.getRevision(record.revision_id)?.state).toBe("READY");
    h.cp.store.close();
  });

  it("COMPG-G1-fail-closed: a registry that does not positively serve repository@digest refuses typed (never READY, never the unconfigured reason)", async () => {
    const host = registryEmpty.url.replace(/^http:\/\//, "");
    const h = makeHarness({ build: buildGroup(registryEmpty.url, null) }, { storage: fakeStorage() });
    await expect(registerPrebuilt(h, `${host}/compg/rev-1`, GOOD_DIGEST)).rejects.toMatchObject({
      code: "verification",
    });
    // A repository outside the configured endpoint is refused before any
    // retrieval (RT002 owner semantics).
    await expect(registerPrebuilt(h, "registry.test/ns/rev-1", GOOD_DIGEST)).rejects.toMatchObject({
      code: "verification",
    });
    h.cp.store.close();
  });

  it("COMPG-G1-matrix: backend+storage+registry credential ⇒ build/registry admissions flip to enabled (the composed RT002 adapter is the live backend)", () => {
    const h = makeHarness(
      { build: buildGroup(registryOk.url, ".ecf/docker-config.json") },
      { storage: fakeStorage() },
    );
    const status = h.cp.environmentDomain!.capabilityStatus;
    expect(status.build.enabled).toBe(true);
    expect(capabilityReason(status.build)).toBeNull();
    expect(status.registry.enabled).toBe(true);
    expect(h.cp.environmentDomain!.buildAdapter).not.toBeNull();
    h.cp.store.close();
  });
});

describe("Composition-Completion G3 — resumeWorker WIR001-Q6 derivation (§3c)", () => {
  it("COMPG-G3-neg: no live agent record ⇒ the exact `resume_worker_identity_unresolved` typed refusal is preserved", () => {
    const h = makeHarness();
    expect(h.cp.environmentDomain!.capabilityStatus.resumeWorker.enabled).toBe(true);
    expect(() => h.cp.environmentDomain!.resumeWorker({ env_id: "env-none" })).toThrowError(ApplicationGatewayError);
    try {
      h.cp.environmentDomain!.resumeWorker({ env_id: "env-none" });
      throw new Error("expected the typed refusal");
    } catch (error) {
      expect(error).toBeInstanceOf(ApplicationGatewayError);
      expect((error as ApplicationGatewayError).message).toBe(RESUME_WORKER_IDENTITY_UNRESOLVED);
    }
    h.cp.store.close();
  });

  it("COMPG-G3-pos: the ENV003 registry's live agent record at dispatch time resolves the replacement worker incarnation", async () => {
    const h = makeHarness();
    const registry = h.cp.environmentAgents!;
    // A live environment-capable agent polls (any authenticated poll records
    // the incarnation; no pending intents exist, so the poll returns null).
    const command = await registry.poll(
      {
        agent_id: "agent-compg-1",
        agent_incarnation_id: "inc-compg-a",
        capability: {
          capability_id: "cap-compg",
          protocol: "runx-environment",
          protocol_version: "1",
          workspace_contract_version: "1",
          checkpoint_contract_version: "0.4.0-chk001-r1",
          tuples: [{ platform: "linux/amd64", network_enforcer: "n001-netns-nft", oci_runtime: "net001-gated-oci" }],
        },
      },
      { agent_id: "agent-compg-1", lease_id: "", epoch: 1 },
    );
    expect(command).toBeNull();
    expect(h.cp.environmentDomain!.resumeWorker({ env_id: "env-any" })).toEqual({
      agent_incarnation_id: "inc-compg-a",
    });
    // A newer incarnation of the same agent supersedes the prior record.
    await registry.poll(
      {
        agent_id: "agent-compg-1",
        agent_incarnation_id: "inc-compg-b",
        capability: {
          capability_id: "cap-compg",
          protocol: "runx-environment",
          protocol_version: "1",
          workspace_contract_version: "1",
          checkpoint_contract_version: "0.4.0-chk001-r1",
          tuples: [{ platform: "linux/amd64", network_enforcer: "n001-netns-nft", oci_runtime: "net001-gated-oci" }],
        },
      },
      { agent_id: "agent-compg-1", lease_id: "", epoch: 1 },
    );
    expect(h.cp.environmentDomain!.resumeWorker({ env_id: "env-any" })).toEqual({
      agent_incarnation_id: "inc-compg-b",
    });
    h.cp.store.close();
  });
});

describe("Composition-Completion G4 — the node-facing revision read route", () => {
  it("COMPG-G4: agent-authenticated GET returns the durable revision record; an absent id is a typed 404", async () => {
    const h = makeHarness();
    const app = fastify();
    app.setErrorHandler((err, _req, reply) => {
      if (err instanceof EcfError) {
        const status = err.code === "not_found" ? 404 : err.code === "validation" ? 400 : 409;
        reply.status(status).send({ error: err.message });
        return;
      }
      reply.status(500).send({ error: err instanceof Error ? err.message : String(err) });
    });
    // T02 (#605 — F-A05): the revision read authority binds the token to its
    // durable lease/tenant; the fixture presents a lease-bound token whose
    // lease record carries the revision's tenant.
    h.cp.store.insertLease({
      lease_id: "lease-compg-read",
      tenant: "tenant-a",
      epoch: 1,
      provider: "fake",
      account: "",
      resource_class: "fixed_pool",
      resource_id: "node-compg-read",
      region: null,
      zone: null,
      failure_domain: null,
      isolation: "vm",
      enforcement: "both",
      billing: "spot",
      expires_at: new Date(Date.now() + 3600_000).toISOString(),
      idle_until: null,
      interruptible: true,
      idempotency_key: "idem-compg-read",
      node_image: null,
      offer: null,
      state: "Active",
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      last_error: null,
      ttl_seconds: 3600,
      deployment: "test",
      purpose: "environment",
    });
    h.cp.environmentAgents!.registerRoutes(app, () => ({ agent_id: "agent-compg-1", lease_id: "lease-compg-read", epoch: 1 }));
    await app.ready();

    const seeded = h.cp.store.insertPrebuiltReady(
      await import("@ecf/contracts").then((contracts) =>
        contracts.RuntimeRevisionRecordSchema.parse({
          contract_version: contracts.RUNTIME_REVISION_CONTRACT_VERSION,
          revision_id: "runtime-compg-read",
          tenant: "tenant-a",
          visibility: "tenant",
          source_kind: "prebuilt",
          source_id: null,
          build_id: null,
          prebuilt_index: "compg",
          platform: "linux/amd64",
          repository: "registry.test/ns/compg",
          manifest_digest: GOOD_DIGEST,
          manifest_media_type: MEDIA,
          config_image_id: null,
          requirements: { kernel_min: null, libc: "musl" },
          provenance_ref: null,
          evidence_ref: null,
          created_at: new Date().toISOString(),
          state: "READY",
          publication: { complete: true, platform_verified: true, verified_at: new Date().toISOString() },
          build_token: null,
          input_fingerprint: null,
          error: null,
        }),
      ),
    );
    const found = await app.inject({ method: "GET", url: `/v1/agent/runtime-revisions/${seeded.revision_id}` });
    expect(found.statusCode).toBe(200);
    expect(found.json().revision.revision_id).toBe(seeded.revision_id);
    expect(found.json().revision.requirements.libc).toBe("musl");

    const absent = await app.inject({ method: "GET", url: "/v1/agent/runtime-revisions/runtime-absent-1" });
    expect(absent.statusCode).toBe(404);
    await app.close();
    h.cp.store.close();
  });
});
