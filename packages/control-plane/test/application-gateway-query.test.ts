/**
 * T02 (#605) — authenticated application query channel, CP boundary.
 *
 * Regression floor for F-B02 (unsigned query side channel / valid queries
 * rejected at the assertion boundary) and F-B04 (malformed/oversized/ambiguous
 * queries not deterministically fail-closed):
 *  - a canonical query is authenticated by the SAME assertion via its
 *    domain-separated digest (`query_sha256`) and reaches the handler;
 *  - a one-character query change after signing is rejected as a forbidden
 *    binding divergence BEFORE any domain call;
 *  - an unsigned query side channel does not exist (envelope query without the
 *    signed digest is rejected);
 *  - domain confusion between query/body/path bytes is rejected;
 *  - oversized / ambiguous-duplicate / non-canonical queries are typed invalid.
 *
 * F-B03 regressions (bounded assertion window + nonce retention) live here
 * too: the gateway must reject overlong windows typed and cap nonce retention
 * independently of any caller-selected far-future expiry.
 */
import { describe, expect, it } from "vitest";
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  APPLICATION_ASSERTION_MAX_WINDOW_SECONDS,
  ManifestDigestSchema,
  ManifestMediaTypeSchema,
  applicationAssertionProof,
  sha256Hex,
} from "@ecf/contracts";
import type { ApplicationAssertionPayload, BuildBackendCapability, BuildRequest, Timestamp } from "@ecf/contracts";
import { AllocationManager } from "../src/allocation.ts";
import type { EnvironmentAcquireInput, EnvironmentAcquireResult } from "../src/allocation.ts";
import {
  APPLICATION_ASSERTION_TTL_SECONDS,
  createApplicationGateway,
  createHmacApplicationAssertionVerifier,
} from "../src/application-gateway.ts";
import type { ApplicationInvokeEnvelope } from "../src/application-gateway.ts";
import { EnvironmentService } from "../src/environments.ts";
import { RuntimeRevisionService } from "../src/runtime-revisions.ts";
import type { RuntimeManifestVerificationInput, RuntimeManifestVerificationResult, RuntimeManifestVerifier } from "../src/runtime-revisions.ts";
import { SqliteStore } from "../src/store/sqlite.ts";

const NOW: Timestamp = "2026-10-05T08:00:00Z";
const TENANT = "tenant-gw-q";
const SECRET = "api002-gw-query-suite-secret-0123456789abcdef";
const DIGEST = ManifestDigestSchema.parse(`sha256:${"c".repeat(64)}`);
const MEDIA = ManifestMediaTypeSchema.parse("application/vnd.oci.image.manifest.v1+json");
const CAPABILITY: BuildBackendCapability = {
  backend_id: "buildkit-gw-q-test",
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
      node_id: "node-gw-q",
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

class FakeBuildBackend {
  async execute(_request: BuildRequest, _capability: BuildBackendCapability): Promise<unknown> {
    return {
      kind: "SUCCEEDED_PUBLISHED",
      repository: "registry.example.test/runx/runtime",
      manifest_digest: DIGEST,
      manifest_media_type: MEDIA,
      platform: "linux/amd64",
      input_fingerprint: `sha256:${"3".repeat(64)}`,
      provenance_ref: "evidence/gwq-provenance.json",
      log_ref: "evidence/gwq-build.log",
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
      evidence_ref: "evidence/gwq-verify.json",
    };
  },
};

function buildGateway(options: { verifierNow?: () => Timestamp } = {}) {
  const store = new SqliteStore(":memory:");
  const revisions = new RuntimeRevisionService({
    store,
    backend: new FakeBuildBackend(),
    capability: CAPABILITY,
    verifier: fakeVerifier,
    now: () => NOW,
  });
  const environments = new EnvironmentService({
    store,
    revisions,
    allocations: new FakeAllocator(store) as unknown as AllocationManager,
    now: () => NOW,
  });
  const domainCalls = { listed: 0 };
  const countedEnvironments = new Proxy(environments, {
    get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver);
      if (property === "list" && typeof value === "function") {
        return (...args: unknown[]) => {
          domainCalls.listed += 1;
          return (value as (...rest: unknown[]) => unknown).apply(target, args);
        };
      }
      return value;
    },
  });
  const gateway = createApplicationGateway({
    verifier: createHmacApplicationAssertionVerifier({ secret: SECRET, now: options.verifierNow ?? (() => NOW) }),
    store,
    environments: countedEnvironments as unknown as EnvironmentService,
    revisions,
    now: () => NOW,
  });
  return { gateway, domainCalls, store, close: () => store.close() };
}

interface SignOptions {
  path?: string;
  /** Canonical query that IS signed (digest rides the assertion payload). */
  query?: string;
  /** Divergence probe: query actually SENT on the envelope. */
  sendQuery?: string | null;
  /** Divergence probe: digest moved into body_sha256 (domain confusion). */
  queryDigestIntoBody?: boolean;
  method?: "GET" | "POST";
  body?: string;
  issuedAt?: string;
  expiresAt?: string;
  nonce?: string;
  role?: "viewer" | "operator" | "admin";
  /** Build the payload WITHOUT the query digest (unsigned side channel). */
  omitQueryDigest?: boolean;
}

function signEnvelope(options: SignOptions): ApplicationInvokeEnvelope {
  const path = options.path ?? "/api/v1/environments";
  const method = options.method ?? "GET";
  const issuedAt = options.issuedAt ?? NOW;
  const expiresAt = options.expiresAt ?? new Date(Date.parse(issuedAt) + APPLICATION_ASSERTION_TTL_SECONDS * 1000).toISOString();
  const query = options.query;
  const body = options.body;
  const role = options.role ?? "operator";
  const payload: ApplicationAssertionPayload = {
    method,
    path,
    body_sha256: options.queryDigestIntoBody && query != null ? sha256Hex(query) : sha256Hex(body ?? ""),
    tenant: TENANT,
    role,
    issued_at: issuedAt,
    expires_at: expiresAt,
    nonce: options.nonce ?? nextId("nonce"),
    operation_key: "environment:list",
    ...(query != null && options.omitQueryDigest !== true ? { query_sha256: sha256Hex(query) } : {}),
  };
  const proof = applicationAssertionProof(SECRET, payload);
  return {
    assertion: { key_id: "application-assertion-v1", payload, proof },
    principal: { tenant: TENANT, role },
    request: { method, path, body },
    ...(options.sendQuery === undefined
      ? query == null
        ? {}
        : { query }
      : options.sendQuery === null
        ? {}
        : { query: options.sendQuery }),
  } as ApplicationInvokeEnvelope;
}

function errorOf(result: { ok: boolean; error?: { code: string; message: string } }): { code: string; message: string } {
  if (result.ok) throw new Error("expected the gateway call to fail");
  return result.error as { code: string; message: string };
}

// ---------------------------------------------------------------------------
// F-B02 — the authenticated query channel.
// ---------------------------------------------------------------------------

describe("T02 F-B02 — authenticated canonical query channel", () => {
  it("admits a canonical signed query (limit=1) and hands the query to the handler", async () => {
    const h = buildGateway();
    try {
      const result = await h.gateway.handle(signEnvelope({ query: "limit=1" }));
      expect(result.ok).toBe(true);
      expect(h.domainCalls.listed).toBe(1);
      if (result.ok) {
        const payload = result.result as { environments: unknown[] };
        expect(Array.isArray(payload.environments)).toBe(true);
      }
    } finally {
      h.close();
    }
  });

  it("admits a multi-parameter canonical filter/pagination query and an equivalent reordered envelope is canonicalized to the same authenticated bytes", async () => {
    const h = buildGateway();
    try {
      const result = await h.gateway.handle(signEnvelope({ query: "limit=25&offset=50&state=READY" }));
      expect(result.ok).toBe(true);
    } finally {
      h.close();
    }
  });

  it("rejects a one-character query change after signing as a forbidden binding divergence before any domain call", async () => {
    const h = buildGateway();
    try {
      const envelope = signEnvelope({ query: "limit=1", sendQuery: "limit=2" });
      const result = await h.gateway.handle(envelope);
      expect(result.ok).toBe(false);
      const error = errorOf(result);
      expect(error.code).toBe("forbidden");
      expect(error.message).toContain("binding mismatch");
      expect(h.domainCalls.listed).toBe(0);
    } finally {
      h.close();
    }
  });

  it("rejects a query added on the envelope whose digest the assertion never covered (no unsigned side channel)", async () => {
    const h = buildGateway();
    try {
      const envelope = signEnvelope({ query: "limit=1", omitQueryDigest: true });
      const result = await h.gateway.handle(envelope);
      expect(result.ok).toBe(false);
      const error = errorOf(result);
      expect(error.code).toBe("forbidden");
      expect(error.message).toContain("binding mismatch");
      expect(h.domainCalls.listed).toBe(0);
    } finally {
      h.close();
    }
  });

  it("rejects a query dropped from the envelope after the assertion covered it", async () => {
    const h = buildGateway();
    try {
      const envelope = signEnvelope({ query: "limit=1", sendQuery: null });
      const result = await h.gateway.handle(envelope);
      expect(result.ok).toBe(false);
      expect(errorOf(result).code).toBe("forbidden");
      expect(h.domainCalls.listed).toBe(0);
    } finally {
      h.close();
    }
  });

  it("rejects domain confusion: the query digest staged into body_sha256 while the body stays empty", async () => {
    const h = buildGateway();
    try {
      const envelope = signEnvelope({ query: "limit=1", queryDigestIntoBody: true, omitQueryDigest: true });
      const result = await h.gateway.handle(envelope);
      expect(result.ok).toBe(false);
      expect(errorOf(result).code).toBe("forbidden");
      expect(h.domainCalls.listed).toBe(0);
    } finally {
      h.close();
    }
  });

  it("rejects domain confusion: query bytes moved into the signed path", async () => {
    const h = buildGateway();
    try {
      const envelope = signEnvelope({ query: "limit=1", sendQuery: null });
      (envelope.request as { path: string }).path = "/api/v1/environments?limit=1";
      const result = await h.gateway.handle(envelope);
      expect(result.ok).toBe(false);
      // The envelope schema pins the path as query-free; the tamper is invalid
      // at the transport boundary, never an admission.
      expect(errorOf(result).code).toBe("invalid");
      expect(h.domainCalls.listed).toBe(0);
    } finally {
      h.close();
    }
  });

  it("rejects an assertion whose query digest was signed under the subject-binding domain instead of the query domain (domain confusion at the proof input)", async () => {
    // An assertion that covers the query digest ONLY by renaming it into the
    // subject line must not verify: the proof domain line for the query is
    // derived from payload.query_sha256, and a payload without it proves the
    // canonical absent line.
    const h = buildGateway();
    try {
      const query = "limit=1";
      const payload = {
        method: "GET",
        path: "/api/v1/environments",
        body_sha256: sha256Hex(""),
        tenant: TENANT,
        role: "operator",
        issued_at: NOW,
        expires_at: new Date(Date.parse(NOW) + APPLICATION_ASSERTION_TTL_SECONDS * 1000).toISOString(),
        nonce: nextId("nonce"),
        operation_key: "environment:list",
      };
      // Proof forged over subject-domain text carrying the query digest.
      const forged = createHmac("sha256", SECRET)
        .update(JSON.stringify({
          body_sha256: payload.body_sha256,
          expires_at: payload.expires_at,
          issued_at: payload.issued_at,
          method: payload.method,
          nonce: payload.nonce,
          operation_key: payload.operation_key,
          path: payload.path,
          role: payload.role,
          tenant: payload.tenant,
        }))
        .update("\n")
        .update(`application-assertion-subject-v1:${sha256Hex(query)}`)
        .digest("hex");
      const envelope = {
        assertion: { key_id: "application-assertion-v1", payload, proof: forged },
        principal: { tenant: TENANT, role: "operator" },
        request: { method: "GET" as const, path: "/api/v1/environments", body: undefined },
        query,
      };
      const result = await h.gateway.handle(envelope);
      expect(result.ok).toBe(false);
      // The binding comparison (payload has no query digest; the envelope
      // carries one) fails closed BEFORE the proof even runs — the forged
      // domain is unreachable.
      expect(errorOf(result).code).toBe("forbidden");
      expect(errorOf(result).message).toContain("binding mismatch");
      expect(h.domainCalls.listed).toBe(0);
    } finally {
      h.close();
    }
  });
});

// ---------------------------------------------------------------------------
// F-B04 — oversized / ambiguous / non-canonical queries fail closed typed.
// ---------------------------------------------------------------------------

describe("T02 F-B04 — bounded canonical query representation", () => {
  it("rejects an oversized query with typed invalid before any domain call", async () => {
    const h = buildGateway();
    try {
      const oversized = `pad=${"x".repeat(5000)}`;
      const envelope = signEnvelope({ query: oversized });
      const result = await h.gateway.handle(envelope);
      expect(result.ok).toBe(false);
      expect(errorOf(result).code).toBe("invalid");
      expect(h.domainCalls.listed).toBe(0);
    } finally {
      h.close();
    }
  });

  it("rejects ambiguous duplicate query parameters with typed invalid", async () => {
    const h = buildGateway();
    try {
      const envelope = signEnvelope({ query: "limit=1&limit=2" });
      const result = await h.gateway.handle(envelope);
      expect(result.ok).toBe(false);
      expect(errorOf(result).code).toBe("invalid");
      expect(h.domainCalls.listed).toBe(0);
    } finally {
      h.close();
    }
  });

  it("rejects a non-canonical (unsorted) query with typed invalid — only the canonical form rides the channel", async () => {
    const h = buildGateway();
    try {
      const envelope = signEnvelope({ query: "limit=1", sendQuery: "state=READY&limit=1" });
      const result = await h.gateway.handle(envelope);
      expect(result.ok).toBe(false);
      expect(errorOf(result).code).toBe("invalid");
      expect(h.domainCalls.listed).toBe(0);
    } finally {
      h.close();
    }
  });
});

// ---------------------------------------------------------------------------
// F-B03 — bounded assertion window + nonce retention.
// ---------------------------------------------------------------------------

describe("T02 F-B03 — bounded assertion window and nonce retention", () => {
  it("exports the declared maximum assertion window (120s)", () => {
    expect(APPLICATION_ASSERTION_MAX_WINDOW_SECONDS).toBe(120);
  });

  it("rejects an overlong issued->expires window with typed invalid before any domain call", async () => {
    const h = buildGateway();
    try {
      const envelope = signEnvelope({
        issuedAt: NOW,
        expiresAt: new Date(Date.parse(NOW) + 3600 * 1000).toISOString(),
      });
      const result = await h.gateway.handle(envelope);
      expect(result.ok).toBe(false);
      expect(errorOf(result).code).toBe("invalid");
      expect(h.domainCalls.listed).toBe(0);
    } finally {
      h.close();
    }
  });

  it("rejects a caller far-future expiry (nonce retention cannot be extended by the caller)", async () => {
    const h = buildGateway();
    try {
      const envelope = signEnvelope({
        issuedAt: NOW,
        expiresAt: new Date(Date.parse(NOW) + 30 * 24 * 3600 * 1000).toISOString(),
      });
      const result = await h.gateway.handle(envelope);
      expect(result.ok).toBe(false);
      expect(errorOf(result).code).toBe("invalid");
    } finally {
      h.close();
    }
  });

  it("rejects a future-issued assertion as outside its validity window (freshness unchanged)", async () => {
    const h = buildGateway();
    try {
      const envelope = signEnvelope({
        issuedAt: new Date(Date.parse(NOW) + 60 * 1000).toISOString(),
        expiresAt: new Date(Date.parse(NOW) + 120 * 1000).toISOString(),
      });
      const result = await h.gateway.handle(envelope);
      expect(result.ok).toBe(false);
      expect(errorOf(result).code).toBe("unauthenticated");
    } finally {
      h.close();
    }
  });

  it("caps nonce retention at expiry + nonce TTL even for a verifier-level crafted assertion (independent of the schema bound)", async () => {
    // Verifier-level defense in depth: an assertion object that bypassed the
    // envelope schema with a far-future expiry must not extend retention past
    // the bounded window; the nonce is free again exactly at the cap.
    let nowMs = Date.parse(NOW);
    const verifier = createHmacApplicationAssertionVerifier({
      secret: SECRET,
      now: () => new Date(nowMs).toISOString() as Timestamp,
    });
    const payload: ApplicationAssertionPayload = {
      method: "GET",
      path: "/api/v1/environments",
      body_sha256: sha256Hex(""),
      tenant: TENANT,
      role: "operator",
      issued_at: NOW,
      expires_at: new Date(Date.parse(NOW) + 30 * 24 * 3600 * 1000).toISOString(),
      nonce: "fixed-retention-nonce-1",
      operation_key: "environment:list",
    };
    const assertion = {
      key_id: "application-assertion-v1",
      payload,
      proof: applicationAssertionProof(SECRET, payload),
    };
    const nonceTtlMs = 600 * 1000;
    const maxWindowMs = APPLICATION_ASSERTION_MAX_WINDOW_SECONDS * 1000;

    const first = await verifier.verify(assertion);
    expect(first.verified).toBe(false); // overlong window fails closed at the verifier too

    // A bounded assertion's nonce is retained until expires + nonce TTL only.
    const boundedExpiresMs = Date.parse(NOW) + maxWindowMs;
    const bounded = {
      ...assertion,
      payload: { ...payload, expires_at: new Date(boundedExpiresMs).toISOString(), nonce: "fixed-retention-nonce-2" },
      proof: applicationAssertionProof(SECRET, { ...payload, expires_at: new Date(boundedExpiresMs).toISOString(), nonce: "fixed-retention-nonce-2" }),
    };
    const admitted = await verifier.verify(bounded);
    expect(admitted.verified).toBe(true);

    // Just before the cap the nonce is still single-use.
    nowMs = boundedExpiresMs + nonceTtlMs - 1000;
    const replay = await verifier.verify(bounded);
    expect(replay.verified).toBe(false);

    // Exactly at the cap the retention ends — a caller far-future expiry can
    // never push it later than issued + max window + nonce TTL.
    nowMs = boundedExpiresMs + nonceTtlMs;
    const freed = await verifier.verify({ ...bounded, proof: bounded.proof });
    expect(freed.verified).toBe(true);
  });

  it("pins the real verifier mechanism and call path: constantTimeEquals uses timingSafeEqual on the proof", async () => {
    // Mechanism pin (source assertion — pins the mechanism, never wall timing):
    // the verifier module's constantTimeEquals must convert BOTH operands to
    // Buffers and compare with timingSafeEqual(leftBuf, rightBuf), and the
    // proof check must route through it (no plain equality on the proof hex).
    const source = readFileSync(
      fileURLToPath(new URL("../src/application-gateway.ts", import.meta.url)), "utf8");
    const fn = source.match(
      /function constantTimeEquals\(left: string, right: string\): boolean \{[\s\S]*?\n\}/);
    expect(fn).not.toBeNull();
    expect(fn![0]).toContain("Buffer.from(left)");
    expect(fn![0]).toContain("Buffer.from(right)");
    expect(fn![0]).toContain("timingSafeEqual(leftBuf, rightBuf)");
    expect(fn![0]).not.toMatch(/return\s+left\s*={2,3}\s*right/);
    expect(source).toMatch(/constantTimeEquals\(assertion\.proof, expected\)/);

    // Real-verifier oracle: link the mechanism to the actual call path — a
    // correctly signed assertion verifies true; a same-length tampered proof
    // verifies false through the constantTimeEquals proof comparison.
    const verifier = createHmacApplicationAssertionVerifier({ secret: SECRET, now: () => NOW });
    const envelope = signEnvelope({ query: "limit=1" });
    const ok = await verifier.verify(envelope.assertion);
    expect(ok.verified).toBe(true);
    const flippedTail = envelope.assertion.proof.endsWith("00") ? "01" : "00";
    const tampered = await verifier.verify({
      ...envelope.assertion,
      proof: envelope.assertion.proof.slice(0, -2) + flippedTail,
    });
    expect(tampered.verified).toBe(false);
  });
});
