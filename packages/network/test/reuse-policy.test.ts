/**
 * T-004 reuse policy decision tests (Frozen L2 §8 state machine / §8.2 outcome
 * table / §8.3 equivalence rule, §10 Network authority, §11 security).
 *
 * Deterministic oracle matrix for issue #172: hit/miss/outage/denial/auth/
 * integrity/mutable-reference/budget. The decision vocabulary is exactly the
 * T-001 closed enums (ReuseVerdict/ReuseReason/ReusePath) — every oracle
 * asserts its decision against `ReuseDecisionSchema` so no parallel vocabulary
 * can creep in.
 */
import { describe, expect, it } from "vitest";
import {
  RESOURCE_REUSE_CONTRACT_VERSION,
  ReuseDecisionSchema,
  categoryAllowedByClass,
  isReuseVerdictReasonAllowed,
  validateReusableArtifactIdentity,
  type DestinationCategory,
  type EgressClass,
  type ReuseSourceAuthority,
  type ValidatedReusableArtifactIdentity,
} from "@ecf/contracts";
import {
  evaluateReusePolicy,
  type ReuseDecisionInputSpec,
  type ReuseDecisionOutput,
  type ReuseNetworkContextInput,
} from "../src/reuse-policy.ts";

// ---------------------------------------------------------------------------
// Fixtures (identities are built through the real T-001 validator)
// ---------------------------------------------------------------------------

const SHA512_HEX = "a".repeat(128);

const AUTHORITY_PUBLIC: ReuseSourceAuthority = {
  authority_id: "npm-registry-public",
  canonical_origin: "https://registry.npmjs.example",
  authorization_class: "public",
};

const AUTHORITY_TENANT: ReuseSourceAuthority = {
  authority_id: "npm-acme-private",
  canonical_origin: "https://npm.acme.internal",
  authorization_class: "tenant_private",
};

function buildIdentity(input: unknown): ValidatedReusableArtifactIdentity {
  const result = validateReusableArtifactIdentity(input);
  if (!result.ok) throw new Error(`fixture identity rejected: ${result.code}: ${result.reason}`);
  return result.identity;
}

function npmPublicIdentity(): ValidatedReusableArtifactIdentity {
  return buildIdentity({
    contract_version: RESOURCE_REUSE_CONTRACT_VERSION,
    ecosystem: "npm",
    object_kind: "npm_tarball",
    source_authority: AUTHORITY_PUBLIC,
    protocol_identity: {
      object_kind: "npm_tarball",
      package_name: "left-pad",
      package_version: "1.3.0",
      resolved_tarball_url: "https://registry.npmjs.example/left-pad/-/left-pad-1.3.0.tgz",
    },
    integrity: { algorithm: "sha512", value: SHA512_HEX, evidence_kind: "lock_integrity" },
    sharing_scope: "shared_public",
    tenant_id: null,
    size_bytes: 4096,
  });
}

function npmTenantIdentity(tenantId: string): ValidatedReusableArtifactIdentity {
  return buildIdentity({
    contract_version: RESOURCE_REUSE_CONTRACT_VERSION,
    ecosystem: "npm",
    object_kind: "npm_tarball",
    source_authority: AUTHORITY_TENANT,
    protocol_identity: {
      object_kind: "npm_tarball",
      package_name: "@acme/core",
      package_version: "2.1.0",
      resolved_tarball_url: "https://npm.acme.internal/@acme/core/-/core-2.1.0.tgz",
    },
    integrity: { algorithm: "sha512", value: SHA512_HEX, evidence_kind: "lock_integrity" },
    sharing_scope: "tenant_private",
    tenant_id: tenantId,
    size_bytes: 8192,
  });
}

const ENABLED_CONFIG = { enabled: true };

const OK_BUDGET = {
  allowed: true,
  action: null,
  reason: null,
  remaining_bytes: null,
  remaining_cost: null,
} as const;

const OVER_BUDGET = {
  allowed: false,
  action: "deny" as const,
  reason: "external bytes over budget",
  remaining_bytes: 0,
  remaining_cost: null,
};

/** Classification via the frozen contracts rule (no hand-baked booleans). */
function endpoint(category: DestinationCategory, cls: EgressClass = "registries") {
  return { category, allowed: categoryAllowedByClass(cls, category) };
}

function baseInput(overrides: Partial<ReuseDecisionInputSpec> = {}): ReuseDecisionInputSpec {
  return {
    operation_id: "op-1",
    workload_id: "wl-1",
    requester_tenant_id: null,
    identity: npmPublicIdentity(),
    source_authority: null,
    native_hit: false,
    policy_bypass: false,
    reference_resolution: "immutable",
    shared_availability: "available",
    shared_object_state: "present",
    origin_status: "ready",
    reuse_value_estimate: null,
    metadata_control_bytes: 0,
    artifact_body_bytes: null,
    source_statistics: null,
    ...overrides,
  };
}

function baseNetwork(overrides: Partial<ReuseNetworkContextInput> = {}): ReuseNetworkContextInput {
  return {
    egress_class: "registries",
    shared_endpoint: endpoint("npm_proxy"),
    origin_endpoint: endpoint("registered_dependency_source"),
    budget_verdict: OK_BUDGET,
    equivalence_member_endpoints: {},
    ...overrides,
  };
}

/** Every oracle decision must be a valid T-001 closed verdict/reason pair. */
function expectBoundedDecision(out: ReuseDecisionOutput): void {
  const parsed = ReuseDecisionSchema.parse(out.decision);
  if (parsed.reason_code != null) {
    expect(isReuseVerdictReasonAllowed(parsed.verdict, parsed.reason_code)).toBe(true);
  } else {
    expect(parsed.verdict === "reject" || parsed.verdict === "failure").toBe(false);
  }
}

// ---------------------------------------------------------------------------
// Oracle matrix
// ---------------------------------------------------------------------------

describe("T-004 reuse policy decision (L2 §8)", () => {
  it("T004-HIT-01: eligible shared lookup => shared_lookup_hit via T-001 enums", () => {
    const out = evaluateReusePolicy(baseInput(), ENABLED_CONFIG, baseNetwork());
    expectBoundedDecision(out);
    expect(out.decision).toEqual({
      verdict: "shared_lookup_hit",
      path: "shared",
      reason_code: "shared_object_available",
    });
    expect(out.origin).toBeNull();
    expect(out.shared_lookup_attempted).toBe(true);
    expect(out.quarantine_shared_object).toBe(false);
  });

  it("T004-MISS-01: shared miss => ORIGIN_DECISION considering ONLY the exact authoritative source", () => {
    const out = evaluateReusePolicy(
      baseInput({ shared_object_state: "missing" }),
      ENABLED_CONFIG,
      baseNetwork(),
    );
    expectBoundedDecision(out);
    expect(out.decision).toEqual({
      verdict: "shared_lookup_miss",
      path: "origin",
      reason_code: "shared_object_missing",
    });
    expect(out.origin?.action).toBe("fetch_origin");
    expect(out.origin?.equivalent_authority_id).toBeNull(); // no speculative alternates
    expect(out.origin?.attribution?.source_authority_id).toBe("npm-registry-public");
    expect(out.shared_lookup_attempted).toBe(true);
  });

  it("T004-OUTAGE-01: shared unavailable + Network permits origin => truthful bypass-to-origin", () => {
    const out = evaluateReusePolicy(
      baseInput({ shared_availability: "unavailable", shared_object_state: "not_consulted" }),
      ENABLED_CONFIG,
      baseNetwork(),
    );
    expectBoundedDecision(out);
    expect(out.decision.verdict).toBe("bypass");
    expect(out.decision.reason_code).toBe("shared_object_unavailable");
    expect(out.decision.path).toBe("origin");
    expect(out.origin?.action).toBe("fetch_origin");
    expect(out.origin?.attribution?.source_authority_id).toBe("npm-registry-public");
    expect(out.shared_lookup_attempted).toBe(false);
  });

  it("T004-OUTAGE-02: shared unavailable + origin denied => TRUTHFUL_FAILURE with bounded reason", () => {
    const out = evaluateReusePolicy(
      baseInput({ shared_availability: "unavailable", shared_object_state: "not_consulted" }),
      ENABLED_CONFIG,
      baseNetwork({ origin_endpoint: endpoint("internet") }), // denied under "registries"
    );
    expectBoundedDecision(out);
    expect(out.decision).toEqual({ verdict: "failure", path: "failure", reason_code: "origin_denied" });
    expect(out.origin?.action).toBe("fail");
    expect(out.origin?.reason_code).toBe("origin_denied");
    expect(out.origin?.equivalent_authority_id).toBeNull(); // no silent substitute source
    expect(out.origin?.attribution).toBeNull();
  });

  it("T004-DENIAL-01: origin denied => shared consume only if shared permitted + identity/scope valid; miss => origin_denied_no_reusable_artifact", () => {
    const network = baseNetwork({ origin_endpoint: endpoint("internet") });
    // valid shared object => serve even though the exact origin is denied
    const hit = evaluateReusePolicy(baseInput(), ENABLED_CONFIG, network);
    expectBoundedDecision(hit);
    expect(hit.decision.verdict).toBe("shared_lookup_hit");
    // shared miss => truthful failure with bounded origin_denied reason
    const miss = evaluateReusePolicy(baseInput({ shared_object_state: "missing" }), ENABLED_CONFIG, network);
    expectBoundedDecision(miss);
    expect(miss.decision).toEqual({ verdict: "failure", path: "failure", reason_code: "origin_denied" });
    expect(miss.origin?.action).toBe("fail");
  });

  it("T004-DENIAL-02: origin denial never broadens egress class; no escalation path exists", () => {
    const denied = baseNetwork({ origin_endpoint: endpoint("internet") });
    const plain = evaluateReusePolicy(
      baseInput({ shared_object_state: "missing" }),
      ENABLED_CONFIG,
      denied,
    );
    expect(plain.egress_class).toBe("registries");
    // even with an equivalence set, routing uses the member's OWN classification;
    // the recorded egress class stays exactly what the Network context declared
    const routed = evaluateReusePolicy(
      baseInput({ shared_object_state: "missing" }),
      {
        enabled: true,
        equivalence_sets: [
          {
            ecosystem: "npm",
            primary_authority_id: "npm-registry-public",
            equivalent_members: ["npm-mirror-internal-1"],
          },
        ],
      },
      baseNetwork({
        origin_endpoint: endpoint("internet"),
        equivalence_member_endpoints: { "npm-mirror-internal-1": endpoint("oss") },
      }),
    );
    expectBoundedDecision(routed);
    expect(routed.origin?.action).toBe("fetch_origin");
    expect(routed.origin?.equivalent_authority_id).toBe("npm-mirror-internal-1");
    expect(routed.egress_class).toBe("registries"); // unchanged, never widened
  });

  it("T004-AUTH-01: authentication failure => no route-around; authoritative retry path only", () => {
    const config = {
      enabled: true,
      equivalence_sets: [
        {
          ecosystem: "npm" as const,
          primary_authority_id: "npm-registry-public",
          equivalent_members: ["npm-mirror-internal-1"],
        },
      ],
    };
    const network = baseNetwork({
      equivalence_member_endpoints: { "npm-mirror-internal-1": endpoint("oss") },
    });
    // auth failure => fail truthfully even though an equivalence set exists
    const failed = evaluateReusePolicy(
      baseInput({ shared_object_state: "missing", origin_status: "auth_failed" }),
      config,
      network,
    );
    expectBoundedDecision(failed);
    expect(failed.decision).toEqual({ verdict: "failure", path: "failure", reason_code: "auth_failure" });
    expect(failed.origin?.action).toBe("fail");
    expect(failed.origin?.reason_code).toBe("auth_failure");
    expect(failed.origin?.equivalent_authority_id).toBeNull();
    // the authoritative protocol's own challenge/retry path MAY proceed
    const retry = evaluateReusePolicy(
      baseInput({
        shared_object_state: "missing",
        origin_status: "auth_challenge_retry_authorized",
      }),
      ENABLED_CONFIG,
      baseNetwork(),
    );
    expectBoundedDecision(retry);
    expect(retry.decision.verdict).toBe("shared_lookup_miss");
    expect(retry.origin?.action).toBe("fetch_origin");
    expect(retry.origin?.attribution?.source_authority_id).toBe("npm-registry-public");
  });

  it("T004-AUTH-02: equivalent-source routing ONLY inside a configured equivalence set; stats never establish it", () => {
    // inside the set: pre-authorized member with its own permitted classification => routed
    const routed = evaluateReusePolicy(
      baseInput({ shared_object_state: "missing" }),
      {
        enabled: true,
        equivalence_sets: [
          {
            ecosystem: "npm",
            primary_authority_id: "npm-registry-public",
            equivalent_members: ["npm-mirror-internal-1", "npm-mirror-internal-2"],
          },
        ],
      },
      baseNetwork({
        origin_endpoint: endpoint("internet"),
        equivalence_member_endpoints: {
          "npm-mirror-internal-1": endpoint("oss"),
          "npm-mirror-internal-2": endpoint("oss"),
        },
      }),
    );
    expectBoundedDecision(routed);
    expect(routed.origin?.action).toBe("fetch_origin");
    expect(routed.origin?.equivalent_authority_id).toBe("npm-mirror-internal-1"); // deterministic first member
    expect(routed.origin?.attribution?.source_authority_id).toBe("npm-mirror-internal-1");
    // outside any configured set: latency/success statistics alone => denied
    const statsOnly = evaluateReusePolicy(
      baseInput({
        shared_object_state: "missing",
        source_statistics: { latency_ms: 12, success_ratio: 0.99 },
      }),
      ENABLED_CONFIG,
      baseNetwork({ origin_endpoint: endpoint("internet") }),
    );
    expectBoundedDecision(statsOnly);
    expect(statsOnly.decision).toEqual({ verdict: "failure", path: "failure", reason_code: "origin_denied" });
    expect(statsOnly.origin?.equivalent_authority_id).toBeNull();
    // configured set but the member endpoint is not Network-permitted on its own => denied
    const memberBlocked = evaluateReusePolicy(
      baseInput({ shared_object_state: "missing" }),
      {
        enabled: true,
        equivalence_sets: [
          {
            ecosystem: "npm",
            primary_authority_id: "npm-registry-public",
            equivalent_members: ["npm-mirror-internal-1"],
          },
        ],
      },
      baseNetwork({
        origin_endpoint: endpoint("internet"),
        equivalence_member_endpoints: { "npm-mirror-internal-1": endpoint("internet") },
      }),
    );
    expect(memberBlocked.origin?.action).toBe("fail");
    expect(memberBlocked.origin?.equivalent_authority_id).toBeNull();
  });

  it("T004-INTEG-01: shared integrity mismatch => reject/quarantine + origin fallback only if policy+Network permit", () => {
    const mismatched = baseInput({ shared_object_state: "integrity_mismatch" });
    // fallback not authorized by policy => reject, quarantine, no fallback
    const noFallback = evaluateReusePolicy(mismatched, ENABLED_CONFIG, baseNetwork());
    expectBoundedDecision(noFallback);
    expect(noFallback.decision).toEqual({ verdict: "reject", path: "failure", reason_code: "integrity_mismatch" });
    expect(noFallback.quarantine_shared_object).toBe(true);
    expect(noFallback.origin?.action).toBe("fail");
    expect(noFallback.origin?.reason_code).toBe("integrity_mismatch");
    // fallback authorized by policy + Network permits => exact-origin fallback
    const fallback = evaluateReusePolicy(
      mismatched,
      { enabled: true, fallback_after_integrity_reject: true },
      baseNetwork(),
    );
    expectBoundedDecision(fallback);
    expect(fallback.decision.verdict).toBe("reject");
    expect(fallback.quarantine_shared_object).toBe(true);
    expect(fallback.origin?.action).toBe("fetch_origin");
    // fallback authorized by policy but Network denies the origin => no fallback
    const fallbackDenied = evaluateReusePolicy(
      mismatched,
      { enabled: true, fallback_after_integrity_reject: true },
      baseNetwork({ origin_endpoint: endpoint("internet") }),
    );
    expect(fallbackDenied.decision.verdict).toBe("reject");
    expect(fallbackDenied.origin?.action).toBe("fail");
    expect(fallbackDenied.origin?.reason_code).toBe("origin_denied");
  });

  it("T004-INTEG-02: integrity fallback is permitted ONLY to the exact authorized origin", () => {
    const out = evaluateReusePolicy(
      baseInput({ shared_object_state: "integrity_mismatch" }),
      {
        enabled: true,
        fallback_after_integrity_reject: true,
        equivalence_sets: [
          {
            ecosystem: "npm",
            primary_authority_id: "npm-registry-public",
            equivalent_members: ["npm-mirror-internal-1"],
          },
        ],
      },
      baseNetwork({
        equivalence_member_endpoints: { "npm-mirror-internal-1": endpoint("oss") },
      }),
    );
    expectBoundedDecision(out);
    expect(out.origin?.action).toBe("fetch_origin");
    expect(out.origin?.equivalent_authority_id).toBeNull(); // equivalence suppressed on integrity fallback
    expect(out.origin?.attribution?.source_authority_id).toBe("npm-registry-public");
  });

  it("T004-MUTABLE-01: mutable reference resolves through authority first; unresolvable => truthful failure", () => {
    // pending resolution: no shared immutable lookup, exact-authority resolution only
    const pending = evaluateReusePolicy(
      baseInput({
        identity: null,
        source_authority: AUTHORITY_PUBLIC,
        reference_resolution: "pending",
      }),
      ENABLED_CONFIG,
      baseNetwork(),
    );
    expectBoundedDecision(pending);
    expect(pending.decision).toEqual({
      verdict: "origin_only",
      path: "origin",
      reason_code: "mutable_reference_requires_resolution",
    });
    expect(pending.origin?.action).toBe("fetch_origin");
    expect(pending.origin?.equivalent_authority_id).toBeNull();
    expect(pending.origin?.attribution?.source_authority_id).toBe("npm-registry-public");
    expect(pending.shared_lookup_attempted).toBe(false);
    // unresolvable reference with no pinned digest => truthful failure
    const failed = evaluateReusePolicy(
      baseInput({ identity: null, reference_resolution: "failed" }),
      ENABLED_CONFIG,
      baseNetwork(),
    );
    expectBoundedDecision(failed);
    expect(failed.decision).toEqual({ verdict: "failure", path: "failure", reason_code: "resolution_failed" });
    expect(failed.origin?.action).toBe("fail");
    expect(failed.origin?.reason_code).toBe("resolution_failed");
  });

  it("T004-BUDGET-01: budget verdict participates; over-budget => not-admit with budget reason; shared hits unaffected", () => {
    const overNetwork = baseNetwork({ budget_verdict: OVER_BUDGET });
    // over budget + shared miss => origin fetch not admitted, bounded budget reason
    const blocked = evaluateReusePolicy(
      baseInput({ shared_object_state: "missing" }),
      ENABLED_CONFIG,
      overNetwork,
    );
    expectBoundedDecision(blocked);
    expect(blocked.decision).toEqual({
      verdict: "origin_only",
      path: "failure",
      reason_code: "budget_not_permitted",
    });
    expect(blocked.origin?.action).toBe("fail");
    expect(blocked.origin?.reason_code).toBe("budget_not_permitted");
    expect(blocked.origin?.attribution).toBeNull();
    // over budget does not block internal shared consumption (internal first, §10.3)
    const hit = evaluateReusePolicy(baseInput(), ENABLED_CONFIG, overNetwork);
    expectBoundedDecision(hit);
    expect(hit.decision.verdict).toBe("shared_lookup_hit");
    // admission budget dim: object larger than the admissible size => not admitted
    const notAdmitted = evaluateReusePolicy(
      baseInput({ shared_object_state: "missing" }),
      { enabled: true, admission: { enabled: true, max_admissible_bytes: 1000 } },
      baseNetwork(),
    );
    expect(notAdmitted.origin?.action).toBe("fetch_origin");
    expect(notAdmitted.admission?.action).toBe("skip");
    expect(notAdmitted.admission?.reason_code).toBe("budget_not_permitted");
  });

  it("T004-BUDGET-02: origin fetch attribution tuple preserved (L2 §10.2)", () => {
    const input = baseInput({
      shared_object_state: "missing",
      requester_tenant_id: "tenant-a",
      metadata_control_bytes: 1234,
      artifact_body_bytes: 4096,
    });
    const external = evaluateReusePolicy(input, ENABLED_CONFIG, baseNetwork());
    const a = external.origin?.attribution;
    expect(a).not.toBeNull();
    expect(a?.operation_id).toBe("op-1");
    expect(a?.workload_id).toBe("wl-1");
    expect(a?.tenant_id).toBe("tenant-a");
    expect(a?.source_authority_id).toBe("npm-registry-public");
    expect(a?.destination_category).toBe("registered_dependency_source");
    expect(a?.metadata_control_bytes).toBe(1234);
    expect(a?.artifact_body_bytes).toBe(4096);
    expect(a?.byte_classification).toBe("external");
    expect(a?.budget_decision).toEqual(OK_BUDGET);
    // internal classification follows the existing accountant rule (oss/acr internal)
    const internal = evaluateReusePolicy(
      input,
      ENABLED_CONFIG,
      baseNetwork({ origin_endpoint: endpoint("acr") }),
    );
    expect(internal.origin?.attribution?.destination_category).toBe("acr");
    expect(internal.origin?.attribution?.byte_classification).toBe("internal");
  });

  it("T004-BYPASS-01: disabled / policy bypass / negative value => bounded non-shared outcome; correctness unchanged", () => {
    // master switch disabled => bypass with bounded reason; origin still decided by Network
    const disabled = evaluateReusePolicy(baseInput({ shared_object_state: "missing" }), { enabled: false }, baseNetwork());
    expectBoundedDecision(disabled);
    expect(disabled.decision.verdict).toBe("bypass");
    expect(disabled.decision.reason_code).toBe("reuse_disabled");
    expect(disabled.origin?.action).toBe("fetch_origin"); // correctness unchanged
    // explicit per-operation policy bypass
    const bypassed = evaluateReusePolicy(
      baseInput({ shared_object_state: "missing", policy_bypass: true }),
      ENABLED_CONFIG,
      baseNetwork(),
    );
    expectBoundedDecision(bypassed);
    expect(bypassed.decision.verdict).toBe("bypass");
    expect(bypassed.decision.reason_code).toBe("reuse_disabled");
    // negative reuse value estimate => not eligible for shared acceleration
    const notEligible = evaluateReusePolicy(
      baseInput({ shared_object_state: "missing", reuse_value_estimate: -5 }),
      ENABLED_CONFIG,
      baseNetwork(),
    );
    expectBoundedDecision(notEligible);
    expect(notEligible.decision.verdict).toBe("origin_only");
    expect(notEligible.decision.reason_code).toBe("reuse_policy_not_eligible");
    expect(notEligible.origin?.action).toBe("fetch_origin");
  });

  it("T004-NATIVE-01: native-local hit indication => native wins; no mandatory shared lookup", () => {
    const out = evaluateReusePolicy(baseInput({ native_hit: true }), ENABLED_CONFIG, baseNetwork());
    expectBoundedDecision(out);
    expect(out.decision).toEqual({ verdict: "native_hit", path: "native", reason_code: "native_hit" });
    expect(out.origin).toBeNull();
    expect(out.shared_lookup_attempted).toBe(false);
    expect(out.admission).toBeNull();
  });

  it("T004-PRIV-01: tenant_private requires tenant binding; public sharing requires explicit public class", () => {
    // tenant_private + no requester binding => scope rejection
    const noTenant = evaluateReusePolicy(
      baseInput({ identity: npmTenantIdentity("tenant-a"), requester_tenant_id: null }),
      ENABLED_CONFIG,
      baseNetwork(),
    );
    expectBoundedDecision(noTenant);
    expect(noTenant.decision).toEqual({
      verdict: "reject",
      path: "failure",
      reason_code: "scope_not_authorized",
    });
    // tenant mismatch => scope rejection
    const wrongTenant = evaluateReusePolicy(
      baseInput({ identity: npmTenantIdentity("tenant-a"), requester_tenant_id: "tenant-b" }),
      ENABLED_CONFIG,
      baseNetwork(),
    );
    expect(wrongTenant.decision.reason_code).toBe("scope_not_authorized");
    // matching binding => shared consume allowed
    const bound = evaluateReusePolicy(
      baseInput({ identity: npmTenantIdentity("tenant-a"), requester_tenant_id: "tenant-a" }),
      ENABLED_CONFIG,
      baseNetwork(),
    );
    expectBoundedDecision(bound);
    expect(bound.decision.verdict).toBe("shared_lookup_hit");
    // T-001 guard: public eligibility is explicit source policy, never inferred from digest
    const inferred = validateReusableArtifactIdentity({
      contract_version: RESOURCE_REUSE_CONTRACT_VERSION,
      ecosystem: "npm",
      object_kind: "npm_tarball",
      source_authority: AUTHORITY_TENANT,
      protocol_identity: {
        object_kind: "npm_tarball",
        package_name: "@acme/core",
        package_version: "2.1.0",
        resolved_tarball_url: "https://npm.acme.internal/@acme/core/-/core-2.1.0.tgz",
      },
      integrity: { algorithm: "sha512", value: SHA512_HEX, evidence_kind: "verified_body_hash" },
      sharing_scope: "shared_public",
      tenant_id: null,
    });
    expect(inferred.ok).toBe(false);
  });

  it("T004-FAILCLOSED-01: unknown/ambiguous input => bounded reject, never guess", () => {
    // unknown shared-object state value
    const unknown = evaluateReusePolicy(
      baseInput({ shared_object_state: "corrupt" as never }),
      ENABLED_CONFIG,
      baseNetwork(),
    );
    expectBoundedDecision(unknown);
    expect(unknown.decision.verdict).toBe("reject");
    expect(unknown.decision.reason_code).toBe("unsafe_source");
    // shared lookup path without a validated identity
    const noIdentity = evaluateReusePolicy(
      baseInput({ identity: null, shared_object_state: "missing" }),
      ENABLED_CONFIG,
      baseNetwork(),
    );
    expect(noIdentity.decision.verdict).toBe("reject");
    expect(noIdentity.decision.reason_code).toBe("unsafe_source");
    // ambiguous state machine input: shared reachable but object state never consulted
    const ambiguous = evaluateReusePolicy(
      baseInput({ shared_object_state: "not_consulted" }),
      ENABLED_CONFIG,
      baseNetwork(),
    );
    expect(ambiguous.decision.verdict).toBe("reject");
    expect(ambiguous.decision.reason_code).toBe("unsafe_source");
  });
});
