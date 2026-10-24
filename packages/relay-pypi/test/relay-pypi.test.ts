/**
 * T-007 PyPI / pip-compatible relay adapter tests — one block per oracle id in
 * the pinned Execution Pack (#175-comment-5974872544). All ports are fakes;
 * there is no real network access anywhere in this suite. pip/uv remain the
 * resolver/cache authority: the adapter only ever serves the exact selected
 * file from the exact configured authority.
 */
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import {
  reusableArtifactIdentityFingerprint,
  validateReusableArtifactIdentity,
} from "@ecf/contracts";

import {
  classifyPyPiRequest,
  createPyPiRequestHandler,
  handlePyPiRequest,
  normalizePep503,
  parseSdistFilename,
  parseWheelFilename,
  validateRelayPypiConfig,
  type OriginFetchRequest,
  type OriginFetchOutcome,
  type PyPiRawRequest,
  type RelayPypiConfig,
  type RelayPypiPorts,
  type SharedAdmissionRequest,
  type SharedLookupRequest,
} from "../src/index.ts";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

const PUBLIC_AUTH = {
  authority_id: "pypi-public",
  canonical_origin: "https://files.pythonhosted.example",
  authorization_class: "public",
  admission_scope: "shared_public",
} as const;

const PRIVATE_AUTH = {
  authority_id: "private-index",
  canonical_origin: "https://pypi.internal.example",
  authorization_class: "tenant_private",
  admission_scope: "tenant_private",
} as const;

function makeConfig(overrides: Partial<RelayPypiConfig> = {}): RelayPypiConfig {
  return { enabled: true, index_authorities: [PUBLIC_AUTH, PRIVATE_AUTH], ...overrides };
}

function makePorts(
  options: {
    originOutcome?: OriginFetchOutcome | ((request: OriginFetchRequest) => OriginFetchOutcome);
    sharedMissAlways?: boolean;
  } = {},
) {
  const shared = new Map<string, { body: Uint8Array; size_bytes: number }>();
  const lookupCalls: SharedLookupRequest[] = [];
  const admissionCalls: SharedAdmissionRequest[] = [];
  const originCalls: OriginFetchRequest[] = [];
  const ports: RelayPypiPorts = {
    shared: {
      async lookup(request) {
        lookupCalls.push(request);
        // Scope-keyed: tenant_private objects are only visible inside their
        // own tenant namespace (T007-PRIV-02).
        const key = `${request.sharing_scope}::${request.tenant_id ?? "-"}/${request.identity_fingerprint}`;
        const hit = options.sharedMissAlways === true ? undefined : shared.get(key);
        return hit != null
          ? { found: true, body: hit.body, size_bytes: hit.size_bytes }
          : { found: false, body: null, size_bytes: null };
      },
    },
    admission: {
      async admit(request) {
        admissionCalls.push(request);
        const key = `${request.sharing_scope}::${request.tenant_id ?? "-"}/${request.identity_fingerprint}`;
        shared.set(key, { body: request.body, size_bytes: request.size_bytes });
        return { admitted: true };
      },
    },
    origin: {
      async fetch(request) {
        originCalls.push(request);
        if (options.originOutcome == null) {
          return { kind: "response", status: 200, content_type: "application/octet-stream", body: null };
        }
        return typeof options.originOutcome === "function" ? options.originOutcome(request) : options.originOutcome;
      },
    },
  };
  return { ports, shared, lookupCalls, admissionCalls, originCalls };
}

const WHEEL_FILENAME = "numpy-1.26.4-cp312-cp312-manylinux1_x86_64.whl";
const WHEEL_PATH = `/packages/${WHEEL_FILENAME}`;
const WHEEL_BODY = encoder.encode("wheel-bytes-for-numpy-1.26.4");
const WHEEL_SHA = sha256Hex(WHEEL_BODY);

function fileRequest(overrides: Partial<PyPiRawRequest> = {}): PyPiRawRequest {
  return {
    method: "GET",
    url: WHEEL_PATH,
    headers: { accept: "application/octet-stream" },
    authority_id: PUBLIC_AUTH.authority_id,
    operation_id: "op-175-1",
    workload_id: "wl-175-1",
    tenant_id: null,
    locality: { node_id: "node-175", agent_incarnation_id: "inc-175" },
    integrity_evidence: { algorithm: "sha256", value: WHEEL_SHA, evidence_kind: "index_hash" },
    ...overrides,
  };
}

function originServes(body: Uint8Array, status = 200): OriginFetchOutcome {
  return { kind: "response", status, content_type: "application/octet-stream", body };
}

function makeHandler(config: RelayPypiConfig, ports: RelayPypiPorts) {
  return createPyPiRequestHandler({ config, shared: ports.shared, admission: ports.admission, origin: ports.origin });
}

function jsonError(body: Uint8Array | null): { error: string; detail?: string } {
  return JSON.parse(decoder.decode(body ?? new Uint8Array())) as { error: string; detail?: string };
}

// ---------------------------------------------------------------------------
// T007-SIMPLE-01
// ---------------------------------------------------------------------------

describe("T007-SIMPLE-01: Simple API passthrough preserves resolver semantics", () => {
  it("proxies project index requests verbatim with PEP 503 normalization, content negotiation and redirects preserved", async () => {
    const { ports, originCalls } = makePorts({
      originOutcome: (request) =>
        request.url.endsWith("/simple/flask-uploads/")
          ? { kind: "response", status: 301, content_type: "text/html", body: encoder.encode("redirect-body") }
          : { kind: "response", status: 200, content_type: "application/vnd.pypi.simple.v1+json", body: encoder.encode('{"files": [{"filename": "flask_uploads-0.1.tar.gz"}]}') },
    });
    const handler = makeHandler(makeConfig(), ports);

    // Non-normalized project path must be forwarded untouched (normalization
    // stays the server-side / PEP 503 concern; the relay never rewrites it).
    const indexResponse = await handler(fileRequest({
      method: "GET",
      url: "/simple/Flask-Uploads/",
      headers: { accept: "application/vnd.pypi.simple.v1+json, text/html;q=0.2" },
      integrity_evidence: null,
    }));
    expect(indexResponse.status).toBe(200);
    expect(indexResponse.content_type).toBe("application/vnd.pypi.simple.v1+json");
    expect(decoder.decode(indexResponse.body ?? new Uint8Array())).toContain("flask_uploads-0.1.tar.gz");
    expect(originCalls).toHaveLength(1);
    expect(originCalls[0]?.url).toBe("https://files.pythonhosted.example/simple/Flask-Uploads/");
    expect(originCalls[0]?.accept).toBe("application/vnd.pypi.simple.v1+json, text/html;q=0.2");

    // Redirect responses are preserved verbatim, never followed.
    const redirectResponse = await handler(fileRequest({
      url: "/simple/flask-uploads/",
      integrity_evidence: null,
    }));
    expect(redirectResponse.status).toBe(301);
    expect(redirectResponse.content_type).toBe("text/html");
  });

  it("normalizes project names per PEP 503 (not npm naming rules)", () => {
    expect(normalizePep503("Flask-Uploads")).toBe("flask-uploads");
    expect(normalizePep503("Flask_Uploads.Core")).toBe("flask-uploads-core");
    expect(normalizePep503("Zope--Interface___2")).toBe("zope-interface-2");
    expect(classifyPyPiRequest({ ...fileRequest(), method: "GET", url: "/simple/Distro.Name_X/" })?.kind).toBe("control");
    expect(
      classifyPyPiRequest({ ...fileRequest(), method: "GET", url: "/simple/Distro.Name_X/" }),
    ).toMatchObject({ normalized_project: "distro-name-x" });
  });

  it("parses wheel and sdist filenames for exact identity", () => {
    expect(parseWheelFilename(WHEEL_FILENAME)).toEqual({ dist: "numpy", version: "1.26.4" });
    expect(parseSdistFilename("mylib-2.1.tar.gz")).toEqual({ dist: "mylib", version: "2.1" });
    expect(parseWheelFilename("broken.whl")).toBeNull();
    expect(parseSdistFilename("noversion.tar.gz")).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// T007-SIMPLE-02
// ---------------------------------------------------------------------------

describe("T007-SIMPLE-02: Simple/index/metadata is mutable control information", () => {
  it("never admits or promotes index traffic to shared immutable content", async () => {
    const { ports, lookupCalls, admissionCalls } = makePorts({
      originOutcome: { kind: "response", status: 200, content_type: "application/vnd.pypi.simple.v1+json", body: encoder.encode("{}") },
    });
    const handler = makeHandler(makeConfig(), ports);
    const response = await handler(fileRequest({ url: "/simple/numpy/", integrity_evidence: null }));
    expect(response.status).toBe(200);
    expect(lookupCalls).toHaveLength(0);
    expect(admissionCalls).toHaveLength(0);
    const decision = await handlePyPiRequest(
      { ...fileRequest({ url: "/simple/numpy/", integrity_evidence: null }), headers: {} },
      makeConfig(),
      ports,
    );
    expect(decision.verdict).toBe("origin_only");
    expect(decision.reason_code).toBe("reuse_policy_not_eligible");
    const envelope = decision.events[0];
    expect(envelope?.artifact_body_bytes).toBeNull();
    expect(envelope?.metadata_control_bytes).toBeGreaterThan(0);
    expect(envelope?.event).toBe("reuse.origin_decision");
  });
});

// ---------------------------------------------------------------------------
// T007-ID-01
// ---------------------------------------------------------------------------

describe("T007-ID-01: trusted evidence builds a T-001 validated PyPI identity", () => {
  it("admits a wheel with canonical contracts fingerprint", async () => {
    const { ports, admissionCalls } = makePorts({ originOutcome: originServes(WHEEL_BODY) });
    const handler = makeHandler(makeConfig(), ports);
    const response = await handler(fileRequest());
    expect(response.status).toBe(200);
    expect(admissionCalls).toHaveLength(1);
    const admitted = admissionCalls[0];
    expect(admitted).toBeDefined();
    const validation = validateReusableArtifactIdentity(admitted?.identity);
    expect(validation.ok).toBe(true);
    expect(admitted?.identity.object_kind).toBe("pypi_wheel");
    expect(admitted?.identity.ecosystem).toBe("pypi");
    if (admitted == null || admitted.identity.object_kind !== "pypi_wheel") throw new Error("unreachable");
    const wheelProtocol = admitted.identity.protocol_identity;
    if (wheelProtocol.object_kind !== "pypi_wheel") throw new Error("unreachable");
    expect(wheelProtocol.project).toBe("numpy");
    expect(wheelProtocol.package_version).toBe("1.26.4");
    expect(wheelProtocol.distribution_filename).toBe(WHEEL_FILENAME);
    expect(admitted.identity.sharing_scope).toBe("shared_public");
    expect(admitted.identity.tenant_id).toBeNull();
    expect(admitted.identity_fingerprint).toBe(reusableArtifactIdentityFingerprint(admitted.identity));
  });

  it("admits an sdist identity for .tar.gz evidence", async () => {
    const sdistBody = encoder.encode("sdist-bytes-mylib-2.1");
    const { ports, admissionCalls } = makePorts({ originOutcome: originServes(sdistBody) });
    const handler = makeHandler(makeConfig(), ports);
    const response = await handler(fileRequest({
      url: "/packages/mylib-2.1.tar.gz",
      integrity_evidence: { algorithm: "sha256", value: sha256Hex(sdistBody), evidence_kind: "lock_integrity", project: "mylib" },
    }));
    expect(response.status).toBe(200);
    const admitted = admissionCalls[0];
    expect(admitted?.identity.object_kind).toBe("pypi_sdist");
    if (admitted == null || admitted.identity.object_kind !== "pypi_sdist") throw new Error("unreachable");
    const sdistProtocol = admitted.identity.protocol_identity;
    if (sdistProtocol.object_kind !== "pypi_sdist") throw new Error("unreachable");
    expect(sdistProtocol.project).toBe("mylib");
    expect(sdistProtocol.package_version).toBe("2.1");
    expect(admitted.identity.integrity.evidence_kind).toBe("verified_body_hash");
  });
});

// ---------------------------------------------------------------------------
// T007-ID-02
// ---------------------------------------------------------------------------

describe("T007-ID-02: file URL must belong to the configured index authority", () => {
  it("bounded-rejects cross-index evidence substitution before any fetch", async () => {
    const { ports, lookupCalls, admissionCalls, originCalls } = makePorts({ originOutcome: originServes(WHEEL_BODY) });
    const handler = makeHandler(makeConfig(), ports);
    const response = await handler(fileRequest({
      integrity_evidence: {
        algorithm: "sha256",
        value: WHEEL_SHA,
        evidence_kind: "index_hash",
        resolved_file_url: "https://evil.example/packages/numpy-1.26.4-cp312-cp312-manylinux1_x86_64.whl",
      },
    }));
    expect(response.status).toBe(409);
    expect(jsonError(response.body).error).toBe("unsafe_source");
    expect(lookupCalls).toHaveLength(0);
    expect(originCalls).toHaveLength(0);
    expect(admissionCalls).toHaveLength(0);
  });

  it("rejects a file request for an unmanaged authority (fail closed, no proxy)", async () => {
    const { ports, originCalls } = makePorts({ originOutcome: originServes(WHEEL_BODY) });
    const handler = makeHandler(makeConfig(), ports);
    const response = await handler(fileRequest({ authority_id: "not-configured" }));
    expect(response.status).toBe(403);
    expect(jsonError(response.body).error).toBe("unsafe_source");
    expect(originCalls).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// T007-HASH-01
// ---------------------------------------------------------------------------

describe("T007-HASH-01: body hash mismatch is rejected before serve/admission", () => {
  it("rejects origin bytes that do not match the trusted evidence hash", async () => {
    const wrong = encoder.encode("tampered-wheel-bytes");
    expect(sha256Hex(wrong)).not.toBe(WHEEL_SHA);
    const { ports, admissionCalls } = makePorts({ originOutcome: originServes(wrong) });
    const handler = makeHandler(makeConfig(), ports);
    const response = await handler(fileRequest());
    expect(response.status).toBe(409);
    expect(jsonError(response.body).error).toBe("integrity_mismatch");
    expect(admissionCalls).toHaveLength(0);
    const decision = await handlePyPiRequest({ ...fileRequest(), headers: {} }, makeConfig(), ports);
    expect(decision.verdict).toBe("reject");
    expect(decision.reason_code).toBe("integrity_mismatch");
    expect(decision.events.some((e) => e.event === "reuse.integrity_reject")).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// T007-HASH-02
// ---------------------------------------------------------------------------

describe("T007-HASH-02: unsafe-no-hash content may proxy but is never promoted", () => {
  it("proxies without evidence, skipping shared lookup and admission entirely", async () => {
    const { ports, lookupCalls, admissionCalls, originCalls } = makePorts({ originOutcome: originServes(WHEEL_BODY) });
    const handler = makeHandler(makeConfig(), ports);
    const response = await handler(fileRequest({ integrity_evidence: null }));
    expect(response.status).toBe(200);
    expect(decoder.decode(response.body ?? new Uint8Array())).toBe("wheel-bytes-for-numpy-1.26.4");
    expect(lookupCalls).toHaveLength(0);
    expect(admissionCalls).toHaveLength(0);
    expect(originCalls).toHaveLength(1);
    expect(originCalls[0]?.url).toBe(`https://files.pythonhosted.example${WHEEL_PATH}`);
    const decision = await handlePyPiRequest({ ...fileRequest({ integrity_evidence: null }), headers: {} }, makeConfig(), ports);
    expect(decision.verdict).toBe("origin_only");
    expect(decision.reason_code).toBe("no_safe_shared_source");
    expect(decision.events[0]?.identity_fingerprint).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// T007-PRIV-01
// ---------------------------------------------------------------------------

describe("T007-PRIV-01: private index auth failure is truthful with no fallback", () => {
  it("relays the upstream 401 verbatim and never falls back to another index", async () => {
    const { ports, originCalls, admissionCalls } = makePorts({
      originOutcome: { kind: "response", status: 401, content_type: "text/plain", body: encoder.encode("authentication required") },
    });
    const handler = makeHandler(makeConfig(), ports);
    const response = await handler(fileRequest({
      authority_id: PRIVATE_AUTH.authority_id,
      tenant_id: "tenant-a",
      url: "/packages/mypriv-1.0.0-py3-none-any.whl",
      integrity_evidence: { algorithm: "sha256", value: WHEEL_SHA, evidence_kind: "lock_integrity" },
    }));
    expect(response.status).toBe(401);
    expect(response.content_type).toBe("text/plain");
    expect(decoder.decode(response.body ?? new Uint8Array())).toBe("authentication required");
    expect(originCalls).toHaveLength(1);
    expect(originCalls[0]?.url).toBe("https://pypi.internal.example/packages/mypriv-1.0.0-py3-none-any.whl");
    expect(admissionCalls).toHaveLength(0);
    const decision = await handlePyPiRequest({
      ...fileRequest({
        authority_id: PRIVATE_AUTH.authority_id,
        tenant_id: "tenant-a",
        url: "/packages/mypriv-1.0.0-py3-none-any.whl",
        integrity_evidence: { algorithm: "sha256", value: WHEEL_SHA, evidence_kind: "lock_integrity" },
      }),
      headers: {},
    }, makeConfig(), ports);
    expect(decision.verdict).toBe("failure");
    expect(decision.reason_code).toBe("auth_failure");
    expect(decision.events.some((e) => e.event === "reuse.auth_reject")).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// T007-PRIV-02
// ---------------------------------------------------------------------------

describe("T007-PRIV-02: tenant-private admission is bound to the tenant namespace", () => {
  it("never serves tenant A's admitted object to tenant B", async () => {
    const privateBody = encoder.encode("private-wheel-bytes");
    const { ports, lookupCalls, admissionCalls, originCalls } = makePorts({ originOutcome: originServes(privateBody) });
    const handler = makeHandler(makeConfig(), ports);
    const request = (tenant: string): PyPiRawRequest => fileRequest({
      authority_id: PRIVATE_AUTH.authority_id,
      tenant_id: tenant,
      url: "/packages/mypriv-1.0.0-py3-none-any.whl",
      integrity_evidence: { algorithm: "sha256", value: sha256Hex(privateBody), evidence_kind: "lock_integrity" },
    });

    const first = await handler(request("tenant-a"));
    expect(first.status).toBe(200);
    expect(originCalls).toHaveLength(1);
    expect(admissionCalls).toHaveLength(1);
    expect(admissionCalls[0]?.sharing_scope).toBe("tenant_private");
    expect(admissionCalls[0]?.tenant_id).toBe("tenant-a");

    // Tenant B hits the same file: scope-keyed lookup misses, origin serves.
    const second = await handler(request("tenant-b"));
    expect(second.status).toBe(200);
    expect(decoder.decode(second.body ?? new Uint8Array())).toBe("private-wheel-bytes");
    expect(originCalls).toHaveLength(2);
    expect(admissionCalls).toHaveLength(2);
    expect(admissionCalls[1]?.tenant_id).toBe("tenant-b");

    const tenantALookups = lookupCalls.filter((l) => l.tenant_id === "tenant-a");
    const tenantBLookups = lookupCalls.filter((l) => l.tenant_id === "tenant-b");
    expect(tenantALookups.length).toBeGreaterThanOrEqual(1);
    expect(tenantBLookups.length).toBeGreaterThanOrEqual(1);
    expect(tenantALookups.every((l) => l.sharing_scope === "tenant_private")).toBe(true);
    expect(tenantBLookups.every((l) => l.sharing_scope === "tenant_private")).toBe(true);
  });

  it("skips the shared path for tenant_private authorities without a tenant binding", async () => {
    const { ports, lookupCalls, admissionCalls } = makePorts({ originOutcome: originServes(WHEEL_BODY) });
    const handler = makeHandler(makeConfig(), ports);
    const response = await handler(fileRequest({
      authority_id: PRIVATE_AUTH.authority_id,
      tenant_id: null,
      integrity_evidence: { algorithm: "sha256", value: WHEEL_SHA, evidence_kind: "lock_integrity" },
    }));
    expect(response.status).toBe(200);
    expect(lookupCalls).toHaveLength(0);
    expect(admissionCalls).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// T007-PRIV-03
// ---------------------------------------------------------------------------

describe("T007-PRIV-03: credentials never enter keys, metadata or telemetry", () => {
  it("keeps auth headers and secrets out of decisions, events and responses", async () => {
    const secret = "Bearer sk-super-secret-token-175";
    const { ports, admissionCalls, originCalls } = makePorts({ originOutcome: originServes(WHEEL_BODY) });
    const handler = makeHandler(makeConfig(), ports);
    const response = await handler(fileRequest({ headers: { authorization: secret, "x-api-key": "internal-secret-175" } }));
    expect(response.status).toBe(200);

    const decision = await handlePyPiRequest(
      { ...fileRequest({ headers: { authorization: secret, cookie: "session=secret-175" } }), headers: {} },
      makeConfig(),
      ports,
    );
    const serialized = JSON.stringify({ decision, response, admissionCalls, originCalls });
    expect(serialized).not.toContain("sk-super-secret-token-175");
    expect(serialized).not.toContain("internal-secret-175");
    expect(serialized).not.toContain("session=secret-175");
    expect(serialized).not.toContain("secret");
    expect(JSON.stringify(decision.events)).not.toContain("secret");

    // Config-level: userinfo credentials in canonical origins fail validation.
    const bad = validateRelayPypiConfig({
      enabled: true,
      index_authorities: [{ ...PUBLIC_AUTH, canonical_origin: "https://user:pass@files.pythonhosted.example" }],
    });
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.reason).toContain("userinfo");
  });
});

// ---------------------------------------------------------------------------
// T007-COLD-01
// ---------------------------------------------------------------------------

describe("T007-COLD-01: cold worker shared hits are re-verified before valid", () => {
  it("serves verified shared bytes without touching the origin", async () => {
    const { ports, originCalls } = makePorts({ originOutcome: originServes(WHEEL_BODY) });
    const handler = makeHandler(makeConfig(), ports);
    // Prime the shared store through admission.
    const first = await handler(fileRequest());
    expect(first.status).toBe(200);
    expect(originCalls).toHaveLength(1);
    // Cold worker with native pip/uv cache miss: shared hit verified against
    // the expected hash, origin never contacted again.
    const second = await handler(fileRequest({ operation_id: "op-175-2" }));
    expect(second.status).toBe(200);
    expect(second.body).toEqual(WHEEL_BODY);
    expect(second.content_type).toBe("application/octet-stream");
    expect(originCalls).toHaveLength(1);
    const decision = await handlePyPiRequest({ ...fileRequest({ operation_id: "op-175-3" }), headers: {} }, makeConfig(), ports);
    expect(decision.verdict).toBe("shared_lookup_hit");
    expect(decision.path).toBe("shared");
    expect(decision.events.some((e) => e.event === "reuse.shared_serve" && e.shared_bytes_served === WHEEL_BODY.byteLength)).toBe(true);
  });

  it("rejects corrupted shared bytes instead of serving or refetching them", async () => {
    const corrupt = encoder.encode("corrupted-shared-bytes");
    // Prime a clean admission to learn the canonical fingerprint key.
    const primed = makePorts({ originOutcome: originServes(WHEEL_BODY) });
    const primedHandler = makeHandler(makeConfig(), primed.ports);
    expect((await primedHandler(fileRequest())).status).toBe(200);
    const fingerprint = primed.admissionCalls[0]?.identity_fingerprint;
    expect(fingerprint).toBeDefined();

    // Corrupt shared hit → integrity reject; origin never consulted, nothing admitted.
    const corruptPorts = makePorts({ originOutcome: originServes(WHEEL_BODY) });
    corruptPorts.shared.set(`shared_public::-/${fingerprint}`, { body: corrupt, size_bytes: corrupt.byteLength });
    const corruptHandler = makeHandler(makeConfig(), corruptPorts.ports);
    const served = await corruptHandler(fileRequest({ operation_id: "op-175-4" }));
    expect(served.status).toBe(409);
    expect(jsonError(served.body).error).toBe("integrity_mismatch");
    expect(corruptPorts.originCalls).toHaveLength(0);
    expect(corruptPorts.admissionCalls).toHaveLength(0);
    const decision = await handlePyPiRequest({ ...fileRequest(), headers: {} }, makeConfig(), corruptPorts.ports);
    expect(decision.verdict).toBe("reject");
    expect(decision.reason_code).toBe("integrity_mismatch");
  });
});

// ---------------------------------------------------------------------------
// T007-COLD-02
// ---------------------------------------------------------------------------

describe("T007-COLD-02: native cache first; the adapter is a network-side source only", () => {
  it("keeps no worker-local store: identical requests re-fetch origin on shared miss", async () => {
    const { ports, originCalls } = makePorts({ originOutcome: originServes(WHEEL_BODY), sharedMissAlways: true });
    const handler = makeHandler(makeConfig(), ports);
    const first = await handler(fileRequest({ operation_id: "op-175-1" }));
    const second = await handler(fileRequest({ operation_id: "op-175-2" }));
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(originCalls).toHaveLength(2);
    expect(new Set(originCalls.map((c) => c.url))).toEqual(new Set([`https://files.pythonhosted.example${WHEEL_PATH}`]));
  });
});

// ---------------------------------------------------------------------------
// T007-MISS-01
// ---------------------------------------------------------------------------

describe("T007-MISS-01: shared miss fetches the exact file, verifies, admits", () => {
  it("fetches only the selected file from the authoritative origin and admits atomically", async () => {
    const { ports, originCalls, admissionCalls } = makePorts({ originOutcome: originServes(WHEEL_BODY) });
    const handler = makeHandler(makeConfig(), ports);
    const response = await handler(fileRequest());
    expect(response.status).toBe(200);
    expect(originCalls).toHaveLength(1);
    expect(originCalls[0]?.url).toBe(`https://files.pythonhosted.example${WHEEL_PATH}`);
    expect(admissionCalls).toHaveLength(1);
    const admitted = admissionCalls[0];
    expect(decoder.decode(admitted?.body ?? new Uint8Array())).toBe("wheel-bytes-for-numpy-1.26.4");
    expect(admitted?.size_bytes).toBe(WHEEL_BODY.byteLength);
    const decision = await handlePyPiRequest({ ...fileRequest(), headers: {} }, makeConfig(), { shared: alwaysMiss(ports), admission: ports.admission, origin: ports.origin });
    expect(decision.events.map((e) => e.event)).toEqual(["reuse.shared_lookup", "reuse.origin_fetch", "reuse.admission"]);
    expect(decision.admission_fingerprint).toBe(admitted?.identity_fingerprint);
  });
});

function alwaysMiss(ports: RelayPypiPorts): RelayPypiPorts["shared"] {
  return {
    async lookup() {
      void ports;
      return { found: false, body: null, size_bytes: null };
    },
  };
}

// ---------------------------------------------------------------------------
// T007-MISS-02
// ---------------------------------------------------------------------------

describe("T007-MISS-02: origin denied/unavailable with no safe shared object is a bounded failure", () => {
  it("fails with origin_denied and no substitute file, version or source", async () => {
    const { ports, originCalls, admissionCalls } = makePorts({ originOutcome: { kind: "denied" } });
    const handler = makeHandler(makeConfig(), ports);
    const response = await handler(fileRequest());
    expect(response.status).toBe(502);
    expect(jsonError(response.body).error).toBe("origin_denied");
    expect(response.body?.byteLength).toBeLessThan(200);
    expect(originCalls).toHaveLength(1);
    expect(admissionCalls).toHaveLength(0);
  });

  it("fails with origin_unavailable when the authoritative origin cannot be reached", async () => {
    const { ports, originCalls, admissionCalls } = makePorts({ originOutcome: { kind: "unavailable" } });
    const handler = makeHandler(makeConfig(), ports);
    const response = await handler(fileRequest());
    expect(response.status).toBe(504);
    expect(jsonError(response.body).error).toBe("origin_unavailable");
    expect(originCalls).toHaveLength(1);
    expect(admissionCalls).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// T007-CONFIG-01
// ---------------------------------------------------------------------------

describe("T007-CONFIG-01: strict operation-scoped config; disabled is v0.4 passthrough", () => {
  it("validates configuration strictly and fails closed", () => {
    expect(validateRelayPypiConfig(null).ok).toBe(false);
    expect(validateRelayPypiConfig({ enabled: true, index_authorities: [], extra: 1 }).ok).toBe(false);
    expect(validateRelayPypiConfig({ enabled: "yes", index_authorities: [] }).ok).toBe(false);
    expect(
      validateRelayPypiConfig({
        enabled: true,
        index_authorities: [{ ...PUBLIC_AUTH, authority_id: "bad id!" }],
      }).ok,
    ).toBe(false);
    expect(
      validateRelayPypiConfig({
        enabled: true,
        index_authorities: [
          PUBLIC_AUTH,
          { ...PUBLIC_AUTH },
        ],
      }).ok,
    ).toBe(false);
    expect(
      validateRelayPypiConfig({
        enabled: true,
        index_authorities: [
          { ...PRIVATE_AUTH, admission_scope: "shared_public" },
        ],
      }).ok,
    ).toBe(false);
    expect(
      validateRelayPypiConfig({
        enabled: true,
        index_authorities: [{ ...PUBLIC_AUTH, canonical_origin: "https://files.example/query?token=x" }],
      }).ok,
    ).toBe(false);
    const good = validateRelayPypiConfig({ enabled: true, index_authorities: [PUBLIC_AUTH, PRIVATE_AUTH] });
    expect(good.ok).toBe(true);
  });

  it("disabled relay is v0.4-equivalent passthrough with no reuse behavior", async () => {
    const { ports, lookupCalls, admissionCalls, originCalls } = makePorts({
      originOutcome: (request) =>
        request.url.includes("/simple/")
          ? { kind: "response", status: 200, content_type: "application/vnd.pypi.simple.v1+json", body: encoder.encode("{}") }
          : originServes(WHEEL_BODY),
    });
    const handler = makeHandler(makeConfig({ enabled: false }), ports);
    const indexResponse = await handler(fileRequest({ url: "/simple/numpy/", integrity_evidence: null }));
    expect(indexResponse.status).toBe(200);
    expect(indexResponse.content_type).toBe("application/vnd.pypi.simple.v1+json");
    const fileResponse = await handler(fileRequest({ operation_id: "op-175-9" }));
    expect(fileResponse.status).toBe(200);
    expect(decoder.decode(fileResponse.body ?? new Uint8Array())).toBe("wheel-bytes-for-numpy-1.26.4");
    expect(lookupCalls).toHaveLength(0);
    expect(admissionCalls).toHaveLength(0);
    expect(originCalls).toHaveLength(2);
    const decision = await handlePyPiRequest({ ...fileRequest(), headers: {} }, makeConfig({ enabled: false }), ports);
    expect(decision.verdict).toBe("bypass");
    expect(decision.reason_code).toBe("reuse_disabled");
    expect(decision.events[0]?.event).toBe("reuse.bypass");
  });
});

// ---------------------------------------------------------------------------
// T007-NPM-01
// ---------------------------------------------------------------------------

describe("T007-NPM-01: no npm assumptions or imports", () => {
  it("imports nothing from any npm relay package and builds only pypi identities", async () => {
    const srcDir = fileURLToPath(new URL("../src", import.meta.url));
    const files = readdirSync(srcDir).filter((f) => f.endsWith(".ts"));
    expect(files.length).toBeGreaterThanOrEqual(2);
    for (const file of files) {
      const source = readFileSync(`${srcDir}/${file}`, "utf8");
      const specifiers = [...source.matchAll(/(?:from|import)\s+["']([^"']+)["']/g)].map((m) => m[1] ?? "");
      for (const specifier of specifiers) {
        expect(specifier).not.toMatch(/npm/i);
        expect(specifier).not.toMatch(/^@ecf\/relay-/);
      }
    }
    // Identities are exclusively PyPI: PEP 503 normalization, pypi_* kinds.
    const { ports, admissionCalls } = makePorts({ originOutcome: originServes(WHEEL_BODY) });
    const handler = makeHandler(makeConfig(), ports);
    await handler(fileRequest());
    const identity = admissionCalls[0]?.identity;
    expect(identity).toBeDefined();
    expect(identity?.ecosystem).toBe("pypi");
    expect(["pypi_wheel", "pypi_sdist"]).toContain(identity?.object_kind);
    if (identity?.object_kind === "pypi_wheel") {
      const protocol = identity.protocol_identity;
      if (protocol.object_kind !== "pypi_wheel") throw new Error("unreachable");
      // npm naming keeps underscores/dist-tags; PEP 503 normalizes them away.
      expect(protocol.project).not.toMatch(/[__.]/);
    }
  });
});

// ---------------------------------------------------------------------------
// Review-findings regression blocks (#175 reviewer zcode-glm53-rev-t007):
// bounded outage/HEAD/method semantics. Happy paths above are unchanged.
// ---------------------------------------------------------------------------

describe("T007-OUTAGE-BOUND-01: shared/origin outages degrade bounded, never unhandled", () => {
  it("throwing SharedLookupPort => bounded origin degradation, request still served", async () => {
    const { ports, admissionCalls, originCalls } = makePorts({ originOutcome: originServes(WHEEL_BODY) });
    const outage: RelayPypiPorts = {
      shared: {
        async lookup() {
          throw new Error("shared store outage");
        },
      },
      admission: ports.admission,
      origin: ports.origin,
    };
    const handler = makeHandler(makeConfig(), outage);
    const response = await handler(fileRequest());
    expect(response.status).toBe(200);
    expect(decoder.decode(response.body ?? new Uint8Array())).toBe("wheel-bytes-for-numpy-1.26.4");
    expect(originCalls).toHaveLength(1);
    // F-E04 corrected contract: an exception is not a healthy cached result —
    // the degraded episode must never admit into the store.
    expect(admissionCalls).toHaveLength(0);
    const decision = await handlePyPiRequest({ ...fileRequest(), headers: {} }, makeConfig(), outage);
    expect(decision.events[0]).toMatchObject({
      event: "reuse.shared_lookup",
      verdict: "shared_lookup_miss",
      reason_code: "shared_object_unavailable",
    });
  });

  it("structured unavailable outcome => same degradation to origin without throwing", async () => {
    const { ports, admissionCalls, originCalls } = makePorts({ originOutcome: originServes(WHEEL_BODY) });
    const degraded: RelayPypiPorts = {
      ...ports,
      shared: {
        async lookup() {
          return { found: false, body: null, size_bytes: null, unavailable: true };
        },
      },
    };
    const handler = makeHandler(makeConfig(), degraded);
    const response = await handler(fileRequest());
    expect(response.status).toBe(200);
    expect(originCalls).toHaveLength(1);
    expect(admissionCalls).toHaveLength(0);
    const decision = await handlePyPiRequest({ ...fileRequest(), headers: {} }, makeConfig(), degraded);
    expect(decision.events[0]?.event).toBe("reuse.shared_lookup");
    expect(decision.events[0]?.reason_code).toBe("shared_object_unavailable");
  });

  it("degraded episode + corrupted origin bytes => integrity refusal, nothing served or admitted", async () => {
    const corrupt = encoder.encode("corrupted-fallback-bytes");
    const { ports, admissionCalls, lookupCalls } = makePorts({ originOutcome: originServes(corrupt) });
    const outage: RelayPypiPorts = {
      shared: {
        async lookup() {
          throw new Error("shared store outage");
        },
      },
      admission: ports.admission,
      origin: ports.origin,
    };
    const handler = makeHandler(makeConfig(), outage);
    const response = await handler(fileRequest());
    expect(response.status).toBe(409);
    expect(jsonError(response.body).error).toBe("integrity_mismatch");
    expect(admissionCalls).toHaveLength(0);
    expect(lookupCalls).toHaveLength(0);
  });

  it("throwing OriginFetchPort => truthful origin_unavailable failure response", async () => {
    const { ports } = makePorts({});
    const originOutage: RelayPypiPorts = {
      shared: ports.shared,
      admission: ports.admission,
      origin: {
        async fetch() {
          throw new Error("socket failure");
        },
      },
    };
    const handler = makeHandler(makeConfig(), originOutage);
    const response = await handler(fileRequest());
    expect(response.status).toBe(504);
    expect(jsonError(response.body).error).toBe("origin_unavailable");
    const decision = await handlePyPiRequest({ ...fileRequest(), headers: {} }, makeConfig(), originOutage);
    expect(decision.verdict).toBe("failure");
    expect(decision.reason_code).toBe("origin_unavailable");
  });

  it("shared outage plus unavailable origin => bounded truthful failure, no substitute", async () => {
    const { ports, admissionCalls } = makePorts({ originOutcome: { kind: "unavailable" } });
    const doubleOutage: RelayPypiPorts = {
      shared: {
        async lookup() {
          throw new Error("shared store outage");
        },
      },
      admission: ports.admission,
      origin: ports.origin,
    };
    const handler = makeHandler(makeConfig(), doubleOutage);
    const response = await handler(fileRequest());
    expect(response.status).toBe(504);
    expect(jsonError(response.body).error).toBe("origin_unavailable");
    expect(admissionCalls).toHaveLength(0);
  });
});

describe("T007-ADMIT-OUTAGE-01: admission failure never fails a verified serve", () => {
  it("throwing admission => verified bytes still served + bounded degraded accounting", async () => {
    const { ports, originCalls } = makePorts({ originOutcome: originServes(WHEEL_BODY) });
    const admitOutage: RelayPypiPorts = {
      shared: ports.shared,
      admission: {
        async admit() {
          throw new Error("shared admission outage");
        },
      },
      origin: ports.origin,
    };
    const handler = makeHandler(makeConfig(), admitOutage);
    const response = await handler(fileRequest());
    expect(response.status).toBe(200);
    expect(decoder.decode(response.body ?? new Uint8Array())).toBe("wheel-bytes-for-numpy-1.26.4");
    const decision = await handlePyPiRequest(
      { ...fileRequest(), headers: {} },
      makeConfig(),
      { ...admitOutage, shared: alwaysMiss(ports) },
    );
    expect(decision.verdict).toBe("origin_only");
    const admissionEvent = decision.events.find((e) => e.event === "reuse.admission");
    expect(admissionEvent).toBeDefined();
    expect(admissionEvent?.verdict).toBe("bypass");
    expect(admissionEvent?.reason_code).toBe("shared_object_unavailable");
    expect(originCalls).toHaveLength(2); // handler run + decision re-run
  });

  it("refusing admission => same bounded degradation, serve still succeeds", async () => {
    const { ports } = makePorts({ originOutcome: originServes(WHEEL_BODY) });
    const refusing: RelayPypiPorts = {
      shared: ports.shared,
      admission: {
        async admit() {
          return { admitted: false };
        },
      },
      origin: ports.origin,
    };
    const handler = makeHandler(makeConfig(), refusing);
    const response = await handler(fileRequest());
    expect(response.status).toBe(200);
    expect(decoder.decode(response.body ?? new Uint8Array())).toBe("wheel-bytes-for-numpy-1.26.4");
    const decision = await handlePyPiRequest(
      { ...fileRequest(), headers: {} },
      makeConfig(),
      { ...refusing, shared: alwaysMiss(ports) },
    );
    expect(decision.events.find((e) => e.event === "reuse.admission")?.reason_code).toBe("shared_object_unavailable");
  });
});

describe("T007-HEAD-01: HEAD file requests are control passthrough without bodies", () => {
  it("HEAD file => no body, no lookup, no admission; control passthrough preserved", async () => {
    const { ports, originCalls, lookupCalls, admissionCalls } = makePorts({ originOutcome: originServes(WHEEL_BODY) });
    const handler = makeHandler(makeConfig(), ports);
    const response = await handler(fileRequest({ method: "HEAD" }));
    expect(response.status).toBe(200);
    expect(response.body).toBeNull();
    expect(lookupCalls).toHaveLength(0);
    expect(admissionCalls).toHaveLength(0);
    expect(originCalls).toHaveLength(1);
    expect(originCalls[0]?.method).toBe("HEAD");

    const indexResponse = await handler(
      fileRequest({ method: "HEAD", url: "/simple/numpy/", integrity_evidence: null, operation_id: "op-175-h2" }),
    );
    expect(indexResponse.status).toBe(200);
    expect(indexResponse.body).toBeNull();
    expect(admissionCalls).toHaveLength(0);
  });
});

describe("T007-METHOD-01: non-GET/HEAD methods get a bounded 405, never a silent GET rewrite", () => {
  it("POST/DELETE => 405 without any origin fetch or reuse behavior", async () => {
    const { ports, originCalls, lookupCalls, admissionCalls } = makePorts({ originOutcome: originServes(WHEEL_BODY) });
    const handler = makeHandler(makeConfig(), ports);
    const postIndex = await handler(fileRequest({ method: "POST", url: "/simple/numpy/", integrity_evidence: null }));
    expect(postIndex.status).toBe(405);
    expect(jsonError(postIndex.body).error).toBe("method_not_allowed");
    const deleteFile = await handler(fileRequest({ method: "DELETE" }));
    expect(deleteFile.status).toBe(405);
    expect(jsonError(deleteFile.body).error).toBe("method_not_allowed");
    expect(originCalls).toHaveLength(0);
    expect(lookupCalls).toHaveLength(0);
    expect(admissionCalls).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// F-E04: degraded shared-store episodes and path/tenant boundaries
// ---------------------------------------------------------------------------

describe("T007-TENANT-02: shared lookups carry the identity's tenant binding (F-E04 alignment)", () => {
  it("a tenant-bound request against a shared_public authority looks up under the shared scope, not the raw request tenant", async () => {
    const { ports, lookupCalls, admissionCalls } = makePorts({ originOutcome: originServes(WHEEL_BODY) });
    const handler = makeHandler(makeConfig(), ports);
    const first = await handler(fileRequest({ tenant_id: "tenant-a" }));
    expect(first.status).toBe(200);
    // Identity was validated with tenant null (shared_public): the lookup must
    // query exactly that binding, or admitted shared objects are unfindable.
    expect(lookupCalls[0]?.sharing_scope).toBe("shared_public");
    expect(lookupCalls[0]?.tenant_id).toBeNull();
    expect(admissionCalls[0]?.tenant_id).toBeNull();

    // Primed shared hit must be found by a DIFFERENT tenant too (shared is shared).
    const second = await makeHandler(makeConfig(), ports)(
      fileRequest({ tenant_id: "tenant-b", operation_id: "op-tenant-b" }),
    );
    expect(second.status).toBe(200);
    expect(lookupCalls[1]?.tenant_id).toBeNull();
  });
});

describe("T007-PATH-01: ambiguous encoded/literal traversal paths are refused (F-E04)", () => {
  const traversal: string[] = [
    "/packages/..%2f..%2fetc%2fpasswd.whl",
    "/packages/%2e%2e/numpy-1.26.4-cp312-cp312-manylinux1_x86_64.whl",
    "/packages/%252e%252e/x.whl".replace("%252e%252e", "%2e%2e%2f"), // decodes to "../"
    "/packages/a%5cb-1.0.0-py3-none-any.whl", // backslash separator smuggling
    "/packages/numpy-1.26.4-cp312-cp312-manylinux1_x86_64.whl%00",
    "/packages/seg%2f..%2f..%2fetc.whl",
  ];

  it("file requests with traversal-shaped paths fail closed before any fetch or reuse", async () => {
    for (const url of traversal) {
      const { ports, originCalls, lookupCalls, admissionCalls } = makePorts({ originOutcome: originServes(WHEEL_BODY) });
      const handler = makeHandler(makeConfig(), ports);
      const response = await handler(fileRequest({ url, operation_id: `op-path-${url}` }));
      expect(response.status, url).toBe(400);
      expect(jsonError(response.body).error, url).toBe("unsafe_source");
      expect(originCalls, url).toHaveLength(0);
      expect(lookupCalls, url).toHaveLength(0);
      expect(admissionCalls, url).toHaveLength(0);
    }
  });

  it("control (Simple API) traffic with traversal-shaped paths is refused too", async () => {
    const { ports, originCalls } = makePorts({ originOutcome: originServes(WHEEL_BODY) });
    const handler = makeHandler(makeConfig(), ports);
    const response = await handler(fileRequest({ url: "/simple/%2e%2e%2fetc/", integrity_evidence: null }));
    expect(response.status).toBe(400);
    expect(jsonError(response.body).error).toBe("unsafe_source");
    expect(originCalls).toHaveLength(0);
  });

  it("traversal is refused even when the reuse feature is disabled (fail-closed passthrough)", async () => {
    const { ports, originCalls } = makePorts({ originOutcome: originServes(WHEEL_BODY) });
    const handler = makeHandler(makeConfig({ enabled: false }), ports);
    const response = await handler(fileRequest({ url: "/packages/..%2f..%2fetc.whl", integrity_evidence: null }));
    expect(response.status).toBe(400);
    expect(jsonError(response.body).error).toBe("unsafe_source");
    expect(originCalls).toHaveLength(0);
  });

  it("legitimate package paths stay proxyable (no false positive)", async () => {
    const { ports, originCalls } = makePorts({ originOutcome: originServes(WHEEL_BODY) });
    const handler = makeHandler(makeConfig(), ports);
    const response = await handler(fileRequest());
    expect(response.status).toBe(200);
    expect(originCalls[0]?.url).toBe(`https://files.pythonhosted.example${WHEEL_PATH}`);
  });
});
