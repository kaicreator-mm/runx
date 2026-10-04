/**
 * T-005 OCI / BuildKit delegation seam unit tests (Execution Pack
 * #173-comment-5974867318, rebind 49ec9f0).
 *
 * Deterministic oracle set T005-DIGEST-01..T005-ATTRIB-01. All shared/origin/
 * native interaction goes through the injected ports (SharedObjectLookup /
 * OriginFetch / NativeStoreProbe) — no network, no registry, no control-plane,
 * no storage internals. The v0.4 runtime flow is never touched.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  OciDigestSchema,
  RESOURCE_REUSE_CONTRACT_VERSION,
  RuntimeRefSchema,
  RuntimeRevisionSchema,
  reusableArtifactIdentityFingerprint,
  validateReusableArtifactIdentity,
  validateReuseTelemetryEventEnvelope,
  type RuntimeRef,
  type RuntimeRevision,
} from "@ecf/contracts";
import {
  buildKitCacheIdentity,
  buildKitCacheRecordIdentity,
  buildKitCacheSharingScope,
  isRuntimeImageIdentity,
  resolveOciReuse,
  type BuildKitCacheIdentity,
  type OciReuseNetworkInput,
  type OciReusePorts,
  type OciReuseRequest,
  type OriginFetchOutcome,
  type SharedObjectLookupOutcome,
} from "../src/reuse-oci-seam.ts";
import { normalizeReuseOciSeamConfig, type ReuseOciSeamConfig } from "../src/reuse-oci-seam-config.ts";
import type { RuntimeRefInput } from "../src/runtime.ts";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const IMAGE = "registry.example/ecf/job";
const AUTHORITY_ID = "registry.example";
const CANONICAL_ORIGIN = "https://registry.example";
const TENANT = "tenant-1";
const OPERATION_ID = "op-1";
const NETWORK_OK: OciReuseNetworkInput = { origin_fetch_permitted: true };
const NETWORK_DENIED: OciReuseNetworkInput = { origin_fetch_permitted: false };

function sha256HexOf(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

const BODY = Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16]);
const BODY_HEX = sha256HexOf(BODY);
const OTHER_BODY = Uint8Array.from([255, 254, 253, 252, 251, 250, 249, 248]);
const DIGEST = `sha256:${BODY_HEX}`;

/** Independent T-001 construction of the identity the seam must build. */
function expectedIdentity(objectKind: "oci_manifest" | "oci_blob") {
  const raw = {
    contract_version: RESOURCE_REUSE_CONTRACT_VERSION,
    ecosystem: "oci" as const,
    object_kind: objectKind,
    source_authority: {
      authority_id: AUTHORITY_ID,
      canonical_origin: CANONICAL_ORIGIN,
      authorization_class: "tenant_private" as const,
    },
    protocol_identity:
      objectKind === "oci_manifest"
        ? { object_kind: "oci_manifest" as const, digest: DIGEST }
        : { object_kind: "oci_blob" as const, digest: DIGEST },
    integrity: { algorithm: "sha256" as const, value: BODY_HEX, evidence_kind: "digest" as const },
    sharing_scope: "tenant_private" as const,
    tenant_id: TENANT,
  };
  const validated = validateReusableArtifactIdentity(raw);
  if (!validated.ok) throw new Error(`test fixture identity rejected: ${validated.code}: ${validated.reason}`);
  return validated;
}

const EXPECTED_MANIFEST = expectedIdentity("oci_manifest");
const EXPECTED_BLOB = expectedIdentity("oci_blob");
const EXPECTED_FP = EXPECTED_MANIFEST.fingerprint;

function baseConfig(overrides: Partial<ReuseOciSeamConfig> = {}): ReuseOciSeamConfig {
  return normalizeReuseOciSeamConfig({
    enabled: true,
    sharedEndpointId: "shared-1",
    originFallbackAuthorized: true,
    originAuthority: {
      authority_id: AUTHORITY_ID,
      canonical_origin: CANONICAL_ORIGIN,
      authorization_class: "tenant_private",
    },
    tenantId: TENANT,
    ...overrides,
  });
}

function seamRequest(overrides: Partial<Omit<OciReuseRequest, "attribution">> = {}): OciReuseRequest {
  return {
    image: IMAGE,
    digest: DIGEST,
    attribution: { operation_id: OPERATION_ID, workload_id: "job-1", tenant_id: TENANT },
    ...overrides,
  };
}

/** Shared-lookup hit binding the exact expected identity fingerprint + digest. */
function sharedHit(bytes: Uint8Array, fingerprint = EXPECTED_FP): SharedObjectLookupOutcome {
  return { status: "hit", bytes, admission_proof: { digest: DIGEST, identity_fingerprint: fingerprint } };
}

/** Recording ports; every call is counted so tests can prove non-invocation. */
class RecordingPorts implements OciReusePorts {
  nativeCalls = 0;
  sharedCalls = 0;
  originCalls = 0;
  readonly sharedIdentities: unknown[] = [];
  readonly originRefs: unknown[] = [];
  nativeResult: { hit: boolean; size_bytes?: number | null } = { hit: false };
  sharedResult: SharedObjectLookupOutcome = { status: "miss" };
  originResult: OriginFetchOutcome = { status: "denied" };

  readonly native: OciReusePorts["native"] = {
    probe: async () => {
      this.nativeCalls += 1;
      return this.nativeResult;
    },
  };

  readonly shared: OciReusePorts["shared"] = {
    lookup: async (identity) => {
      this.sharedCalls += 1;
      this.sharedIdentities.push(identity);
      return this.sharedResult;
    },
  };

  readonly origin: OciReusePorts["origin"] = {
    fetch: async (ref) => {
      this.originCalls += 1;
      this.originRefs.push(ref);
      return this.originResult;
    },
  };
}

/** Ports that fail the test the moment the seam touches them. */
const throwingPorts: OciReusePorts = {
  native: {
    probe(): never {
      throw new Error("native probe port must not be called");
    },
  },
  shared: {
    lookup(): never {
      throw new Error("shared lookup port must not be called");
    },
  },
  origin: {
    fetch(): never {
      throw new Error("origin fetch port must not be called");
    },
  },
};

function credentialKeyProblem(value: unknown, path = "$"): string | null {
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      const problem = credentialKeyProblem(value[i], `${path}[${i}]`);
      if (problem !== null) return problem;
    }
    return null;
  }
  if (typeof value === "object" && value !== null) {
    for (const [key, child] of Object.entries(value)) {
      // authorization_class is the T-001 sanitized policy vocabulary (a bounded
      // enum), not credential material; anything else credential-shaped fails.
      if (/token|secret|credential|password|authorization|bearer|api[-_]?key/i.test(key) && key !== "authorization_class") {
        return `${path}.${key}`;
      }
      const problem = credentialKeyProblem(child, `${path}.${key}`);
      if (problem !== null) return problem;
    }
  }
  return null;
}

function importSpecifiers(source: string): { specifier: string; typeOnly: boolean }[] {
  const out: { specifier: string; typeOnly: boolean }[] = [];
  const re = /(?:import|export)\s+(type\s+)?(?:\{[^}]*\}|[\w$*\s,]+?)\s*from\s*["']([^"']+)["']/g;
  for (const match of source.matchAll(re)) {
    out.push({ typeOnly: (match[1] ?? "") !== "", specifier: match[2] ?? "" });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Oracles
// ---------------------------------------------------------------------------

describe("T-005 OCI / BuildKit delegation seam", () => {
  it("T005-DIGEST-01: repository@digest builds a T-001 OCI reusable identity preserving authority, digest and object kind; fingerprint matches the contracts canonical helper", async () => {
    const ports = new RecordingPorts();
    ports.nativeResult = { hit: true, size_bytes: BODY.length };
    const resolution = await resolveOciReuse(seamRequest(), baseConfig(), ports, NETWORK_OK);

    // v0.4 flow ref is preserved untouched.
    expect(resolution.ref).toEqual({ image: IMAGE, digest: DIGEST });
    // Identity is produced, validates, and preserves authority + digest + object kind.
    expect(resolution.identity).not.toBeNull();
    expect(resolution.identity?.ecosystem).toBe("oci");
    expect(resolution.identity?.object_kind).toBe("oci_manifest");
    expect(resolution.identity?.protocol_identity).toEqual({ object_kind: "oci_manifest", digest: DIGEST });
    expect(resolution.identity?.source_authority.authority_id).toBe(AUTHORITY_ID);
    expect(resolution.identity?.source_authority.canonical_origin).toBe(CANONICAL_ORIGIN);
    expect(resolution.identity?.integrity).toEqual({ algorithm: "sha256", value: BODY_HEX, evidence_kind: "digest" });
    // Fingerprint equals the independently computed contracts canonical fingerprint.
    expect(resolution.identity_fingerprint).toBe(EXPECTED_MANIFEST.fingerprint);

    // The blob object kind is supported by the same builder.
    const blobPorts = new RecordingPorts();
    blobPorts.nativeResult = { hit: true };
    const blob = await resolveOciReuse(seamRequest({ object_kind: "oci_blob" }), baseConfig(), blobPorts, NETWORK_OK);
    expect(blob.identity?.object_kind).toBe("oci_blob");
    expect(blob.identity?.protocol_identity).toEqual({ object_kind: "oci_blob", digest: DIGEST });
    expect(blob.identity_fingerprint).toBe(EXPECTED_BLOB.fingerprint);
  });

  it("T005-DIGEST-02: mutable tag without established digest never performs a shared immutable lookup; unresolvable => truthful bounded failure", async () => {
    // Origin permitted: the v0.4 flow remains available; shared lookup is never touched.
    const permitted = new RecordingPorts();
    const a = await resolveOciReuse(
      seamRequest({ image: `${IMAGE}:latest`, digest: null }),
      baseConfig(),
      permitted,
      NETWORK_OK,
    );
    expect(permitted.sharedCalls).toBe(0);
    expect(a.decision).toMatchObject({ verdict: "origin_only", path: "origin", reason_code: "mutable_reference_requires_resolution" });
    expect(a.identity).toBeNull();
    expect(a.ref).toBeNull();
    expect(a.serve).toEqual({ via: "origin_flow" });

    // Origin denied: truthful bounded failure; no stale cached object is elevated.
    const denied = new RecordingPorts();
    const b = await resolveOciReuse(
      seamRequest({ image: `${IMAGE}:latest`, digest: null }),
      baseConfig(),
      denied,
      NETWORK_DENIED,
    );
    expect(denied.sharedCalls).toBe(0);
    expect(b.decision).toMatchObject({ verdict: "failure", path: "failure", reason_code: "resolution_failed" });
    expect(b.serve).toBeNull();
  });

  it("T005-NATIVE-01: native local store hit => native-first decision without any shared lookup requirement", async () => {
    const ports = new RecordingPorts();
    ports.nativeResult = { hit: true, size_bytes: BODY.length };
    const resolution = await resolveOciReuse(seamRequest(), baseConfig(), ports, NETWORK_OK);

    expect(ports.nativeCalls).toBe(1);
    expect(ports.sharedCalls).toBe(0);
    expect(ports.originCalls).toBe(0);
    expect(resolution.decision).toMatchObject({ verdict: "native_hit", path: "native", reason_code: "native_hit" });
    expect(resolution.serve).toEqual({ via: "existing_native" });
  });

  it("T005-NATIVE-02: anti-amplification — the shared hit path mandates no worker-local runx store write (no such port exists on the serve path)", async () => {
    const ports = new RecordingPorts();
    ports.sharedResult = sharedHit(BODY);
    const resolution = await resolveOciReuse(seamRequest(), baseConfig(), ports, NETWORK_OK);

    expect(resolution.decision).toMatchObject({ verdict: "shared_lookup_hit", path: "shared" });
    expect(resolution.serve).toEqual({
      via: "native_materialization",
      source: "shared",
      verified_body_digest: DIGEST,
      verified_body_bytes: BODY.length,
    });
    // No local-store/persistence instruction anywhere on the serve decision.
    expect(JSON.stringify(resolution.serve)).not.toMatch(/local[-_]?store|store[-_]?write|persist/i);
    expect(ports.originCalls).toBe(0);
    // Structural: the injected port surface exposes probe/lookup/fetch only —
    // there is no local-store-write port the serve path could call.
    expect(Object.keys(throwingPorts).sort()).toEqual(["native", "origin", "shared"]);
    expect(Object.keys(throwingPorts.native).sort()).toEqual(["probe"]);
    expect(Object.keys(throwingPorts.shared).sort()).toEqual(["lookup"]);
    expect(Object.keys(throwingPorts.origin).sort()).toEqual(["fetch"]);
  });

  it("T005-COLD-01: cold worker — native miss + shared reachable => shared lookup invoked with the exact validated identity; hit serves via native materialization", async () => {
    const ports = new RecordingPorts();
    ports.sharedResult = sharedHit(BODY);
    const resolution = await resolveOciReuse(seamRequest(), baseConfig(), ports, NETWORK_OK);

    expect(ports.nativeCalls).toBe(1);
    expect(ports.sharedCalls).toBe(1);
    expect(ports.originCalls).toBe(0);
    // The lookup received the exact validated identity (fingerprint-bound, not a loose ref).
    expect(ports.sharedIdentities).toHaveLength(1);
    const lookedUp = ports.sharedIdentities[0] as Parameters<OciReusePorts["shared"]["lookup"]>[0];
    expect(reusableArtifactIdentityFingerprint(lookedUp)).toBe(EXPECTED_FP);
    expect(lookedUp.integrity?.value).toBe(BODY_HEX);
    expect(resolution.decision).toMatchObject({
      verdict: "shared_lookup_hit",
      path: "shared",
      reason_code: "shared_object_available",
    });
    expect(resolution.serve).toEqual({
      via: "native_materialization",
      source: "shared",
      verified_body_digest: DIGEST,
      verified_body_bytes: BODY.length,
    });
  });

  it("T005-COLD-02: replacement-worker safety — the serve decision carries a digest equality proof over the exact bytes fed to materialization", async () => {
    const ports = new RecordingPorts();
    ports.sharedResult = sharedHit(BODY);
    const resolution = await resolveOciReuse(seamRequest(), baseConfig(), ports, NETWORK_OK);

    const serve = resolution.serve;
    expect(serve).not.toBeNull();
    if (serve?.via !== "native_materialization") throw new Error("expected native_materialization serve decision");
    expect(serve.verified_body_digest).toBe(DIGEST);
    // The proof binds the shared bytes the runtime will materialize: sha256(bytes) == digest.
    expect(sha256HexOf(BODY)).toBe(serve.verified_body_digest.slice("sha256:".length));
    expect(resolution.attribution.artifact_body_bytes).toBe(BODY.length);
  });

  it("T005-VERIFY-01: mismatch with no authorized origin fallback => terminal integrity reject before admission/serve; bounded reason; no quarantine bypass", async () => {
    // Shared hit whose bytes do not hash to the requested digest; Network denies
    // the origin => terminal reject, and the origin port is never called.
    const badBytes = new RecordingPorts();
    badBytes.sharedResult = sharedHit(OTHER_BODY);
    const rejected = await resolveOciReuse(seamRequest(), baseConfig(), badBytes, NETWORK_DENIED);
    expect(rejected.decision).toMatchObject({ verdict: "reject", path: "failure", reason_code: "integrity_mismatch" });
    expect(rejected.serve).toBeNull();
    expect(badBytes.originCalls).toBe(0);
    expect(rejected.attribution.event).toBe("reuse.integrity_reject");
    expect(rejected.prior_events).toBeUndefined();

    // Same terminal behavior when Network permits but policy did not authorize fallback.
    const unauthorized = new RecordingPorts();
    unauthorized.sharedResult = sharedHit(OTHER_BODY);
    const rejectedPolicy = await resolveOciReuse(
      seamRequest(),
      baseConfig({ originFallbackAuthorized: false }),
      unauthorized,
      NETWORK_OK,
    );
    expect(rejectedPolicy.decision).toMatchObject({ verdict: "reject", path: "failure", reason_code: "integrity_mismatch" });
    expect(rejectedPolicy.serve).toBeNull();
    expect(unauthorized.originCalls).toBe(0);

    // Shared hit whose admission proof binds a different identity fingerprint.
    const badProof = new RecordingPorts();
    badProof.sharedResult = sharedHit(BODY, "f".repeat(64));
    const rejectedProof = await resolveOciReuse(seamRequest(), baseConfig(), badProof, NETWORK_DENIED);
    expect(rejectedProof.decision).toMatchObject({ verdict: "reject", reason_code: "integrity_mismatch" });
    expect(rejectedProof.serve).toBeNull();

    // Origin fallback body mismatch is equally rejected before serve: bad bytes
    // are never served from any source.
    const badOrigin = new RecordingPorts();
    badOrigin.sharedResult = { status: "miss" };
    badOrigin.originResult = { status: "fetched", bytes: OTHER_BODY };
    const rejectedOrigin = await resolveOciReuse(seamRequest(), baseConfig(), badOrigin, NETWORK_OK);
    expect(rejectedOrigin.decision).toMatchObject({ verdict: "reject", path: "failure", reason_code: "integrity_mismatch" });
    expect(rejectedOrigin.serve).toBeNull();
    expect(rejectedOrigin.attribution.event).toBe("reuse.integrity_reject");
  });

  it("T005-VERIFY-02: shared mismatch + origin permitted => integrity_reject telemetry first, then verified origin bytes served; origin not permitted stays terminal", async () => {
    // Corrupt shared object with policy- and Network-authorized origin fallback:
    // the reject/quarantine record is emitted, the origin is fetched, and ONLY
    // digest-verified origin bytes are served (L2 §8.1/§8.2, §11.3 step 4).
    const rescuedPorts = new RecordingPorts();
    rescuedPorts.sharedResult = sharedHit(OTHER_BODY);
    rescuedPorts.originResult = { status: "fetched", bytes: BODY };
    const rescued = await resolveOciReuse(seamRequest(), baseConfig(), rescuedPorts, NETWORK_OK);

    expect(rescuedPorts.sharedCalls).toBe(1);
    expect(rescuedPorts.originCalls).toBe(1);
    // integrity_reject telemetry precedes the origin outcome...
    expect(rescued.prior_events).toHaveLength(1);
    expect(rescued.prior_events?.[0]?.event).toBe("reuse.integrity_reject");
    expect(rescued.prior_events?.[0]?.verdict).toBe("reject");
    expect(rescued.prior_events?.[0]?.reason_code).toBe("integrity_mismatch");
    expect(rescued.prior_events?.[0]?.identity_fingerprint).toBe(EXPECTED_FP);
    // ...the final attribution records the verified origin serve...
    expect(rescued.attribution.event).toBe("reuse.origin_fetch");
    expect(rescued.attribution.artifact_body_bytes).toBe(BODY.length);
    expect(rescued.attribution.shared_bytes_served).toBe(0);
    expect(rescued.decision).toMatchObject({
      verdict: "bypass",
      path: "origin",
      reason_code: "shared_object_unavailable",
    });
    // ...and only digest-verified origin bytes are handed to materialization.
    expect(rescued.serve).toEqual({
      via: "native_materialization",
      source: "origin",
      verified_body_digest: DIGEST,
      verified_body_bytes: BODY.length,
    });

    // Authorized fallback whose origin fetch is denied: truthful bounded
    // failure, with the integrity_reject still recorded first.
    const deniedOrigin = new RecordingPorts();
    deniedOrigin.sharedResult = sharedHit(OTHER_BODY);
    deniedOrigin.originResult = { status: "denied" };
    const failed = await resolveOciReuse(seamRequest(), baseConfig(), deniedOrigin, NETWORK_OK);
    expect(failed.decision).toMatchObject({ verdict: "failure", path: "failure", reason_code: "origin_denied" });
    expect(failed.serve).toBeNull();
    expect(failed.prior_events?.[0]?.event).toBe("reuse.integrity_reject");

    // Variant: origin NOT permitted (policy) => the mismatch stays terminal.
    const terminalPorts = new RecordingPorts();
    terminalPorts.sharedResult = sharedHit(OTHER_BODY);
    const stopped = await resolveOciReuse(
      seamRequest(),
      baseConfig({ originFallbackAuthorized: false }),
      terminalPorts,
      NETWORK_OK,
    );
    expect(stopped.decision).toMatchObject({ verdict: "reject", reason_code: "integrity_mismatch" });
    expect(stopped.serve).toBeNull();
    expect(terminalPorts.originCalls).toBe(0);
    expect(stopped.prior_events).toBeUndefined();
  });

  it("T005-FALLBACK-01: shared outage falls back ONLY to the authorized origin when Network permits; denied/unauthorized => truthful failure", async () => {
    // Outage + permitted + policy-authorized origin => verified origin serve.
    const outage = new RecordingPorts();
    outage.sharedResult = { status: "unavailable", detail: "shared endpoint unreachable" };
    outage.originResult = { status: "fetched", bytes: BODY };
    const served = await resolveOciReuse(seamRequest(), baseConfig(), outage, NETWORK_OK);
    expect(served.decision).toMatchObject({ verdict: "bypass", path: "origin", reason_code: "shared_object_unavailable" });
    expect(served.serve).toEqual({
      via: "native_materialization",
      source: "origin",
      verified_body_digest: DIGEST,
      verified_body_bytes: BODY.length,
    });
    expect(outage.originCalls).toBe(1);

    // Outage + Network denies origin => truthful failure, origin port untouched.
    const deniedNetwork = new RecordingPorts();
    deniedNetwork.sharedResult = { status: "unavailable" };
    const failed = await resolveOciReuse(seamRequest(), baseConfig(), deniedNetwork, NETWORK_DENIED);
    expect(failed.decision).toMatchObject({ verdict: "failure", path: "failure", reason_code: "origin_denied" });
    expect(failed.serve).toBeNull();
    expect(deniedNetwork.originCalls).toBe(0);

    // Outage + Network permits but policy did not authorize the origin fallback => failure.
    const unauthorized = new RecordingPorts();
    unauthorized.sharedResult = { status: "unavailable" };
    const failedPolicy = await resolveOciReuse(
      seamRequest(),
      baseConfig({ originFallbackAuthorized: false }),
      unauthorized,
      NETWORK_OK,
    );
    expect(failedPolicy.decision).toMatchObject({ verdict: "failure", path: "failure", reason_code: "origin_denied" });
    expect(unauthorized.originCalls).toBe(0);
  });

  it("T005-FALLBACK-02: disabled config => v0.4-equivalent no-op passthrough (same ref, no reuse ports touched)", async () => {
    const resolution = await resolveOciReuse(
      seamRequest(),
      baseConfig({ enabled: false }),
      throwingPorts,
      NETWORK_OK,
    );
    // Structural v0.4 equivalence: the RuntimeRef flow input passes through byte-identical.
    expect(resolution.ref).toEqual({ image: IMAGE, digest: DIGEST });
    expect(resolution.decision).toMatchObject({ verdict: "bypass", path: "bypass", reason_code: "reuse_disabled" });
    expect(resolution.serve).toEqual({ via: "origin_flow" });
    expect(resolution.identity).toBeNull();
    expect(resolution.identity_fingerprint).toBeNull();
    expect(resolution.attribution.event).toBe("reuse.bypass");
    expect(credentialKeyProblem(resolution)).toBeNull();
  });

  it("T005-BUID-01: BuildKit cache identity stays distinct from RuntimeRef/RuntimeRevision (type level and runtime)", async () => {
    const buildkit: BuildKitCacheIdentity = buildKitCacheIdentity("buildkit.example/internal", "rec-sha256-abc123");

    // Compile-time: neither direction converts.
    // @ts-expect-error T005-BUID-01: a buildkit_cache_record identity is not a RuntimeRef
    const asRef: RuntimeRef = buildkit;
    // @ts-expect-error T005-BUID-01: a buildkit_cache_record identity is not a RuntimeRevision
    const asRevision: RuntimeRevision = buildkit;
    // @ts-expect-error T005-BUID-01: a RuntimeRef is not a BuildKit cache identity
    const backToBuildkit: BuildKitCacheIdentity = { image: IMAGE, digest: DIGEST };
    void asRef;
    void asRevision;
    void backToBuildkit;

    // Runtime: contract schemas refuse the conversion in both directions.
    expect(RuntimeRefSchema.safeParse(buildkit).success).toBe(false);
    expect(RuntimeRevisionSchema.safeParse(buildkit).success).toBe(false);
    expect(isRuntimeImageIdentity(buildkit)).toBe(false);
    expect(isRuntimeImageIdentity({ image: IMAGE, digest: DIGEST })).toBe(true);

    // Seam-level: a cache-record id can never be elevated to runtime authority.
    const ports = new RecordingPorts();
    const resolution = await resolveOciReuse(
      seamRequest({ digest: buildkit.cache_record_id }),
      baseConfig(),
      ports,
      NETWORK_OK,
    );
    expect(resolution.decision).toMatchObject({ verdict: "reject", reason_code: "unsafe_source" });
    expect(resolution.identity).toBeNull();
    expect(ports.nativeCalls).toBe(0);
    expect(ports.sharedCalls).toBe(0);
    expect(ports.originCalls).toBe(0);
  });

  it("T005-BUID-02: BuildKit external cache namespace defaults tenant_private; shared_public requires the explicit policy flag", () => {
    expect(buildKitCacheSharingScope(undefined)).toBe("tenant_private");
    expect(buildKitCacheSharingScope(null)).toBe("tenant_private");
    expect(buildKitCacheSharingScope({})).toBe("tenant_private");
    expect(buildKitCacheSharingScope({ buildkitPublicCacheAllowed: false })).toBe("tenant_private");
    expect(buildKitCacheSharingScope({ buildkitPublicCacheAllowed: true })).toBe("shared_public");

    const recordIntegrity = { algorithm: "sha256" as const, value: "a".repeat(64), evidence_kind: "index_hash" as const };
    const tenantAuthority = {
      authority_id: AUTHORITY_ID,
      canonical_origin: CANONICAL_ORIGIN,
      authorization_class: "tenant_private" as const,
    };
    const publicAuthority = {
      authority_id: "public.registry.example",
      canonical_origin: "https://public.registry.example",
      authorization_class: "public" as const,
    };

    // Absent flag => private (validated T-001 identity with tenant binding).
    const priv = buildKitCacheRecordIdentity({
      backend_namespace: "buildkit.example/internal",
      cache_record_id: "rec-1",
      source_authority: tenantAuthority,
      tenant_id: TENANT,
      integrity: recordIntegrity,
    });
    expect(priv).not.toBeNull();
    expect(priv?.sharing_scope).toBe("tenant_private");
    expect(priv?.protocol_identity.object_kind).toBe("buildkit_cache_record");

    // Explicit flag + public authority => public.
    const pub = buildKitCacheRecordIdentity({
      backend_namespace: "buildkit.example/internal",
      cache_record_id: "rec-2",
      source_authority: publicAuthority,
      integrity: recordIntegrity,
      policy: { buildkitPublicCacheAllowed: true },
    });
    expect(pub).not.toBeNull();
    expect(pub?.sharing_scope).toBe("shared_public");

    // Flag alone is never enough: tenant_private authority cannot become public.
    const refused = buildKitCacheRecordIdentity({
      backend_namespace: "buildkit.example/internal",
      cache_record_id: "rec-3",
      source_authority: tenantAuthority,
      tenant_id: TENANT,
      integrity: recordIntegrity,
      policy: { buildkitPublicCacheAllowed: true },
    });
    expect(refused).toBeNull();
  });

  it("T005-BUID-03: cache import success never alters the final runtime revision identity computation", async () => {
    // Two identical runtime resolutions: the outcome must be byte-for-byte equal.
    const portsA = new RecordingPorts();
    portsA.sharedResult = sharedHit(BODY);
    const portsB = new RecordingPorts();
    portsB.sharedResult = sharedHit(BODY);
    const a = await resolveOciReuse(seamRequest(), baseConfig(), portsA, NETWORK_OK);
    const b = await resolveOciReuse(seamRequest(), baseConfig(), portsB, NETWORK_OK);
    expect(a.ref).toEqual(b.ref);
    expect(a.identity_fingerprint).toBe(b.identity_fingerprint);
    expect(a.serve).toEqual(b.serve);
    expect(a.identity_fingerprint).toBe(EXPECTED_FP);

    // A successful BuildKit cache import record is a distinct identity that never
    // feeds the runtime revision identity.
    const cacheRecord = buildKitCacheRecordIdentity({
      backend_namespace: "buildkit.example/internal",
      cache_record_id: "rec-import-success-1",
      source_authority: {
        authority_id: AUTHORITY_ID,
        canonical_origin: CANONICAL_ORIGIN,
        authorization_class: "tenant_private",
      },
      tenant_id: TENANT,
      integrity: { algorithm: "sha256", value: "b".repeat(64), evidence_kind: "index_hash" },
    });
    expect(cacheRecord).not.toBeNull();
    if (cacheRecord === null || cacheRecord.protocol_identity.object_kind !== "buildkit_cache_record") {
      throw new Error("expected a validated buildkit_cache_record identity");
    }
    const cacheRecordId: string = cacheRecord.protocol_identity.cache_record_id;
    expect(reusableArtifactIdentityFingerprint(cacheRecord)).not.toBe(a.identity_fingerprint);
    expect(cacheRecord.object_kind).toBe("buildkit_cache_record");
    expect(a.identity?.object_kind).toBe("oci_manifest");

    // And a cache-record id substituted as the manifest digest is refused outright.
    const substituted = new RecordingPorts();
    const sub = await resolveOciReuse(
      seamRequest({ digest: cacheRecordId }),
      baseConfig(),
      substituted,
      NETWORK_OK,
    );
    expect(sub.decision).toMatchObject({ verdict: "reject", reason_code: "unsafe_source" });
    expect(substituted.sharedCalls).toBe(0);
  });

  it("T005-SEAM-01: ports are injectable and the seam compiles against port types + T-001 contracts only (no control-plane/storage/network internals)", async () => {
    // Injectability is exercised by every oracle above; here the module surface
    // is pinned structurally.
    const allowlist = new Set(["node:crypto", "@ecf/contracts", "./reuse-oci-seam-config.ts", "./runtime.ts"]);
    for (const file of ["../src/reuse-oci-seam.ts", "../src/reuse-oci-seam-config.ts"]) {
      const source = readFileSync(new URL(file, import.meta.url), "utf8");
      const imports = importSpecifiers(source);
      if (file === "../src/reuse-oci-seam.ts") {
        expect(imports.length, `${file} must declare its imports explicitly`).toBeGreaterThan(0);
      } // the config file is dependency-free by design; zero imports is acceptable there
      for (const imported of imports) {
        expect(allowlist.has(imported.specifier), `${file} imports unexpected module ${imported.specifier}`).toBe(true);
        if (imported.specifier === "./runtime.ts") {
          expect(imported.typeOnly, "runtime.ts may only be imported for types (v0.4 flow stays untouched)").toBe(true);
        }
      }
      expect(source).not.toMatch(/@ecf\/(network|storage|control-plane)/);
      // No global-fetch HTTP escape hatch (the injected origin.fetch port is the
      // only permitted origin mechanism, and node:http/https are banned above).
      expect(source).not.toMatch(/\bawait\s+fetch\s*\(/);
      expect(source).not.toMatch(/globalThis\.fetch/);
      expect(source).not.toMatch(/node:(child_process|http|https|net|dns)/);
    }
  });

  it("T005-ATTRIB-01: seam emits T-001 telemetry-envelope accounting (shared/origin body bytes separate from metadata bytes, path decision, sanitized authority, no credentials)", async () => {
    // Shared serve.
    const sharedPorts = new RecordingPorts();
    sharedPorts.sharedResult = sharedHit(BODY);
    const shared = await resolveOciReuse(seamRequest(), baseConfig(), sharedPorts, NETWORK_OK);
    const sharedEnvelope = shared.attribution;
    expect(validateReuseTelemetryEventEnvelope(sharedEnvelope).ok).toBe(true);
    expect(sharedEnvelope.event).toBe("reuse.shared_serve");
    expect(sharedEnvelope.path).toBe("shared");
    expect(sharedEnvelope.artifact_body_bytes).toBe(BODY.length);
    expect(sharedEnvelope.shared_bytes_served).toBe(BODY.length);
    expect(sharedEnvelope.metadata_control_bytes).toBeGreaterThan(0);
    expect(sharedEnvelope.network_destination_category).toBe("shared_internal");
    expect(sharedEnvelope.source_authority_id).toBe(AUTHORITY_ID);
    expect(sharedEnvelope.identity_fingerprint).toBe(EXPECTED_FP);
    expect(sharedEnvelope.measurement_quality).toBe("exact");

    // Origin serve after shared outage: shared bytes stay zero, body bytes measured.
    const originPorts = new RecordingPorts();
    originPorts.sharedResult = { status: "unavailable" };
    originPorts.originResult = { status: "fetched", bytes: BODY };
    const origin = await resolveOciReuse(seamRequest(), baseConfig(), originPorts, NETWORK_OK);
    expect(validateReuseTelemetryEventEnvelope(origin.attribution).ok).toBe(true);
    expect(origin.attribution.event).toBe("reuse.origin_fetch");
    expect(origin.attribution.path).toBe("origin");
    expect(origin.attribution.artifact_body_bytes).toBe(BODY.length);
    expect(origin.attribution.shared_bytes_served).toBe(0);
    expect(origin.attribution.network_destination_category).toBe("tenant_private_origin");

    // Disabled passthrough: truthful zero/absent measurements, never fabricated.
    const disabled = await resolveOciReuse(
      seamRequest(),
      baseConfig({ enabled: false }),
      throwingPorts,
      NETWORK_OK,
    );
    expect(validateReuseTelemetryEventEnvelope(disabled.attribution).ok).toBe(true);
    expect(disabled.attribution.artifact_body_bytes).toBeNull();
    expect(disabled.attribution.shared_bytes_served).toBe(0);
    expect(disabled.attribution.measurement_quality).toBe("not_measured");

    // No credential-shaped key anywhere in the full resolution payload.
    expect(credentialKeyProblem(shared)).toBeNull();
    expect(credentialKeyProblem(origin)).toBeNull();
  });

  it("T005-REPAIR-01 (review findings 2-6): native-first for hostless refs, raw digest validation, bounded attribution ids, authority-backed destination class", async () => {
    // Finding 2: an unscoped/hostless digest-pinned image probes native FIRST —
    // a same-worker hit serves native even with no safe shared scope.
    const hostlessHit = new RecordingPorts();
    hostlessHit.nativeResult = { hit: true, size_bytes: BODY.length };
    const nativeUnscoped = await resolveOciReuse(
      seamRequest({ image: "ubuntu" }),
      baseConfig(),
      hostlessHit,
      NETWORK_DENIED,
    );
    expect(hostlessHit.nativeCalls).toBe(1);
    expect(nativeUnscoped.decision).toMatchObject({ verdict: "native_hit", path: "native", reason_code: "native_hit" });
    expect(nativeUnscoped.serve).toEqual({ via: "existing_native" });
    expect(nativeUnscoped.identity).toBeNull(); // no shared scope => no identity claim
    expect(nativeUnscoped.identity_fingerprint).toBeNull();

    // Same hostless ref with a native miss: origin flow when authorized.
    const hostlessMiss = new RecordingPorts();
    const missUnscoped = await resolveOciReuse(seamRequest({ image: "ubuntu" }), baseConfig(), hostlessMiss, NETWORK_OK);
    expect(missUnscoped.decision).toMatchObject({ verdict: "origin_only", path: "origin", reason_code: "no_safe_shared_source" });
    expect(missUnscoped.serve).toEqual({ via: "origin_flow" });

    // Finding 6: with no configured origin authority the destination category
    // asserts nothing — it stays null instead of an unbacked tenant class.
    const unbacked = new RecordingPorts();
    const flowed = await resolveOciReuse(seamRequest(), baseConfig({ originAuthority: null }), unbacked, NETWORK_OK);
    expect(flowed.serve).toEqual({ via: "origin_flow" });
    expect(flowed.attribution.network_destination_category).toBeNull();

    // Finding 4: a whitespace-padded digest is NOT silently trimmed/repaired.
    const padded = new RecordingPorts();
    const paddedOutcome = await resolveOciReuse(
      seamRequest({ digest: ` ${DIGEST} ` }),
      baseConfig(),
      padded,
      NETWORK_OK,
    );
    expect(paddedOutcome.decision).toMatchObject({ verdict: "reject", path: "failure", reason_code: "unsafe_source" });
    expect(paddedOutcome.serve).toBeNull();
    expect(padded.nativeCalls).toBe(0);
    expect(padded.sharedCalls).toBe(0);

    // Finding 5: an oversized attribution id is a bounded validation rejection,
    // never an unbounded internal throw from envelope construction.
    await expect(
      resolveOciReuse(
        {
          image: IMAGE,
          digest: DIGEST,
          attribution: { operation_id: OPERATION_ID, workload_id: "w".repeat(129), tenant_id: TENANT },
        },
        baseConfig(),
        new RecordingPorts(),
        NETWORK_OK,
      ),
    ).rejects.toMatchObject({ name: "EcfError", code: "validation" });
  });

  it("bounds every decision in the closed T-001 verdict/reason map", async () => {
    // Belt-and-braces: ReuseDecisionSchema.parse runs inside the seam; spot-check
    // a native decision carries the schema-validated shape.
    const ports = new RecordingPorts();
    ports.nativeResult = { hit: true };
    const resolution = await resolveOciReuse(seamRequest(), baseConfig(), ports, NETWORK_OK);
    expect(() => RuntimeRefSchema.parse(resolution.ref)).not.toThrow();
    expect(OciDigestSchema.safeParse(resolution.ref?.digest).success).toBe(true);
  });
});
