/**
 * T-001 Shared reusable-artifact contract tests — one block per oracle id in
 * the pinned Execution Pack (#182-comment-5973652140). Pure contract
 * fixtures/predicates; proves no storage, catalog, network, resolver or
 * telemetry emission behavior exists at this layer.
 */
import { describe, expect, it } from "vitest";
import {
  RESOURCE_REUSE_CONTRACT_VERSION,
  REUSE_VERDICT_REASONS,
  ReuseDecisionSchema,
  ReuseReasonSchema,
  ReuseTelemetryEventTypeSchema,
  ReusableArtifactIdentityRejectionCodeSchema,
  reusableArtifactIdentityFingerprint,
  validateReusableArtifactIdentity,
  validateReuseTelemetryEventEnvelope,
  type ReuseReason,
  type ReuseTelemetryEventType,
  type ReuseVerdict,
} from "../src/resource-reuse.ts";
import {
  CHK001_CONTRACT_VERSION,
  ENV003_NETWORK_ENFORCER,
  ENV003_OCI_RUNTIME,
  IdSchema,
  RESOURCE_REUSE_CONTRACT_VERSION as INDEX_EXPORTED_VERSION,
  WORKSPACE_CONTRACT_VERSION,
} from "../src/index.ts";

const SHA_A = "a".repeat(64);
const SHA_B = "b".repeat(64);
const SHA_C = "c".repeat(64);
const SHA512 = "d".repeat(128);

function makeOciIdentity(overrides: Record<string, unknown> = {}) {
  return {
    contract_version: RESOURCE_REUSE_CONTRACT_VERSION,
    ecosystem: "oci",
    object_kind: "oci_manifest",
    source_authority: {
      authority_id: "dockerhub",
      canonical_origin: "https://registry-1.docker.io",
      authorization_class: "public",
    },
    protocol_identity: {
      object_kind: "oci_manifest",
      digest: `sha256:${SHA_A}`,
      media_type: "application/vnd.oci.image.manifest.v1+json",
    },
    integrity: { algorithm: "sha256", value: SHA_A, evidence_kind: "digest" },
    sharing_scope: "shared_public",
    media_type: "application/vnd.oci.image.manifest.v1+json",
    size_bytes: 1234,
    ...overrides,
  };
}

function makeTenantPrivateOciIdentity(overrides: Record<string, unknown> = {}) {
  return makeOciIdentity({
    source_authority: {
      authority_id: "harbor.acme",
      canonical_origin: "https://harbor.acme.example",
      authorization_class: "tenant_private",
    },
    sharing_scope: "tenant_private",
    tenant_id: "tenant-a",
    ...overrides,
  });
}

function makeNpmIdentity(overrides: Record<string, unknown> = {}) {
  return {
    contract_version: RESOURCE_REUSE_CONTRACT_VERSION,
    ecosystem: "npm",
    object_kind: "npm_tarball",
    source_authority: {
      authority_id: "npmjs",
      canonical_origin: "https://registry.npmjs.org",
      authorization_class: "public",
    },
    protocol_identity: {
      object_kind: "npm_tarball",
      package_name: "lodash",
      package_version: "4.17.21",
      resolved_tarball_url: "https://registry.npmjs.org/lodash/-/lodash-4.17.21.tgz",
    },
    integrity: { algorithm: "sha512", value: SHA512, evidence_kind: "lock_integrity" },
    sharing_scope: "shared_public",
    ...overrides,
  };
}

function makePypiIdentity(overrides: Record<string, unknown> = {}) {
  return {
    contract_version: RESOURCE_REUSE_CONTRACT_VERSION,
    ecosystem: "pypi",
    object_kind: "pypi_wheel",
    source_authority: {
      authority_id: "pypi",
      canonical_origin: "https://pypi.org",
      authorization_class: "public",
    },
    protocol_identity: {
      object_kind: "pypi_wheel",
      project: "certifi",
      package_version: "2024.2.2",
      distribution_filename: "certifi-2024.2.2-py3-none-any.whl",
      resolved_file_url: "https://pypi.org/packages/py3/c/certifi/certifi-2024.2.2-py3-none-any.whl",
    },
    integrity: { algorithm: "sha256", value: SHA_C, evidence_kind: "index_hash" },
    sharing_scope: "shared_public",
    ...overrides,
  };
}

function makeEnvelope(overrides: Record<string, unknown> = {}) {
  return {
    contract_version: RESOURCE_REUSE_CONTRACT_VERSION,
    event: "reuse.shared_serve",
    timestamp: "2026-10-04T00:00:00Z",
    operation_id: "op-1",
    workload_id: "workload-1",
    tenant_id: "tenant-a",
    ecosystem: "npm",
    object_kind: "npm_tarball",
    identity_fingerprint: SHA_A,
    source_authority_id: "npmjs",
    sharing_scope: "shared_public",
    locality: { node_id: "node-1", agent_incarnation_id: "agent-inc-1" },
    path: "shared",
    verdict: "shared_lookup_hit",
    reason_code: "shared_object_available",
    metadata_control_bytes: 512,
    artifact_body_bytes: 4096,
    shared_bytes_served: 4096,
    native_local_bytes_observed: null,
    physical_retained_delta_bytes: 4096,
    current_measured_physical_bytes: 1048576,
    network_destination_category: "shared_internal",
    budget_verdict: "within_budget",
    measurement_quality: "exact",
    ...overrides,
  };
}

describe("T001-ID reusable artifact identity", () => {
  it("T001-ID-01: valid shared_public OCI identity parses and fingerprints deterministically", () => {
    const first = validateReusableArtifactIdentity(makeOciIdentity());
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.identity.object_kind).toBe("oci_manifest");
    expect(first.identity.sharing_scope).toBe("shared_public");
    expect(first.fingerprint).toMatch(/^[0-9a-f]{64}$/);

    const second = validateReusableArtifactIdentity(makeOciIdentity());
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.fingerprint).toBe(first.fingerprint);
    expect(second.canonical_json).toBe(first.canonical_json);
    expect(reusableArtifactIdentityFingerprint(first.identity)).toBe(first.fingerprint);
  });

  it("T001-ID-02: same body integrity under two different source authorities yields distinct fingerprints", () => {
    const viaRegistryA = validateReusableArtifactIdentity(makeOciIdentity());
    const viaRegistryB = validateReusableArtifactIdentity(
      makeOciIdentity({
        source_authority: {
          authority_id: "mirror.example",
          canonical_origin: "https://mirror.example",
          authorization_class: "public",
        },
      }),
    );
    expect(viaRegistryA.ok && viaRegistryB.ok).toBe(true);
    if (!viaRegistryA.ok || !viaRegistryB.ok) return;
    expect(viaRegistryB.fingerprint).not.toBe(viaRegistryA.fingerprint);
  });

  it("T001-ID-03: same digest in tenant_private scopes for different tenants yields distinct fingerprints", () => {
    const tenantA = validateReusableArtifactIdentity(makeTenantPrivateOciIdentity({ tenant_id: "tenant-a" }));
    const tenantB = validateReusableArtifactIdentity(makeTenantPrivateOciIdentity({ tenant_id: "tenant-b" }));
    expect(tenantA.ok && tenantB.ok).toBe(true);
    if (!tenantA.ok || !tenantB.ok) return;
    expect(tenantB.fingerprint).not.toBe(tenantA.fingerprint);
    expect(tenantB.canonical_json).not.toBe(tenantA.canonical_json);
    // Byte equality never grants cross-tenant authority: nothing in the contract
    // output entitles tenant-b to tenant-a's object for the same digest.
    expect(tenantB.canonical_json).toContain('"tenant_id":"tenant-b"');
  });

  it("T001-ID-04: tenant_private without tenant_id rejects with tenant_required", () => {
    const result = validateReusableArtifactIdentity(makeTenantPrivateOciIdentity({ tenant_id: undefined }));
    expect(result).toMatchObject({ ok: false, code: "tenant_required" });
  });

  it("T001-ID-05: shared_public with a tenant_private source authorization class rejects", () => {
    const result = validateReusableArtifactIdentity(makeOciIdentity({
      source_authority: {
        authority_id: "harbor.acme",
        canonical_origin: "https://harbor.acme.example",
        authorization_class: "tenant_private",
      },
    }));
    expect(result).toMatchObject({ ok: false, code: "public_scope_not_authorized" });
  });

  it("T001-ID-06: credentials and query-secret authorities reject; valid canonical authority stays sanitized", () => {
    const userinfo = validateReusableArtifactIdentity(makeOciIdentity({
      source_authority: {
        authority_id: "private",
        canonical_origin: "https://user:hunter2@registry.private.example",
        authorization_class: "tenant_private",
      },
      sharing_scope: "tenant_private",
      tenant_id: "tenant-a",
    }));
    expect(userinfo).toMatchObject({ ok: false, code: "unsafe_source_authority" });

    const querySecret = validateReusableArtifactIdentity(makeOciIdentity({
      source_authority: {
        authority_id: "signed",
        canonical_origin: "https://registry.private.example?X-Amz-Signature=abcdef0123456789",
        authorization_class: "public",
      },
    }));
    expect(querySecret).toMatchObject({ ok: false, code: "unsafe_source_authority" });

    const ok = validateReusableArtifactIdentity(makeOciIdentity());
    expect(ok.ok).toBe(true);
    if (!ok.ok) return;
    expect(ok.canonical_json).toContain("https://registry-1.docker.io");
    expect(ok.canonical_json).not.toContain("hunter2");
    expect(ok.canonical_json).not.toContain("?");
  });

  it("T001-ID-07: ecosystem/protocol identity mismatch rejects", () => {
    const npmEcosystemWithOciIdentity = validateReusableArtifactIdentity(makeNpmIdentity({
      object_kind: "oci_manifest",
      protocol_identity: { object_kind: "oci_manifest", digest: `sha256:${SHA_A}` },
    }));
    expect(npmEcosystemWithOciIdentity).toMatchObject({ ok: false, code: "ecosystem_protocol_mismatch" });

    const declaredKindMismatch = validateReusableArtifactIdentity(makeNpmIdentity({
      protocol_identity: {
        object_kind: "npm_tarball",
        package_name: "left-pad",
        package_version: "1.3.0",
        resolved_tarball_url: "https://registry.npmjs.org/left-pad/-/left-pad-1.3.0.tgz",
      },
      object_kind: "pypi_wheel",
    }));
    expect(declaredKindMismatch).toMatchObject({ ok: false, code: "ecosystem_protocol_mismatch" });
  });

  it("T001-ID-08: name/version, OCI digest or filename alone cannot form a validated identity without integrity evidence", () => {
    const npmWithoutIntegrity = validateReusableArtifactIdentity(makeNpmIdentity({ integrity: undefined }));
    expect(npmWithoutIntegrity).toMatchObject({ ok: false, code: "missing_or_untrusted_integrity" });

    const ociWithoutIntegrity = validateReusableArtifactIdentity(makeOciIdentity({ integrity: undefined }));
    expect(ociWithoutIntegrity).toMatchObject({ ok: false, code: "missing_or_untrusted_integrity" });

    const pypiWithoutIntegrity = validateReusableArtifactIdentity(makePypiIdentity({ integrity: undefined }));
    expect(pypiWithoutIntegrity).toMatchObject({ ok: false, code: "missing_or_untrusted_integrity" });
  });

  it("T001-ID-09: npm identity preserves registry authority + exact tarball identity + integrity through canonicalization", () => {
    const result = validateReusableArtifactIdentity(makeNpmIdentity());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.identity.source_authority).toEqual({
      authority_id: "npmjs",
      canonical_origin: "https://registry.npmjs.org",
      authorization_class: "public",
    });
    expect(result.identity.protocol_identity).toMatchObject({
      object_kind: "npm_tarball",
      package_name: "lodash",
      package_version: "4.17.21",
      resolved_tarball_url: "https://registry.npmjs.org/lodash/-/lodash-4.17.21.tgz",
    });
    expect(result.identity.integrity).toEqual({
      algorithm: "sha512",
      value: SHA512,
      evidence_kind: "lock_integrity",
    });
    expect(result.canonical_json).toContain("https://registry.npmjs.org/lodash/-/lodash-4.17.21.tgz");
    expect(result.canonical_json).toContain('"authority_id":"npmjs"');

    // Source authority survives canonicalization: swapping it changes the fingerprint.
    const otherAuthority = validateReusableArtifactIdentity(makeNpmIdentity({
      source_authority: {
        authority_id: "private-npm",
        canonical_origin: "https://npm.acme.example",
        authorization_class: "tenant_private",
      },
      sharing_scope: "tenant_private",
      tenant_id: "tenant-a",
      protocol_identity: {
        object_kind: "npm_tarball",
        package_name: "lodash",
        package_version: "4.17.21",
        resolved_tarball_url: "https://npm.acme.example/lodash/-/lodash-4.17.21.tgz",
      },
    }));
    expect(otherAuthority.ok).toBe(true);
    if (!otherAuthority.ok) return;
    expect(otherAuthority.fingerprint).not.toBe(result.fingerprint);
  });

  it("T001-ID-10: PyPI identity preserves index authority + normalized project/file identity; npm assumptions absent", () => {
    const result = validateReusableArtifactIdentity(makePypiIdentity());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.identity.source_authority).toEqual({
      authority_id: "pypi",
      canonical_origin: "https://pypi.org",
      authorization_class: "public",
    });
    expect(result.identity.protocol_identity).toMatchObject({
      object_kind: "pypi_wheel",
      project: "certifi",
      package_version: "2024.2.2",
      distribution_filename: "certifi-2024.2.2-py3-none-any.whl",
    });
    expect(result.canonical_json).toContain("certifi-2024.2.2-py3-none-any.whl");
    expect(result.canonical_json).not.toContain("npm_tarball");
    expect(result.canonical_json).not.toContain("resolved_tarball_url");
    expect(result.canonical_json).not.toContain('"lodash"');
  });

  it("T001-ID-11: OCI mutable tag is not accepted as immutable protocol identity", () => {
    const tagged = validateReusableArtifactIdentity(makeOciIdentity({
      protocol_identity: { object_kind: "oci_manifest", tag: "latest" },
    }));
    expect(tagged).toMatchObject({ ok: false, code: "mutable_reference_not_immutable_identity" });

    const taggedWithIntegrity = validateReusableArtifactIdentity(makeOciIdentity({
      protocol_identity: { object_kind: "oci_manifest", tag: "v1.2.3" },
    }));
    expect(taggedWithIntegrity).toMatchObject({ ok: false, code: "mutable_reference_not_immutable_identity" });

    // npm dist-tag / range versions are mutable references too.
    const distTag = validateReusableArtifactIdentity(makeNpmIdentity({
      protocol_identity: {
        object_kind: "npm_tarball",
        package_name: "lodash",
        package_version: "latest",
        resolved_tarball_url: "https://registry.npmjs.org/lodash/-/lodash-4.17.21.tgz",
      },
    }));
    expect(distTag).toMatchObject({ ok: false, code: "mutable_reference_not_immutable_identity" });

    const versionRange = validateReusableArtifactIdentity(makeNpmIdentity({
      protocol_identity: {
        object_kind: "npm_tarball",
        package_name: "lodash",
        package_version: "^4.17.0",
        resolved_tarball_url: "https://registry.npmjs.org/lodash/-/lodash-4.17.21.tgz",
      },
    }));
    expect(versionRange).toMatchObject({ ok: false, code: "mutable_reference_not_immutable_identity" });
  });
});

describe("T001-CANON canonicalization", () => {
  it("T001-CANON-01: fingerprint is stable under property insertion order and sensitive to authority/scope/tenant/protocol/integrity", () => {
    const reordered = validateReusableArtifactIdentity({
      size_bytes: 1234,
      media_type: "application/vnd.oci.image.manifest.v1+json",
      sharing_scope: "shared_public",
      integrity: { algorithm: "sha256", value: SHA_A, evidence_kind: "digest" },
      protocol_identity: {
        media_type: "application/vnd.oci.image.manifest.v1+json",
        digest: `sha256:${SHA_A}`,
        object_kind: "oci_manifest",
      },
      source_authority: {
        authorization_class: "public",
        canonical_origin: "https://registry-1.docker.io",
        authority_id: "dockerhub",
      },
      object_kind: "oci_manifest",
      ecosystem: "oci",
      contract_version: RESOURCE_REUSE_CONTRACT_VERSION,
    });
    const baseline = validateReusableArtifactIdentity(makeOciIdentity());
    expect(baseline.ok && reordered.ok).toBe(true);
    if (!baseline.ok || !reordered.ok) return;
    expect(reordered.fingerprint).toBe(baseline.fingerprint);

    const changedAuthority = validateReusableArtifactIdentity(makeOciIdentity({
      source_authority: {
        authority_id: "dockerhub-alt",
        canonical_origin: "https://registry-1.docker.io",
        authorization_class: "public",
      },
    }));
    const changedScope = validateReusableArtifactIdentity(makeOciIdentity({ sharing_scope: "local_ephemeral" }));
    const changedTenant = validateReusableArtifactIdentity(makeTenantPrivateOciIdentity({ tenant_id: "tenant-b" }));
    const changedProtocol = validateReusableArtifactIdentity(makeOciIdentity({
      protocol_identity: { object_kind: "oci_manifest", digest: `sha256:${SHA_B}` },
      integrity: { algorithm: "sha256", value: SHA_B, evidence_kind: "digest" },
    }));
    const changedIntegrity = validateReusableArtifactIdentity(makeOciIdentity({
      integrity: { algorithm: "sha256", value: SHA_A, evidence_kind: "verified_body_hash" },
    }));
    for (const variant of [changedAuthority, changedScope, changedTenant, changedProtocol, changedIntegrity]) {
      expect(variant.ok).toBe(true);
      if (!variant.ok) return;
      expect(variant.fingerprint).not.toBe(baseline.fingerprint);
    }
  });
});

describe("T001-VERDICT bounded verdict/reason contract", () => {
  function isAllowed(verdict: ReuseVerdict, reason: ReuseReason): boolean {
    return REUSE_VERDICT_REASONS[verdict].includes(reason);
  }

  it("T001-VERDICT-01: verdict/reason families are closed, cover shared lookup/origin-only/bypass/reject/failure, and invent no source authority", () => {
    const verdicts = Object.keys(REUSE_VERDICT_REASONS) as ReuseVerdict[];
    for (const verdict of verdicts) {
      expect(REUSE_VERDICT_REASONS[verdict].length).toBeGreaterThan(0);
      for (const reason of REUSE_VERDICT_REASONS[verdict]) {
        expect(ReuseReasonSchema.options).toContain(reason);
      }
    }
    const usedReasons = new Set(verdicts.flatMap((verdict) => [...REUSE_VERDICT_REASONS[verdict]]));
    expect([...usedReasons].sort()).toEqual([...ReuseReasonSchema.options].sort());

    expect(isAllowed("shared_lookup_hit", "shared_object_available")).toBe(true);
    expect(isAllowed("shared_lookup_miss", "shared_object_missing")).toBe(true);
    expect(isAllowed("origin_only", "no_safe_shared_source")).toBe(true);
    expect(isAllowed("bypass", "reuse_disabled")).toBe(true);
    expect(isAllowed("reject", "integrity_mismatch")).toBe(true);
    expect(isAllowed("failure", "auth_failure")).toBe(true);
    expect(isAllowed("shared_lookup_hit", "integrity_mismatch")).toBe(false);
    expect(isAllowed("reject", "shared_object_available")).toBe(false);

    const hit = ReuseDecisionSchema.safeParse({ verdict: "shared_lookup_hit", path: "shared", reason_code: "shared_object_available" });
    expect(hit.success).toBe(true);
    const silentReject = ReuseDecisionSchema.safeParse({ verdict: "reject", path: "failure", reason_code: null });
    expect(silentReject.success).toBe(false);
    const silentFailure = ReuseDecisionSchema.safeParse({ verdict: "failure", path: "failure", reason_code: null });
    expect(silentFailure.success).toBe(false);
    const plainNativeHit = ReuseDecisionSchema.safeParse({ verdict: "native_hit", path: "native", reason_code: null });
    expect(plainNativeHit.success).toBe(true);
    // No invented source authority: the decision contract carries no fallback/source-selection field.
    const inventedSource = ReuseDecisionSchema.safeParse({
      verdict: "reject",
      path: "failure",
      reason_code: "integrity_mismatch",
      fallback_source: "https://mirror.example",
    });
    expect(inventedSource.success).toBe(false);
  });
});

describe("T001-EVENT telemetry / accounting envelope", () => {
  it("T001-EVENT-01: envelope accepts exactly the Frozen L2 §12.1 event family and safe accounting fields", () => {
    const frozenEventFamily: ReuseTelemetryEventType[] = [
      "reuse.requested",
      "reuse.native_observed",
      "reuse.resolution_required",
      "reuse.shared_lookup",
      "reuse.shared_serve",
      "reuse.shared_miss",
      "reuse.origin_decision",
      "reuse.origin_fetch",
      "reuse.admission",
      "reuse.bypass",
      "reuse.integrity_reject",
      "reuse.auth_reject",
      "reuse.policy_reject",
      "reuse.evict",
      "reuse.refetch_after_eviction",
      "reuse.storage_snapshot",
    ];
    expect([...ReuseTelemetryEventTypeSchema.options]).toEqual(frozenEventFamily);

    for (const event of frozenEventFamily) {
      const result = validateReuseTelemetryEventEnvelope(makeEnvelope({ event }));
      expect(result.ok).toBe(true);
    }

    // Scope-wide snapshot/eviction events stay truthful with nullable identity fields.
    const snapshot = validateReuseTelemetryEventEnvelope(makeEnvelope({
      event: "reuse.storage_snapshot",
      ecosystem: null,
      object_kind: null,
      identity_fingerprint: null,
      source_authority_id: null,
      sharing_scope: null,
      eviction_reason: "storage_pressure",
      measurement_quality: "observed",
    }));
    expect(snapshot.ok).toBe(true);
  });

  it("T001-EVENT-02: envelope schemas are strict with no credential/auth-header/raw-body escape hatch", () => {
    const arbitraryMetadata = validateReuseTelemetryEventEnvelope(makeEnvelope({
      metadata: { anything: "goes", password: "hunter2" },
    }));
    expect(arbitraryMetadata).toMatchObject({ ok: false, code: "invalid_schema" });

    const authHeader = validateReuseTelemetryEventEnvelope(makeEnvelope({
      authorization: "Bearer eyJhbGciOiJIUzI1NiJ9.abc.def",
    }));
    expect(authHeader).toMatchObject({ ok: false, code: "invalid_schema" });

    const rawBody = validateReuseTelemetryEventEnvelope(makeEnvelope({
      artifact_body: "-----BEGIN RSA PRIVATE KEY-----",
    }));
    expect(rawBody).toMatchObject({ ok: false, code: "invalid_schema" });

    const unknownLocalityField = validateReuseTelemetryEventEnvelope(makeEnvelope({
      locality: { node_id: "node-1", registry_credential: "secret" },
    }));
    expect(unknownLocalityField).toMatchObject({ ok: false, code: "invalid_schema" });
  });

  it("T001-EVENT-03: unavailable measurements stay not_measured/null and never coerce to zero", () => {
    const unmeasured = validateReuseTelemetryEventEnvelope(makeEnvelope({
      event: "reuse.requested",
      path: "origin",
      verdict: "origin_only",
      reason_code: "reuse_policy_not_eligible",
      artifact_body_bytes: null,
      native_local_bytes_observed: null,
      physical_retained_delta_bytes: null,
      current_measured_physical_bytes: null,
      measurement_quality: "not_measured",
      budget_verdict: "not_evaluated",
    }));
    expect(unmeasured.ok).toBe(true);
    if (!unmeasured.ok) return;
    expect(unmeasured.envelope.artifact_body_bytes).toBeNull();
    expect(unmeasured.envelope.native_local_bytes_observed).toBeNull();
    expect(unmeasured.envelope.current_measured_physical_bytes).toBeNull();
    expect(unmeasured.envelope.measurement_quality).toBe("not_measured");

    const negative = validateReuseTelemetryEventEnvelope(makeEnvelope({ artifact_body_bytes: -4096 }));
    expect(negative).toMatchObject({ ok: false, code: "invalid_measurement" });

    const fractional = validateReuseTelemetryEventEnvelope(makeEnvelope({ shared_bytes_served: 1.5 }));
    expect(fractional).toMatchObject({ ok: false, code: "invalid_measurement" });

    // Eviction reclaiming bytes is a legitimate negative accounting delta.
    const evictionDelta = validateReuseTelemetryEventEnvelope(makeEnvelope({
      event: "reuse.evict",
      path: "failure",
      verdict: "reject",
      reason_code: "integrity_mismatch",
      eviction_reason: "storage_pressure",
      physical_retained_delta_bytes: -4096,
    }));
    expect(evictionDelta.ok).toBe(true);
  });
});

describe("T001-COMPAT v0.4 additive-only compatibility", () => {
  it("T001-COMPAT-01: existing v0.4 exports (including environment-command.ts) remain importable and unchanged", () => {
    expect(CHK001_CONTRACT_VERSION).toBe("0.4.0-chk001-r1");
    expect(WORKSPACE_CONTRACT_VERSION).toBe("0.4.0-workspace-r1");
    expect(ENV003_OCI_RUNTIME).toBe("net001-gated-oci");
    expect(ENV003_NETWORK_ENFORCER).toBe("n001-netns-nft");
    expect(IdSchema.parse("checkpoint-1")).toBe("checkpoint-1");
    // The single additive T-001 export is present on the shared index.
    expect(INDEX_EXPORTED_VERSION).toBe(RESOURCE_REUSE_CONTRACT_VERSION);
    expect(ReusableArtifactIdentityRejectionCodeSchema.options).toEqual([
      "invalid_schema",
      "unsupported_ecosystem_or_object_kind",
      "ecosystem_protocol_mismatch",
      "unsafe_source_authority",
      "missing_or_untrusted_integrity",
      "mutable_reference_not_immutable_identity",
      "tenant_required",
      "public_scope_not_authorized",
      "invalid_measurement",
    ]);
  });
});
