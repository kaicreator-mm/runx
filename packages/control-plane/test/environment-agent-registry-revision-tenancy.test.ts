/**
 * T02 (#605) — agent-facing runtime-revision read tenancy (F-A05).
 *
 * The environment agent registry's `/v1/agent/runtime-revisions/:revisionId`
 * route previously authenticated the agent token and then discarded it,
 * returning ANY store revision to ANY authenticated agent. The corrected
 * authority chain binds the token to its durable lease/tenant and enforces
 * tenant/visibility/READY/publication before any store result is returned;
 * every denial is indistinguishable from an absent revision (no private
 * facts leak). The consumer-facing `{ revision }` shape is preserved.
 */
import { describe, expect, it } from "vitest";
import fastify from "fastify";
import {
  EcfError,
  ManifestDigestSchema,
  ManifestMediaTypeSchema,
  RUNTIME_REVISION_CONTRACT_VERSION,
  RuntimeRevisionRecordSchema,
} from "@ecf/contracts";
import type { AgentTokenPayload, RuntimeRevisionRecord, Timestamp } from "@ecf/contracts";
import { EnvironmentAgentRegistry } from "../src/environment-agent-registry.ts";
import { EnvironmentService } from "../src/environments.ts";
import { SqliteStore } from "../src/store/sqlite.ts";
import type { LeaseRecord } from "../src/store/records.ts";
import type { AllocationManager } from "../src/allocation.ts";
import type { RuntimeRevisionService, TrustedRuntimePrincipal } from "../src/runtime-revisions.ts";

const NOW: Timestamp = "2026-10-05T08:00:00Z";
const TENANT = "tenant-reg-a";
const OTHER_TENANT = "tenant-reg-b";
const DIGEST = ManifestDigestSchema.parse(`sha256:${"a".repeat(64)}`);
const MEDIA = ManifestMediaTypeSchema.parse("application/vnd.oci.image.manifest.v1+json");

let seq = 0;
function nextId(prefix: string): string {
  seq += 1;
  return `${prefix}-${seq.toString(36).padStart(4, "0")}`;
}

function revision(overrides: Partial<RuntimeRevisionRecord> = {}): RuntimeRevisionRecord {
  seq += 1;
  return RuntimeRevisionRecordSchema.parse({
    contract_version: RUNTIME_REVISION_CONTRACT_VERSION,
    revision_id: `rev-reg-${seq}`,
    tenant: TENANT,
    visibility: "tenant",
    source_kind: "prebuilt",
    source_id: null,
    build_id: null,
    prebuilt_index: "index-reg",
    platform: "linux/amd64",
    repository: "registry.example.test/runx/runtime",
    manifest_digest: DIGEST,
    manifest_media_type: MEDIA,
    config_image_id: null,
    requirements: { kernel_min: null, libc: "musl" },
    provenance_ref: null,
    evidence_ref: "verify/reg-evidence.json",
    created_at: NOW,
    state: "READY",
    publication: { complete: true, platform_verified: true, verified_at: NOW },
    build_token: null,
    input_fingerprint: null,
    error: null,
    ...overrides,
  });
}

function leaseRecord(overrides: Partial<LeaseRecord> = {}): LeaseRecord {
  return {
    lease_id: "lease-reg-1",
    tenant: TENANT,
    epoch: 7,
    provider: "fake",
    account: "",
    resource_class: "fixed_pool",
    resource_id: "node-reg-1",
    region: null,
    zone: null,
    failure_domain: null,
    isolation: "vm",
    enforcement: "both",
    billing: "spot",
    expires_at: "2027-10-05T08:00:00Z",
    idle_until: null,
    interruptible: true,
    idempotency_key: "idem-reg-1",
    node_image: null,
    offer: null,
    state: "Active",
    created_at: NOW,
    updated_at: NOW,
    last_error: null,
    ttl_seconds: 3600,
    deployment: "test",
    purpose: "environment",
    ...overrides,
  };
}

interface Fixture {
  registry: EnvironmentAgentRegistry;
  store: SqliteStore;
  app: ReturnType<typeof fastify>;
  currentToken: AgentTokenPayload;
}

/**
 * Registry fixture with a lease-bound token (the production elastic-agent
 * shape: agentTokenSigner mints lease-bound tokens) and a token-parameterized
 * authenticator so negatives can present foreign/stale identities.
 *
 * `syntheticRevisions` are served through a store view override (the
 * environment-agent-registry.test.ts `storeView` fixture pattern): the real
 * store refuses non-READY/incomplete prebuilt inserts by design, so the
 * defective-target negatives inject those records at the read surface.
 */
async function fixture(options: { syntheticRevisions?: RuntimeRevisionRecord[] } = {}): Promise<Fixture> {
  const base = new SqliteStore(":memory:");
  const synthetic = new Map<string, RuntimeRevisionRecord>(
    (options.syntheticRevisions ?? []).map((record) => [record.revision_id, record]),
  );
  const store = (synthetic.size === 0
    ? base
    : new Proxy(base, {
        get(target, property, receiver) {
          if (property === "getRevision") {
            return (revisionId: string) => synthetic.get(revisionId) ?? target.getRevision(revisionId);
          }
          return Reflect.get(target, property, receiver);
        },
      })) as SqliteStore;
  const revisions: RuntimeRevisionService = {
    getRevision: (_trusted: TrustedRuntimePrincipal, revisionId: string) => store.getRevision(revisionId),
  } as unknown as RuntimeRevisionService;
  const environments = new EnvironmentService({
    store,
    revisions,
    allocations: {
      async acquireEnvironment(): Promise<never> {
        throw new Error("fixture allocator unused");
      },
    } as unknown as AllocationManager,
    now: () => NOW,
  });
  const registry = new EnvironmentAgentRegistry({ store, environments, gate: null, now: () => NOW });
  store.insertLease(leaseRecord());
  const currentToken: AgentTokenPayload = { agent_id: "agent-reg-1", lease_id: "lease-reg-1", epoch: 7 };
  const app = fastify({ logger: false });
  app.setErrorHandler((error, _req, reply) => {
    if (error instanceof EcfError) {
      const status = error.code === "not_found" ? 404 : error.code === "validation" ? 400 : error.code === "unauthorized" ? 401 : 409;
      void reply.status(status).send({ error: error.message });
      return;
    }
    void reply.status(500).send({ error: error instanceof Error ? error.message : String(error) });
  });
  registry.registerRoutes(app, (authorization) => {
    // Minimal Bearer parse for the fixture: "Bearer agent:lease:epoch".
    const raw = (authorization ?? "").replace(/^Bearer\s+/, "");
    const [agentId = "", leaseId = "", epochRaw = ""] = raw.split(":");
    const epoch = Number.parseInt(epochRaw, 10);
    if (agentId === "") throw new EcfError("unauthorized", "invalid agent token");
    return { agent_id: agentId, lease_id: leaseId, epoch: Number.isFinite(epoch) ? epoch : 0 };
  });
  await app.ready();
  return { registry, store, app, currentToken };
}

async function readRevision(f: Fixture, revisionId: string, token: AgentTokenPayload = f.currentToken) {
  return f.app.inject({
    method: "GET",
    url: `/v1/agent/runtime-revisions/${encodeURIComponent(revisionId)}`,
    headers: { authorization: `Bearer ${token.agent_id}:${token.lease_id}:${token.epoch}` },
  });
}

describe("T02 F-A05 — agent-facing runtime-revision read tenancy", () => {
  it("returns the durable revision for the lease's own tenant with the preserved { revision } shape", async () => {
    const f = await fixture();
    try {
      const seeded = f.store.insertPrebuiltReady(revision());
      const response = await readRevision(f, seeded.revision_id);
      expect(response.statusCode).toBe(200);
      const body = response.json() as { revision: { revision_id: string; tenant: string; evidence_ref: string | null } };
      expect(body.revision.revision_id).toBe(seeded.revision_id);
      expect(body.revision.tenant).toBe(TENANT);
    } finally {
      await f.app.close();
      f.store.close();
    }
  });

  it("denies a foreign-tenant revision, indistinguishable from an absent one (no private facts leak)", async () => {
    const f = await fixture();
    try {
      const foreign = f.store.insertPrebuiltReady(revision({ tenant: OTHER_TENANT }));
      const foreignResponse = await readRevision(f, foreign.revision_id);
      const absentResponse = await readRevision(f, "rev-reg-absent-1");
      expect(foreignResponse.statusCode).toBe(404);
      expect(absentResponse.statusCode).toBe(404);
      // Same typed denial class; the only text is the caller-chosen id —
      // never the foreign tenant, owner or any private record fact.
      const foreignBody = foreignResponse.json() as { error: string };
      const absentBody = absentResponse.json() as { error: string };
      expect(foreignBody.error).toBe(`runtime revision ${foreign.revision_id} is not found`);
      expect(absentBody.error).toBe("runtime revision rev-reg-absent-1 is not found");
      expect(foreignBody.error).not.toContain(OTHER_TENANT);
      expect(foreignBody.error).not.toContain(TENANT);
    } finally {
      await f.app.close();
      f.store.close();
    }
  });

  it("denies a non-READY (BUILDING) revision of the lease's own tenant", async () => {
    const building = revision({ revision_id: "rev-reg-building", state: "BUILDING" });
    const f = await fixture({ syntheticRevisions: [building] });
    try {
      const response = await readRevision(f, building.revision_id);
      expect(response.statusCode).toBe(404);
      // Same typed class as absent; the body only echoes the caller-chosen id.
      expect((response.json() as { error: string }).error).toBe(`runtime revision ${building.revision_id} is not found`);
    } finally {
      await f.app.close();
      f.store.close();
    }
  });

  it("denies an incomplete publication (verified flag off, incomplete facts)", async () => {
    const unverified = revision({
      revision_id: "rev-reg-unverified",
      publication: { complete: true, platform_verified: false, verified_at: NOW },
    });
    const incomplete = revision({
      revision_id: "rev-reg-incomplete",
      publication: { complete: false, platform_verified: true, verified_at: null },
    });
    const f = await fixture({ syntheticRevisions: [unverified, incomplete] });
    try {
      expect((await readRevision(f, unverified.revision_id)).statusCode).toBe(404);
      expect((await readRevision(f, incomplete.revision_id)).statusCode).toBe(404);
    } finally {
      await f.app.close();
      f.store.close();
    }
  });

  it("admits a shared-visibility revision across the lease tenant boundary", async () => {
    const f = await fixture();
    try {
      const shared = f.store.insertPrebuiltReady(revision({ tenant: OTHER_TENANT, visibility: "shared" }));
      const response = await readRevision(f, shared.revision_id);
      expect(response.statusCode).toBe(200);
      expect((response.json() as { revision: { revision_id: string } }).revision.revision_id).toBe(shared.revision_id);
    } finally {
      await f.app.close();
      f.store.close();
    }
  });

  it("denies a stale token whose epoch no longer matches the durable lease", async () => {
    const f = await fixture();
    try {
      const seeded = f.store.insertPrebuiltReady(revision());
      const stale: AgentTokenPayload = { agent_id: "agent-reg-1", lease_id: "lease-reg-1", epoch: 6 };
      const response = await readRevision(f, seeded.revision_id, stale);
      expect(response.statusCode).toBe(404);
    } finally {
      await f.app.close();
      f.store.close();
    }
  });

  it("denies a token bound to a released (terminal) lease", async () => {
    const f = await fixture();
    try {
      f.store.insertLease(leaseRecord({ lease_id: "lease-reg-released", tenant: TENANT, epoch: 2, state: "Released" }));
      const seeded = f.store.insertPrebuiltReady(revision());
      const released: AgentTokenPayload = { agent_id: "agent-reg-2", lease_id: "lease-reg-released", epoch: 2 };
      const response = await readRevision(f, seeded.revision_id, released);
      expect(response.statusCode).toBe(404);
    } finally {
      await f.app.close();
      f.store.close();
    }
  });

  it("denies a leaseless token with no resolvable tenant authority", async () => {
    const f = await fixture();
    try {
      const seeded = f.store.insertPrebuiltReady(revision());
      const leaseless: AgentTokenPayload = { agent_id: "agent-reg-3", lease_id: "", epoch: 1 };
      const response = await readRevision(f, seeded.revision_id, leaseless);
      expect(response.statusCode).toBe(404);
    } finally {
      await f.app.close();
      f.store.close();
    }
  });

  it("denies an unknown lease id (guessed lease binding)", async () => {
    const f = await fixture();
    try {
      const seeded = f.store.insertPrebuiltReady(revision());
      const ghost: AgentTokenPayload = { agent_id: "agent-reg-4", lease_id: "lease-reg-ghost", epoch: 7 };
      const response = await readRevision(f, seeded.revision_id, ghost);
      expect(response.statusCode).toBe(404);
    } finally {
      await f.app.close();
      f.store.close();
    }
  });

  it("keeps an absent revision a typed 404 (existing behavior preserved)", async () => {
    const f = await fixture();
    try {
      const response = await readRevision(f, "rev-reg-absent-3");
      expect(response.statusCode).toBe(404);
    } finally {
      await f.app.close();
      f.store.close();
    }
  });
});
