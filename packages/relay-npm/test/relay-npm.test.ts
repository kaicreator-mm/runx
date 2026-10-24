/**
 * T-006 npm-compatible relay adapter — deterministic oracle set (Execution Pack
 * #174-comment-5974869973). All ports are injected fakes; no real network.
 * Oracle ids: T006-META-01, T006-META-02, T006-ID-01, T006-ID-02, T006-SRI-01,
 * T006-SRI-02, T006-PRIV-01, T006-PRIV-02, T006-PRIV-03, T006-COLD-01,
 * T006-COLD-02, T006-MISS-01, T006-MISS-02, T006-CONFIG-01, T006-ISOL-01,
 * plus repair oracles T006-OUTAGE-BOUND-01, T006-HEAD-01, T006-AUTH-HEADER-01,
 * T006-ADMIT-OUTCOME-01 (Fresh Independent Review findings 1-4).
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  RESOURCE_REUSE_CONTRACT_VERSION,
  reusableArtifactIdentityFingerprint,
  validateReusableArtifactIdentity,
  type ReuseSharingScope,
} from "@ecf/contracts";
import { parseRelayNpmConfig, type RelayNpmConfig } from "../src/config.ts";
import {
  createNpmRelayHttpHandler,
  handleNpmRequest,
  type NpmRequestContext,
  type NpmRelayPorts,
  type NpmRelayResult,
  type NpmTarballEvidence,
  type NativeStoreHintPort,
  type NativeStorePresence,
  type OriginFetchOutcome,
  type OriginFetchPort,
  type SharedAdmissionPort,
  type SharedLookupPort,
} from "../src/index.ts";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const TARBALL_BODY = new TextEncoder().encode("left-pad-1.2.3-tarball-bytes");
const CORRUPT_BODY = new TextEncoder().encode("poisoned-bytes-not-the-artifact");
const sha256HexOf = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const TARBALL_SHA = sha256HexOf(TARBALL_BODY);

const PUB_AUTHORITY = {
  authority_id: "npmjs",
  canonical_origin: "https://registry.npmjs.example",
  authorization_class: "public" as const,
};
const PRIV_AUTHORITY = {
  authority_id: "npm-corp",
  canonical_origin: "https://npm.corp.example",
  authorization_class: "tenant_private" as const,
};

const EVIDENCE: NpmTarballEvidence = {
  package_name: "left-pad",
  package_version: "1.2.3",
  resolved_tarball_url: "https://registry.npmjs.example/left-pad/-/left-pad-1.2.3.tgz",
  integrity: { algorithm: "sha256", value: TARBALL_SHA, evidence_kind: "lock_integrity" },
};

const PRIV_EVIDENCE: NpmTarballEvidence = {
  ...EVIDENCE,
  resolved_tarball_url: "https://npm.corp.example/@acme/tiny/-/acme-tiny-1.2.3.tgz",
};

const GOOD_CONFIG_RAW = {
  contract_version: "0.5.0-npm-relay-r1",
  enabled: true,
  default_authority_id: "npmjs",
  authorities: {
    npmjs: PUB_AUTHORITY,
    "npm-corp": PRIV_AUTHORITY,
  },
  scope_policy: { admit_shared_public: true, admit_tenant_private: true },
  shared_store_endpoint_id: "shared-store-1",
  equivalence_set_ref: "eq-default",
};

function mkConfig(raw: unknown = GOOD_CONFIG_RAW): RelayNpmConfig {
  const parsed = parseRelayNpmConfig(raw);
  if (!parsed.ok) throw new Error(`fixture config invalid: ${parsed.reason}`);
  return parsed.config;
}

function tarballCtx(overrides?: Partial<NpmRequestContext>): NpmRequestContext {
  return {
    operation_id: "op-test-1",
    workload_id: "wl-1",
    tenant_id: "tenant-a",
    method: "GET",
    request: { kind: "tarball", url_path: "/left-pad/-/left-pad-1.2.3.tgz", evidence: { ...EVIDENCE } },
    headers: {},
    ...overrides,
  };
}

function metadataCtx(urlPath: string, headers: Record<string, string> = {}): NpmRequestContext {
  return {
    operation_id: "op-meta-1",
    workload_id: "wl-1",
    tenant_id: "tenant-a",
    method: "GET",
    request: { kind: "registry_metadata", url_path: urlPath },
    headers,
  };
}

/** Expected T-001 identity for the public tarball fixture (mirrors the adapter construction). */
function expectedPublicIdentity(evidence: NpmTarballEvidence = EVIDENCE) {
  const validation = validateReusableArtifactIdentity({
    contract_version: RESOURCE_REUSE_CONTRACT_VERSION,
    ecosystem: "npm",
    object_kind: "npm_tarball",
    source_authority: PUB_AUTHORITY,
    protocol_identity: {
      object_kind: "npm_tarball",
      package_name: evidence.package_name,
      package_version: evidence.package_version,
      resolved_tarball_url: evidence.resolved_tarball_url,
    },
    integrity: evidence.integrity,
    sharing_scope: "shared_public",
    tenant_id: null,
    media_type: "application/gzip",
    size_bytes: null,
  });
  if (!validation.ok) throw new Error(`fixture identity invalid: ${validation.reason}`);
  return validation.identity;
}

// ---------------------------------------------------------------------------
// Fakes (injected ports — no real network)
// ---------------------------------------------------------------------------

interface OriginCall {
  url: string;
  headers: Record<string, string>;
  destination_category: string;
}

class FakeOrigin {
  readonly calls: OriginCall[] = [];
  private readonly script: OriginFetchOutcome[];
  constructor(script: OriginFetchOutcome[]) {
    this.script = script;
  }
  readonly port: OriginFetchPort = {
    fetch: async (request) => {
      this.calls.push({
        url: request.url,
        headers: { ...request.headers },
        destination_category: request.destination_category,
      });
      const next = this.script.shift();
      if (next == null) throw new Error(`no scripted origin response for ${request.url}`);
      return next;
    },
  };
}

class FakeSharedStore {
  readonly objects = new Map<string, Uint8Array>();
  readonly lookupCalls: { sharing_scope: ReuseSharingScope; tenant_id: string | null; identity_fingerprint: string }[] = [];
  readonly admissionCalls: {
    key: string;
    identity_fingerprint: string;
    sharing_scope: ReuseSharingScope;
    tenant_id: string | null;
    bytes: Uint8Array;
  }[] = [];
  private keyOf(query: { identity_fingerprint: string; sharing_scope: ReuseSharingScope; tenant_id: string | null }): string {
    return `${query.sharing_scope}|${query.tenant_id ?? "-"}|${query.identity_fingerprint}`;
  }
  readonly lookupPort: SharedLookupPort = {
    lookup: async (query) => {
      this.lookupCalls.push({ ...query });
      const hit = this.objects.get(this.keyOf(query));
      return hit != null ? { ok: true, body: hit } : { ok: false, reason: "shared_object_missing" };
    },
  };
  readonly admissionPort: SharedAdmissionPort = {
    admit: async (identity, verifiedBody) => {
      const fingerprint = reusableArtifactIdentityFingerprint(identity);
      const tenant_id = identity.tenant_id ?? null;
      const key = this.keyOf({ identity_fingerprint: fingerprint, sharing_scope: identity.sharing_scope, tenant_id });
      this.admissionCalls.push({
        key,
        identity_fingerprint: fingerprint,
        sharing_scope: identity.sharing_scope,
        tenant_id,
        bytes: verifiedBody,
      });
      this.objects.set(key, verifiedBody);
      return { ok: true, admission_id: `adm-${this.admissionCalls.length}` };
    },
  };
  keyFor(fingerprint: string, scope: ReuseSharingScope, tenant: string | null): string {
    return this.keyOf({ identity_fingerprint: fingerprint, sharing_scope: scope, tenant_id: tenant });
  }
}

class FakeNativeHint {
  readonly calls: string[] = [];
  private readonly presence: NativeStorePresence;
  constructor(presence: NativeStorePresence) {
    this.presence = presence;
  }
  /** Structural no-write surface: exactly one own key, "hint" (T006-COLD-02). */
  readonly port: NativeStoreHintPort = {
    hint: async (identityFingerprint) => {
      this.calls.push(identityFingerprint);
      return this.presence;
    },
  };
}

interface Rig {
  config: RelayNpmConfig;
  origin: FakeOrigin;
  store: FakeSharedStore;
  hint: FakeNativeHint;
  ports: NpmRelayPorts;
}

function mkRig(options?: {
  config?: RelayNpmConfig;
  originScript?: OriginFetchOutcome[];
  presence?: NativeStorePresence;
  withLookup?: boolean;
  withAdmission?: boolean;
  withHint?: boolean;
}): Rig {
  const config = options?.config ?? mkConfig();
  const origin = new FakeOrigin(options?.originScript ?? [{ status: 200, headers: {}, body: TARBALL_BODY }]);
  const store = new FakeSharedStore();
  const hint = new FakeNativeHint(options?.presence ?? "absent");
  const ports: NpmRelayPorts = { originFetch: origin.port };
  if (options?.withLookup !== false) ports.sharedLookup = store.lookupPort;
  if (options?.withAdmission !== false) ports.sharedAdmission = store.admissionPort;
  if (options?.withHint !== false) ports.nativeStoreHint = hint.port;
  return { config, origin, store, hint, ports };
}

const eventNames = (result: NpmRelayResult) => result.events.map((e) => e.event);
const findEvent = (result: NpmRelayResult, name: string) => result.events.find((e) => e.event === name);
const bytesEqual = (a: Uint8Array, b: Uint8Array) => Buffer.from(a).equals(Buffer.from(b));

// ---------------------------------------------------------------------------
// T006-META — metadata is byte-preserving passthrough, never shared authority
// ---------------------------------------------------------------------------

describe("npm relay metadata path", () => {
  it("T006-META-01: passes registry metadata through preserving status, content-type and ETag; no admission path for metadata", async () => {
    const packument = new TextEncoder().encode('{"name":"left-pad","dist-tags":{"latest":"1.2.3"}}');
    const rig = mkRig({
      originScript: [
        {
          status: 200,
          headers: { "content-type": "application/json", etag: '"abc123"', "content-length": String(packument.length) },
          body: packument,
        },
      ],
    });
    const result = await handleNpmRequest(metadataCtx("/left-pad"), rig.config, rig.ports);

    expect(result.outcome).toBe("served");
    if (result.outcome !== "served") return;
    expect(result.status).toBe(200);
    expect(result.served_from).toBe("origin");
    expect(bytesEqual(result.body, packument)).toBe(true);
    expect(result.headers["content-type"]).toBe("application/json");
    expect(result.headers["etag"]).toBe('"abc123"');

    // Metadata is NEVER promoted to immutable shared authority: no lookup, no admission, no identity.
    expect(rig.store.lookupCalls).toHaveLength(0);
    expect(rig.store.admissionCalls).toHaveLength(0);
    expect(rig.hint.calls).toHaveLength(0);
    expect(eventNames(result)).toEqual(["reuse.origin_fetch"]);
    const accounting = result.events[0];
    expect(accounting?.object_kind).toBeNull();
    expect(accounting?.identity_fingerprint).toBeNull();
    expect(accounting?.metadata_control_bytes).toBe(packument.length);
    expect(accounting?.artifact_body_bytes).toBeNull();
    expect(accounting?.shared_bytes_served).toBe(0);
  });

  it("T006-META-02: metadata freshness stays resolver-owned — bodies pass through verbatim, no rewrites", async () => {
    const full = new TextEncoder().encode('{"versions":{"1.2.3":{}}}');
    const abbreviated = new TextEncoder().encode('{"name":"left-pad","versions":{}}');
    const rig = mkRig({
      originScript: [
        { status: 200, headers: { "content-type": "application/json", etag: '"full-1"' }, body: full },
        { status: 200, headers: { "content-type": "application/vnd.npm.install-v1+json", etag: '"abbr-9"' }, body: abbreviated },
      ],
    });
    const first = await handleNpmRequest(metadataCtx("/left-pad"), rig.config, rig.ports);
    const second = await handleNpmRequest(metadataCtx("/left-pad", { accept: "application/vnd.npm.install-v1+json" }), rig.config, rig.ports);

    expect(first.outcome).toBe("served");
    expect(second.outcome).toBe("served");
    if (first.outcome !== "served" || second.outcome !== "served") return;
    expect(bytesEqual(first.body, full)).toBe(true);
    expect(bytesEqual(second.body, abbreviated)).toBe(true);
    expect(first.headers["etag"]).toBe('"full-1"');
    expect(second.headers["etag"]).toBe('"abbr-9"');
    expect(second.headers["content-type"]).toBe("application/vnd.npm.install-v1+json");
    // Every metadata byte reached the package manager exactly as the registry sent it.
    expect(rig.origin.calls).toHaveLength(2);
    expect(rig.origin.calls[0]?.url).toBe("https://registry.npmjs.example/left-pad");
    expect(rig.origin.calls[0]?.headers["accept"]).toBeUndefined();
    expect(rig.origin.calls[1]?.headers["accept"]).toBe("application/vnd.npm.install-v1+json");
  });
});

// ---------------------------------------------------------------------------
// T006-ID — tarball identity construction and authority containment
// ---------------------------------------------------------------------------

describe("npm relay tarball identity", () => {
  it("T006-ID-01: resolver evidence builds a T-001 validated npm identity; canonical fingerprint from contracts helper", async () => {
    const rig = mkRig({ originScript: [{ status: 200, headers: {}, body: TARBALL_BODY }] });
    const result = await handleNpmRequest(tarballCtx(), rig.config, rig.ports);

    expect(result.outcome).toBe("served");
    expect(rig.store.admissionCalls).toHaveLength(1);
    const admitted = rig.store.admissionCalls[0];
    expect(admitted?.sharing_scope).toBe("shared_public");
    expect(admitted?.tenant_id).toBeNull();
    expect(bytesEqual(admitted?.bytes ?? new Uint8Array(), TARBALL_BODY)).toBe(true);

    // The admitted identity re-validates as an npm tarball identity under the T-001 contract.
    const identity = expectedPublicIdentity();
    expect(identity.ecosystem).toBe("npm");
    expect(identity.object_kind).toBe("npm_tarball");
    expect(admitted?.identity_fingerprint).toBe(reusableArtifactIdentityFingerprint(identity));
    expect(admitted?.key).toContain(reusableArtifactIdentityFingerprint(identity));
  });

  it("T006-ID-02: tarball URL origin outside the configured registry authority is bounded-rejected, no cross-registry substitution", async () => {
    const rig = mkRig();
    const hostile: NpmRequestContext = {
      ...tarballCtx(),
      request: {
        kind: "tarball",
        url_path: "/left-pad/-/left-pad-1.2.3.tgz",
        evidence: { ...EVIDENCE, resolved_tarball_url: "https://evil.example/left-pad/-/left-pad-1.2.3.tgz" },
      },
    };
    const result = await handleNpmRequest(hostile, rig.config, rig.ports);

    expect(result.outcome).toBe("refused");
    if (result.outcome !== "refused") return;
    expect(result.decision).toEqual({ verdict: "reject", path: "failure", reason_code: "unsafe_source" });
    expect(result.status).toBe(400);
    // No fetch, no lookup, no admission: the mismatched URL never reaches any network port.
    expect(rig.origin.calls).toHaveLength(0);
    expect(rig.store.lookupCalls).toHaveLength(0);
    expect(rig.store.admissionCalls).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// T006-SRI — integrity gates
// ---------------------------------------------------------------------------

describe("npm relay integrity enforcement", () => {
  it("T006-SRI-01: served body contradicting declared evidence is rejected — no serve, no admission", async () => {
    const rig = mkRig({ originScript: [{ status: 200, headers: {}, body: CORRUPT_BODY }] });
    const result = await handleNpmRequest(tarballCtx(), rig.config, rig.ports);

    expect(result.outcome).toBe("refused");
    if (result.outcome !== "refused") return;
    expect(result.decision.reason_code).toBe("integrity_mismatch");
    expect(result.status).toBe(409);
    expect(eventNames(result)).toContain("reuse.integrity_reject");
    expect(rig.store.admissionCalls).toHaveLength(0);
  });

  it("T006-SRI-01 (shared variant): poisoned shared bytes fail re-verification and are never served or admitted", async () => {
    const rig = mkRig({ originScript: [] });
    const fingerprint = reusableArtifactIdentityFingerprint(expectedPublicIdentity());
    rig.store.objects.set(rig.store.keyFor(fingerprint, "shared_public", null), CORRUPT_BODY);
    const result = await handleNpmRequest(tarballCtx(), rig.config, rig.ports);

    expect(result.outcome).toBe("refused");
    if (result.outcome !== "refused") return;
    expect(result.decision).toEqual({ verdict: "reject", path: "failure", reason_code: "integrity_mismatch" });
    expect(rig.origin.calls).toHaveLength(0);
    expect(rig.store.admissionCalls).toHaveLength(0);
    expect(findEvent(result, "reuse.shared_serve")).toBeUndefined();
  });

  it("T006-SRI-02: no trustworthy integrity evidence => proxy allowed but admission skipped and decision recorded", async () => {
    const rig = mkRig({ originScript: [{ status: 200, headers: {}, body: TARBALL_BODY }] });
    const evidenceless = tarballCtx({
      request: { kind: "tarball", url_path: "/left-pad/-/left-pad-1.2.3.tgz", evidence: null },
    });
    const result = await handleNpmRequest(evidenceless, rig.config, rig.ports);

    expect(result.outcome).toBe("served");
    if (result.outcome !== "served") return;
    expect(result.served_from).toBe("origin");
    expect(bytesEqual(result.body, TARBALL_BODY)).toBe(true);
    expect(result.decision).toEqual({ verdict: "origin_only", path: "origin", reason_code: "no_safe_shared_source" });
    // No identity is possible without evidence: no shared lookup and no admission, ever.
    expect(rig.store.lookupCalls).toHaveLength(0);
    expect(rig.store.admissionCalls).toHaveLength(0);
    expect(findEvent(result, "reuse.origin_fetch")?.reason_code).toBe("no_safe_shared_source");
  });
});

// ---------------------------------------------------------------------------
// T006-PRIV — private registries, tenants and credentials
// ---------------------------------------------------------------------------

describe("npm relay private registry and tenant isolation", () => {
  it("T006-PRIV-01: private auth failure is truthful and never falls back to a public mirror", async () => {
    const rig = mkRig({ originScript: [{ status: 401, headers: {}, body: new Uint8Array() }] });
    const ctx = tarballCtx({
      tenant_id: "tenant-a",
      headers: { authorization: "Bearer corp-token" },
      request: { kind: "tarball", url_path: "/@acme/tiny/-/acme-tiny-1.2.3.tgz", evidence: PRIV_EVIDENCE },
    });
    const result = await handleNpmRequest(ctx, rig.config, rig.ports);

    expect(result.outcome).toBe("refused");
    if (result.outcome !== "refused") return;
    expect(result.decision).toEqual({ verdict: "failure", path: "failure", reason_code: "auth_failure" });
    expect(result.status).toBe(401);
    expect(eventNames(result)).toContain("reuse.auth_reject");
    // Exactly one upstream attempt, to the private authority, with credentials forwarded: no fallback source.
    expect(rig.origin.calls).toHaveLength(1);
    expect(rig.origin.calls[0]?.url).toBe("https://npm.corp.example/@acme/tiny/-/acme-tiny-1.2.3.tgz");
    expect(rig.origin.calls[0]?.headers["authorization"]).toBe("Bearer corp-token");
    expect(rig.origin.calls[0]?.destination_category).toBe("tenant_private_origin");
    expect(rig.store.admissionCalls).toHaveLength(0);
  });

  it("T006-PRIV-02: tenant-private admission is namespaced; another tenant can neither hit nor observe it", async () => {
    const originScript: OriginFetchOutcome[] = [
      { status: 200, headers: {}, body: TARBALL_BODY },
      { status: 200, headers: {}, body: TARBALL_BODY },
    ];
    const rig = mkRig({ originScript });
    const tenantACtx = tarballCtx({
      tenant_id: "tenant-a",
      request: { kind: "tarball", url_path: "/@acme/tiny/-/acme-tiny-1.2.3.tgz", evidence: PRIV_EVIDENCE },
    });
    const tenantBCtx = { ...tenantACtx, tenant_id: "tenant-b" as string | null };

    const first = await handleNpmRequest(tenantACtx, rig.config, rig.ports);
    expect(first.outcome).toBe("served");
    expect(rig.store.objects.size).toBe(1);
    const aKey = [...rig.store.objects.keys()][0] ?? "";
    expect(aKey).toContain("tenant_private|tenant-a|");

    // Tenant B cannot observe or hit tenant A's object: scope-bound lookup misses, origin serves B's copy.
    const second = await handleNpmRequest(tenantBCtx, rig.config, rig.ports);
    expect(second.outcome).toBe("served");
    if (second.outcome !== "served") return;
    expect(rig.store.lookupCalls[1]?.sharing_scope).toBe("tenant_private");
    expect(rig.store.lookupCalls[1]?.tenant_id).toBe("tenant-b");
    // Tenant binding participates in canonical identity: B's fingerprint differs from A's by construction.
    expect(rig.store.lookupCalls[1]?.identity_fingerprint).not.toBe(rig.store.lookupCalls[0]?.identity_fingerprint);
    expect(rig.origin.calls).toHaveLength(2);
    expect(second.served_from).toBe("origin");
    expect(rig.store.objects.size).toBe(2);
    const bKey = [...rig.store.objects.keys()].find((k) => k !== aKey) ?? "";
    expect(bKey).toContain("tenant_private|tenant-b|");
    expect(aKey).not.toBe(bKey);
  });

  it("T006-PRIV-03: credentials never enter keys, catalog metadata, telemetry or error bodies (including token-in-URL rejects)", async () => {
    const SECRET = "super-secret-token";
    const rig = mkRig({ originScript: [{ status: 200, headers: {}, body: TARBALL_BODY }] });
    const ctx = tarballCtx({ headers: { authorization: `Bearer ${SECRET}` } });
    const served = await handleNpmRequest(ctx, rig.config, rig.ports);
    expect(served.outcome).toBe("served");
    const observations = [
      JSON.stringify(served.events),
      JSON.stringify(served.headers),
      JSON.stringify([...rig.store.objects.keys()]),
      JSON.stringify(rig.store.admissionCalls.map((c) => c.key)),
    ].join("\n");
    expect(observations).not.toContain(SECRET);

    // Token-in-URL evidence is bounded-rejected and the token never surfaces anywhere.
    const rig2 = mkRig({ originScript: [] });
    const tokenUrl: NpmRequestContext = {
      ...tarballCtx(),
      headers: { authorization: `Bearer ${SECRET}` },
      request: {
        kind: "tarball",
        url_path: "/left-pad/-/left-pad-1.2.3.tgz",
        evidence: { ...EVIDENCE, resolved_tarball_url: `https://registry.npmjs.example/left-pad/-/left-pad-1.2.3.tgz?token=${SECRET}` },
      },
    };
    const rejected = await handleNpmRequest(tokenUrl, rig2.config, rig2.ports);
    expect(rejected.outcome).toBe("refused");
    if (rejected.outcome !== "refused") return;
    expect(rejected.decision.reason_code).toBe("unsafe_source");
    expect(rig2.origin.calls).toHaveLength(0);
    const rejectedObservations = [JSON.stringify(rejected.events), JSON.stringify(rejected.headers), Buffer.from(rejected.body).toString("utf8")].join("\n");
    expect(rejectedObservations).not.toContain(SECRET);
    expect(rejectedObservations).not.toContain("token=");
  });
});

// ---------------------------------------------------------------------------
// T006-COLD — cold worker and native store boundary
// ---------------------------------------------------------------------------

describe("npm relay cold worker and native store boundary", () => {
  it("T006-COLD-01: native store miss + shared hit serves re-verified bytes to the package manager", async () => {
    const rig = mkRig({ presence: "absent", originScript: [] });
    const fingerprint = reusableArtifactIdentityFingerprint(expectedPublicIdentity());
    rig.store.objects.set(rig.store.keyFor(fingerprint, "shared_public", null), TARBALL_BODY);
    const result = await handleNpmRequest(tarballCtx(), rig.config, rig.ports);

    expect(result.outcome).toBe("served");
    if (result.outcome !== "served") return;
    expect(result.served_from).toBe("shared");
    expect(result.decision).toEqual({ verdict: "shared_lookup_hit", path: "shared", reason_code: "shared_object_available" });
    expect(bytesEqual(result.body, TARBALL_BODY)).toBe(true);
    expect(rig.origin.calls).toHaveLength(0);
    expect(rig.hint.calls).toEqual([fingerprint]);
    const serveEvent = findEvent(result, "reuse.shared_serve");
    expect(serveEvent?.shared_bytes_served).toBe(TARBALL_BODY.length);
    expect(serveEvent?.artifact_body_bytes).toBe(TARBALL_BODY.length);
  });

  it("T006-COLD-02: adapter is network-side only — hint port has no write surface and no worker-local store writes exist", async () => {
    const rig = mkRig({ presence: "present", originScript: [{ status: 200, headers: {}, body: TARBALL_BODY }] });
    const result = await handleNpmRequest(tarballCtx(), rig.config, rig.ports);

    expect(result.outcome).toBe("served");
    // The port contract exposes exactly one read-only operation.
    expect(Reflect.ownKeys(rig.hint.port)).toEqual(["hint"]);
    expect(rig.hint.calls).toHaveLength(1);
    // The only mutation anywhere is the one shared-store admission; no local store write port exists.
    expect(rig.store.admissionCalls).toHaveLength(1);
    expect(eventNames(result)).toContain("reuse.native_observed");
  });
});

// ---------------------------------------------------------------------------
// T006-MISS — shared miss flow and truthful bounded failure
// ---------------------------------------------------------------------------

describe("npm relay shared-miss flow", () => {
  it("T006-MISS-01: shared miss fetches the exact resolved artifact, verifies, then admits atomically", async () => {
    const rig = mkRig({ originScript: [{ status: 200, headers: {}, body: TARBALL_BODY }] });
    const result = await handleNpmRequest(tarballCtx(), rig.config, rig.ports);

    expect(result.outcome).toBe("served");
    if (result.outcome !== "served") return;
    expect(rig.origin.calls).toHaveLength(1);
    expect(rig.origin.calls[0]?.url).toBe(EVIDENCE.resolved_tarball_url);
    expect(bytesEqual(result.body, TARBALL_BODY)).toBe(true);
    expect(result.decision).toEqual({ verdict: "shared_lookup_miss", path: "origin", reason_code: "shared_object_missing" });
    expect(rig.store.admissionCalls).toHaveLength(1);
    const fingerprint = reusableArtifactIdentityFingerprint(expectedPublicIdentity());
    const stored = rig.store.objects.get(rig.store.keyFor(fingerprint, "shared_public", null));
    expect(stored != null && bytesEqual(stored, TARBALL_BODY)).toBe(true);
    expect(eventNames(result)).toEqual(["reuse.shared_lookup", "reuse.origin_fetch", "reuse.admission"]);
  });

  it("T006-MISS-02: origin denied/unavailable with no shared object is a truthful bounded failure — no substitution", async () => {
    const denied = mkRig({ originScript: [{ status: 404, headers: {}, body: new Uint8Array() }] });
    const deniedResult = await handleNpmRequest(tarballCtx(), denied.config, denied.ports);
    expect(deniedResult.outcome).toBe("refused");
    if (deniedResult.outcome === "refused") {
      expect(deniedResult.decision).toEqual({ verdict: "failure", path: "failure", reason_code: "origin_denied" });
      expect(deniedResult.status).toBe(404);
    }
    expect(denied.origin.calls).toHaveLength(1);
    expect(denied.store.admissionCalls).toHaveLength(0);

    const unavailable = mkRig({ originScript: [{ status: 503, headers: {}, body: new Uint8Array() }] });
    const unavailableResult = await handleNpmRequest(tarballCtx(), unavailable.config, unavailable.ports);
    expect(unavailableResult.outcome).toBe("refused");
    if (unavailableResult.outcome === "refused") {
      expect(unavailableResult.decision.reason_code).toBe("origin_unavailable");
      expect(unavailableResult.status).toBe(502);
    }
    expect(unavailable.origin.calls).toHaveLength(1);
    expect(unavailable.store.admissionCalls).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// T006-CONFIG — strict config and disabled behavior
// ---------------------------------------------------------------------------

describe("npm relay configuration", () => {
  it("T006-CONFIG-01: config validation is strict and fail-closed", () => {
    expect(parseRelayNpmConfig({ ...GOOD_CONFIG_RAW, extra_key: true }).ok).toBe(false);
    expect(
      parseRelayNpmConfig({
        ...GOOD_CONFIG_RAW,
        authorities: { npmjs: { ...PUB_AUTHORITY, canonical_origin: "ftp://registry.npmjs.example" } },
      }).ok,
    ).toBe(false);
    expect(
      parseRelayNpmConfig({
        ...GOOD_CONFIG_RAW,
        authorities: { npmjs: { ...PUB_AUTHORITY, canonical_origin: "https://u:p@registry.npmjs.example" } },
      }).ok,
    ).toBe(false);
    expect(parseRelayNpmConfig({ ...GOOD_CONFIG_RAW, default_authority_id: "nope" }).ok).toBe(false);
    expect(
      parseRelayNpmConfig({ ...GOOD_CONFIG_RAW, authorities: { npmjs: { ...PUB_AUTHORITY, authorization_class: "shared" } } }).ok,
    ).toBe(false);
    expect(parseRelayNpmConfig(null).ok).toBe(false);
    expect(parseRelayNpmConfig(GOOD_CONFIG_RAW).ok).toBe(true);
  });

  it("T006-CONFIG-01: disabled relay is v0.4-equivalent passthrough with no reuse machinery", async () => {
    const disabled = mkConfig({ ...GOOD_CONFIG_RAW, enabled: false });
    const rig = mkRig({ config: disabled, originScript: [{ status: 200, headers: { etag: '"raw"' }, body: TARBALL_BODY }] });
    const result = await handleNpmRequest(tarballCtx(), rig.config, rig.ports);

    expect(result.outcome).toBe("served");
    if (result.outcome !== "served") return;
    expect(result.decision).toEqual({ verdict: "bypass", path: "bypass", reason_code: "reuse_disabled" });
    expect(bytesEqual(result.body, TARBALL_BODY)).toBe(true);
    expect(result.headers["etag"]).toBe('"raw"');
    expect(eventNames(result)).toEqual(["reuse.bypass"]);
    expect(rig.store.lookupCalls).toHaveLength(0);
    expect(rig.store.admissionCalls).toHaveLength(0);
    expect(rig.hint.calls).toHaveLength(0);
  });

  it("T006-CONFIG-01: null shared store endpoint degrades to proxy-only (no lookup, origin-only decision)", async () => {
    const proxyOnly = mkConfig({ ...GOOD_CONFIG_RAW, shared_store_endpoint_id: null });
    const rig = mkRig({ config: proxyOnly, originScript: [{ status: 200, headers: {}, body: TARBALL_BODY }] });
    const result = await handleNpmRequest(tarballCtx(), rig.config, rig.ports);

    expect(result.outcome).toBe("served");
    if (result.outcome !== "served") return;
    expect(rig.store.lookupCalls).toHaveLength(0);
    expect(result.decision).toEqual({ verdict: "origin_only", path: "origin", reason_code: "no_safe_shared_source" });
    // No shared endpoint configured => nothing can be admitted anywhere.
    expect(rig.store.admissionCalls).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// T006-ISOL — no PyPI code or assumptions
// ---------------------------------------------------------------------------

describe("npm relay package isolation", () => {
  it("T006-ISOL-01: module imports nothing from any PyPI package or non-contracts @ecf package", async () => {
    const { fileURLToPath } = await import("node:url");
    const sources = ["../src/index.ts", "../src/config.ts", "./relay-npm.test.ts"].map((p) =>
      readFileSync(fileURLToPath(new URL(p, import.meta.url)), "utf8"),
    );
    for (const source of sources) {
      const pypiImports = source.match(/from\s+["'][^"']*pypi[^"']*["']/gi) ?? [];
      expect(pypiImports).toEqual([]);
      const ecfImports = source.match(/from\s+["'](@ecf\/[^"']*)["']/g) ?? [];
      for (const statement of ecfImports) {
        expect(statement).toContain('"@ecf/contracts"');
      }
    }
  });
});

// ---------------------------------------------------------------------------
// Repair oracles — Fresh Independent Review findings 1-4
// ---------------------------------------------------------------------------

describe("port outage exception boundaries (review finding 1; F-E04 corrected contract)", () => {
  it("T006-OUTAGE-BOUND-01: throwing SharedLookupPort falls back to the CONFIGURED authority origin and serves only after SRI re-verification (F-E04)", async () => {
    const rig = mkRig({ originScript: [{ status: 200, headers: {}, body: TARBALL_BODY }] });
    rig.ports.sharedLookup = {
      lookup: async () => {
        throw new Error("shared store connection reset");
      },
    };
    const result = await handleNpmRequest(tarballCtx(), rig.config, rig.ports);

    // Corrected contract: an outage is a degraded episode, not a refusal and
    // not a healthy miss — the fallback reaches only the configured authority
    // origin and the bytes are re-verified before anything is served.
    expect(result.outcome).toBe("served");
    if (result.outcome !== "served") return;
    expect(result.served_from).toBe("origin");
    expect(bytesEqual(result.body, TARBALL_BODY)).toBe(true);
    expect(result.decision).toEqual({
      verdict: "shared_lookup_miss",
      path: "origin",
      reason_code: "shared_object_unavailable",
    });
    expect(rig.origin.calls).toHaveLength(1);
    expect(rig.origin.calls[0]?.url).toBe(EVIDENCE.resolved_tarball_url);
    const sharedLookup = findEvent(result, "reuse.shared_lookup");
    expect(sharedLookup?.reason_code).toBe("shared_object_unavailable");
    // An outage episode is never cached: no admission into the degraded store.
    expect(rig.store.admissionCalls).toHaveLength(0);
    const admission = findEvent(result, "reuse.admission");
    expect(admission?.verdict).toBe("bypass");
    expect(admission?.reason_code).toBe("shared_object_unavailable");
  });

  it("T006-OUTAGE-BOUND-01 (structured unavailable): same degraded fallback — verified serve, no admission (F-E04)", async () => {
    const rig = mkRig({ originScript: [{ status: 200, headers: {}, body: TARBALL_BODY }] });
    rig.ports.sharedLookup = {
      lookup: async () => ({ ok: false, reason: "shared_object_unavailable" }),
    };
    const result = await handleNpmRequest(tarballCtx(), rig.config, rig.ports);
    expect(result.outcome).toBe("served");
    if (result.outcome !== "served") return;
    expect(result.decision.reason_code).toBe("shared_object_unavailable");
    expect(rig.store.admissionCalls).toHaveLength(0);
  });

  it("T006-OUTAGE-BOUND-01: degraded fallback with contradicting origin bytes is an integrity refusal, never served (F-E04)", async () => {
    const rig = mkRig({ originScript: [{ status: 200, headers: {}, body: CORRUPT_BODY }] });
    rig.ports.sharedLookup = {
      lookup: async () => {
        throw new Error("shared store outage");
      },
    };
    const result = await handleNpmRequest(tarballCtx(), rig.config, rig.ports);
    expect(result.outcome).toBe("refused");
    if (result.outcome !== "refused") return;
    expect(result.decision).toEqual({ verdict: "reject", path: "failure", reason_code: "integrity_mismatch" });
    expect(result.status).toBe(409);
    expect(eventNames(result)).toContain("reuse.integrity_reject");
    expect(rig.store.admissionCalls).toHaveLength(0);
  });

  it("T006-OUTAGE-BOUND-01: degraded fallback with an unreachable origin is a truthful bounded failure (F-E04)", async () => {
    const rig = mkRig({ originScript: [] });
    rig.ports.sharedLookup = {
      lookup: async () => {
        throw new Error("shared store outage");
      },
    };
    rig.ports.originFetch = {
      fetch: async () => {
        throw new Error("ECONNRESET");
      },
    };
    const result = await handleNpmRequest(tarballCtx(), rig.config, rig.ports);
    expect(result.outcome).toBe("refused");
    if (result.outcome !== "refused") return;
    expect(result.decision.reason_code).toBe("origin_unavailable");
    expect(result.status).toBe(502);
    expect(rig.store.admissionCalls).toHaveLength(0);
  });

  it("T006-OUTAGE-BOUND-01: throwing OriginFetchPort degrades truthfully on tarball and metadata paths", async () => {
    const rig = mkRig({ originScript: [] });
    rig.ports.originFetch = {
      fetch: async () => {
        throw new Error("ECONNRESET");
      },
    };
    const tarball = await handleNpmRequest(tarballCtx(), rig.config, rig.ports);
    expect(tarball.outcome).toBe("refused");
    if (tarball.outcome !== "refused") return;
    expect(tarball.decision).toEqual({ verdict: "failure", path: "failure", reason_code: "origin_unavailable" });
    expect(tarball.status).toBe(502);
    expect(eventNames(tarball)).toContain("reuse.origin_decision");
    expect(rig.store.admissionCalls).toHaveLength(0);

    const meta = await handleNpmRequest(metadataCtx("/left-pad"), rig.config, rig.ports);
    expect(meta.outcome).toBe("refused");
    if (meta.outcome !== "refused") return;
    expect(meta.decision.reason_code).toBe("origin_unavailable");
    expect(eventNames(meta)).toContain("reuse.origin_decision");
  });
});

describe("tenant and path normalization negatives (F-E04)", () => {
  it("T006-PRIV-04: a tenant-private tarball without a tenant binding is refused before any fetch", async () => {
    const rig = mkRig({ originScript: [] });
    const ctx = tarballCtx({
      tenant_id: null,
      request: { kind: "tarball", url_path: "/@acme/tiny/-/acme-tiny-1.2.3.tgz", evidence: PRIV_EVIDENCE },
    });
    const result = await handleNpmRequest(ctx, rig.config, rig.ports);
    expect(result.outcome).toBe("refused");
    if (result.outcome !== "refused") return;
    expect(result.decision).toEqual({ verdict: "reject", path: "failure", reason_code: "scope_not_authorized" });
    expect(result.status).toBe(403);
    expect(rig.origin.calls).toHaveLength(0);
    expect(rig.store.lookupCalls).toHaveLength(0);
  });

  it("T006-PATH-01: literal and encoded dot-segment traversal is refused before any proxying (metadata)", async () => {
    const traversalPaths = [
      "/left-pad/../../../etc/passwd",
      "/left-pad/./-",
      "/%2e%2e/left-pad",
      "/left-pad/%2E%2E/-/left-pad-1.2.3.tgz",
      "/left-pad/-/..%2f..%2fetc%2fpasswd",
      "/left-pad%5C../-/x",
      "/left-pad/-/x%00",
      "/left-pad/-/x.tgz%2f..%2f..",
      "/left-pad/-/%2e%2e%2f%2e%2e%2fetc",
    ];
    for (const urlPath of traversalPaths) {
      const rig = mkRig({ originScript: [] });
      const meta = await handleNpmRequest(metadataCtx(urlPath), rig.config, rig.ports);
      expect(meta.outcome, urlPath).toBe("refused");
      if (meta.outcome === "refused") {
        expect(meta.decision.reason_code, urlPath).toBe("unsafe_source");
        expect(meta.status, urlPath).toBe(400);
      }
      expect(rig.origin.calls, urlPath).toHaveLength(0);
    }
  });

  it("T006-PATH-01: tarball requests with traversal-shaped paths are refused without origin or shared access", async () => {
    const rig = mkRig({ originScript: [] });
    const ctx = tarballCtx({
      request: {
        kind: "tarball",
        url_path: "/left-pad/../../-/-/left-pad-1.2.3.tgz",
        evidence: { ...EVIDENCE },
      },
    });
    const result = await handleNpmRequest(ctx, rig.config, rig.ports);
    expect(result.outcome).toBe("refused");
    if (result.outcome !== "refused") return;
    expect(result.decision.reason_code).toBe("unsafe_source");
    expect(rig.origin.calls).toHaveLength(0);
    expect(rig.store.lookupCalls).toHaveLength(0);
    expect(rig.store.admissionCalls).toHaveLength(0);
  });

  it("T006-PATH-02: the npm %-encoded scoped-name convention stays proxyable (no false positive)", async () => {
    const challenge = 'Bearer realm="https://registry.npmjs.example"';
    const rig = mkRig({
      originScript: [{ status: 401, headers: { "www-authenticate": challenge }, body: new Uint8Array() }],
    });
    const result = await handleNpmRequest(metadataCtx("/@acme%2Ftiny"), rig.config, rig.ports);
    expect(result.outcome).toBe("served");
    if (result.outcome !== "served") return;
    expect(result.status).toBe(401);
    expect(rig.origin.calls[0]?.url).toBe("https://registry.npmjs.example/@acme%2Ftiny");
  });
});

describe("HEAD tarball semantics (review finding 2)", () => {
  it("T006-HEAD-01: HEAD 2xx with null body is a valid empty serve — no refusal, no admission", async () => {
    const rig = mkRig({ originScript: [{ status: 200, headers: { "content-length": "0" }, body: null }] });
    const result = await handleNpmRequest(tarballCtx({ method: "HEAD" }), rig.config, rig.ports);

    expect(result.outcome).toBe("served");
    if (result.outcome !== "served") return;
    expect(result.status).toBe(200);
    expect(result.body.length).toBe(0);
    expect(result.headers["content-length"]).toBe("0");
    expect(result.decision).toEqual({ verdict: "shared_lookup_miss", path: "origin", reason_code: "shared_object_missing" });
    // No bytes: nothing to verify and nothing to admit.
    expect(rig.store.admissionCalls).toHaveLength(0);
    expect(findEvent(result, "reuse.origin_fetch")?.artifact_body_bytes).toBeNull();
  });

  it("T006-HEAD-01 (contrast): GET 2xx with null body stays a bounded origin_unavailable refusal", async () => {
    const rig = mkRig({ originScript: [{ status: 200, headers: {}, body: null }] });
    const result = await handleNpmRequest(tarballCtx({ method: "GET" }), rig.config, rig.ports);
    expect(result.outcome).toBe("refused");
    if (result.outcome !== "refused") return;
    expect(result.decision.reason_code).toBe("origin_unavailable");
  });
});

describe("upstream challenge passthrough (review finding 3)", () => {
  it("T006-AUTH-HEADER-01: www-authenticate survives the response allowlist for npm scope/OTP negotiation", async () => {
    const challenge = 'Bearer realm="https://registry.npmjs.example", scope="@acme/tiny"';
    const rig = mkRig({
      originScript: [{ status: 401, headers: { "www-authenticate": challenge }, body: new Uint8Array() }],
    });
    const result = await handleNpmRequest(metadataCtx("/@acme%2Ftiny"), rig.config, rig.ports);

    expect(result.outcome).toBe("served");
    if (result.outcome !== "served") return;
    expect(result.status).toBe(401);
    expect(result.headers["www-authenticate"]).toBe(challenge);
  });
});

describe("admission outcome accounting (review finding 4)", () => {
  it("T006-ADMIT-OUTCOME-01: ok:true emits reuse.admission; ok:false emits bounded failure accounting instead and still serves", async () => {
    const okRig = mkRig({ originScript: [{ status: 200, headers: {}, body: TARBALL_BODY }] });
    const served = await handleNpmRequest(tarballCtx(), okRig.config, okRig.ports);
    expect(served.outcome).toBe("served");
    const admissionEvent = findEvent(served, "reuse.admission");
    expect(admissionEvent?.verdict).toBe("shared_lookup_miss");
    expect(admissionEvent?.reason_code).toBe("shared_object_missing");

    const failRig = mkRig({ originScript: [{ status: 200, headers: {}, body: TARBALL_BODY }] });
    failRig.ports.sharedAdmission = {
      admit: async () => ({ ok: false, reason: "storage_quota_exceeded" }),
    };
    const stillServed = await handleNpmRequest(tarballCtx({ operation_id: "op-admit-fail" }), failRig.config, failRig.ports);
    expect(stillServed.outcome).toBe("served");
    if (stillServed.outcome !== "served") return;
    expect(bytesEqual(stillServed.body, TARBALL_BODY)).toBe(true);
    expect(findEvent(stillServed, "reuse.admission")).toBeUndefined();
    const failureAccounting = findEvent(stillServed, "reuse.origin_decision");
    expect(failureAccounting?.verdict).toBe("failure");
    expect(failureAccounting?.reason_code).toBe("origin_unavailable");
  });

  it("T006-ADMIT-OUTCOME-01: throwing admission port never fails an already-verified serve (finding 1 boundary)", async () => {
    const rig = mkRig({ originScript: [{ status: 200, headers: {}, body: TARBALL_BODY }] });
    rig.ports.sharedAdmission = {
      admit: async () => {
        throw new Error("admission service panicked");
      },
    };
    const result = await handleNpmRequest(tarballCtx({ operation_id: "op-admit-throw" }), rig.config, rig.ports);
    expect(result.outcome).toBe("served");
    if (result.outcome !== "served") return;
    expect(bytesEqual(result.body, TARBALL_BODY)).toBe(true);
    expect(findEvent(result, "reuse.admission")).toBeUndefined();
    expect(findEvent(result, "reuse.origin_decision")?.reason_code).toBe("origin_unavailable");
  });
});

// ---------------------------------------------------------------------------
// Thin node:http-style adapter (no oracle id — wiring contract from the pack)
// ---------------------------------------------------------------------------

describe("thin HTTP handler adapter", () => {
  it("classifies registry vs tarball paths and writes the decision onto the response", async () => {
    const rig = mkRig({ originScript: [{ status: 200, headers: { "content-type": "application/octet-stream" }, body: TARBALL_BODY }] });
    let seenUrlPath = "";
    const handler = createNpmRelayHttpHandler({
      config: rig.config,
      ports: rig.ports,
      resolveContext: () => ({ operation_id: "op-http-1", tenant_id: "tenant-a" }),
      resolveTarballEvidence: (urlPath) => {
        seenUrlPath = urlPath;
        return { ...EVIDENCE };
      },
    });
    const writes: { statusCode?: number; headers: Record<string, string>; bodies: Uint8Array[] } = {
      headers: {},
      bodies: [],
    };
    const response = {
      set statusCode(value: number) {
        writes.statusCode = value;
      },
      get statusCode(): number {
        return writes.statusCode ?? 0;
      },
      setHeader: (name: string, value: string) => {
        writes.headers[name] = value;
      },
      end: (body?: Uint8Array | string) => {
        if (typeof body !== "string" && body != null) writes.bodies.push(body);
      },
    };
    await handler({ method: "GET", url: "/left-pad/-/left-pad-1.2.3.tgz", headers: {} }, response);
    expect(seenUrlPath).toBe("/left-pad/-/left-pad-1.2.3.tgz");
    expect(writes.statusCode).toBe(200);
    expect(writes.headers["content-type"]).toBe("application/octet-stream");
    expect(writes.bodies).toHaveLength(1);
    expect(bytesEqual(writes.bodies[0] ?? new Uint8Array(), TARBALL_BODY)).toBe(true);
  });
});
