/**
 * T-004 Reuse policy + Network/origin decision integration (v0.5 Resource
 * Efficiency; Frozen L2 §§3.1, 8, 10, 11 — §8.2 outcome table is the semantic
 * source of truth).
 *
 * PURE decision module: no filesystem, network, storage or control-plane I/O.
 * It consumes the existing Network authority (EgressClass / compiled
 * EgressPolicy outputs / DestinationClassifier results / BudgetVerdict from
 * `@ecf/contracts` + this package) and the T-001 shared-artifact contracts
 * (identity, ReuseVerdict/ReuseReason vocabulary) — read-only. It adds NO new
 * Network authority, never widens an egress class, never bypasses
 * authentication and never substitutes source/package/version (L2 §8.2, §10.3,
 * §11). Unknown or ambiguous input fails closed with a bounded reason.
 *
 * Control-plane composition/wiring of this module is owned by T-010/#178.
 */
import { z } from "zod";
import {
  BudgetVerdictSchema,
  DestinationCategorySchema,
  EcfError,
  EgressClassSchema,
  ReuseDecisionSchema,
  ReuseEcosystemSchema,
  ReuseSourceAuthoritySchema,
  stableStringify,
  validateReusableArtifactIdentity,
  type BudgetVerdict,
  type DestinationCategory,
  type EgressClass,
  type ReuseDecision,
  type ReusePath,
  type ReuseReason,
  type ReuseSourceAuthority,
  type ReuseVerdict,
  type ValidatedReusableArtifactIdentity,
} from "@ecf/contracts";
import { isInternalCategory } from "./accountant.ts";
import type { ClassificationResult } from "./classifier.ts";

// ---------------------------------------------------------------------------
// Bounded decision-input vocabulary (closed; unknown values fail closed)
// ---------------------------------------------------------------------------

/** §8.1: is the reference already an immutable identity, or must the authoritative source resolve it first? */
export const ReuseReferenceResolutionSchema = z.enum(["immutable", "pending", "failed"]);
export type ReuseReferenceResolution = z.infer<typeof ReuseReferenceResolutionSchema>;

export const ReuseSharedAvailabilitySchema = z.enum(["available", "unavailable"]);
export type ReuseSharedAvailability = z.infer<typeof ReuseSharedAvailabilitySchema>;

export const ReuseSharedObjectStateSchema = z.enum([
  "not_consulted",
  "present",
  "missing",
  "integrity_mismatch",
]);
export type ReuseSharedObjectState = z.infer<typeof ReuseSharedObjectStateSchema>;

/** Origin-side status of the exact authoritative source (protocol dimension). */
export const ReuseOriginStatusSchema = z.enum([
  "ready",
  "unavailable",
  "auth_failed",
  "auth_challenge_retry_authorized",
]);
export type ReuseOriginStatus = z.infer<typeof ReuseOriginStatusSchema>;

// ---------------------------------------------------------------------------
// Operation-scoped policy config
// ---------------------------------------------------------------------------

export const ReusePolicyConfigSchema = z.object({
  /** Master switch; absent/false disables all reuse for the operation (§14.1, fail closed). */
  enabled: z.boolean().default(false),
  /** Budget dim: reuse value estimates below this are not eligible for shared acceleration. */
  min_reuse_value_estimate: z.number().default(0),
  /** Admission policy for atomically admitting origin-fetched objects into the shared store (§8, §9). */
  admission: z
    .object({
      enabled: z.boolean().default(true),
      /** Budget dim: objects larger than this are never admitted (null = unbounded). */
      max_admissible_bytes: z.number().int().nonnegative().nullish().default(null),
    })
    .prefault({}),
  /** §8.3 equivalence sets: ONLY explicitly configured, pre-authorized member lists. */
  equivalence_sets: z
    .array(
      z.object({
        ecosystem: ReuseEcosystemSchema,
        primary_authority_id: z.string().min(1).max(128),
        equivalent_members: z.array(z.string().min(1).max(128)).min(1),
      }),
    )
    .default([]),
  /** Fallback authorization: origin retry after a shared integrity rejection (§11.3, default never). */
  fallback_after_integrity_reject: z.boolean().default(false),
});
export type ReusePolicyConfig = z.infer<typeof ReusePolicyConfigSchema>;
export type ReusePolicyConfigInput = z.input<typeof ReusePolicyConfigSchema>;

// ---------------------------------------------------------------------------
// Decision input / Network context (existing Network authority, read-only)
// ---------------------------------------------------------------------------

export const ReuseDecisionInputSchema = z.object({
  operation_id: z.string().min(1).max(128),
  workload_id: z.string().min(1).max(128).nullish().default(null),
  /** Requesting tenant binding; required (matching) for tenant_private consumption (§11.1). */
  requester_tenant_id: z.string().min(1).max(128).nullish().default(null),
  /** T-001 reusable artifact identity; re-validated semantically by this module (fail closed). */
  identity: z.unknown().optional(),
  /** Declared source authority for the mutable-reference resolution phase (no digest yet). */
  source_authority: z.unknown().optional(),
  /** Native-local mechanism hit indication (§8.2: native wins, no mandatory shared lookup). */
  native_hit: z.boolean().default(false),
  /** Explicit per-operation instruction to skip the shared machinery (§8.1 bypass). */
  policy_bypass: z.boolean().default(false),
  reference_resolution: ReuseReferenceResolutionSchema.default("immutable"),
  shared_availability: ReuseSharedAvailabilitySchema.default("available"),
  shared_object_state: ReuseSharedObjectStateSchema.default("not_consulted"),
  origin_status: ReuseOriginStatusSchema.default("ready"),
  /** Reuse value estimate (e.g. projected savings); null = not evaluated. Negative => not eligible. */
  reuse_value_estimate: z.number().nullish().default(null),
  /** Control/metadata bytes already attributed to this operation (§10.2). */
  metadata_control_bytes: z.number().int().nonnegative().default(0),
  /** Known/planned artifact body bytes; null = not yet measured (never coerced to zero, §12.3). */
  artifact_body_bytes: z.number().int().nonnegative().nullish().default(null),
  /**
   * Source latency/success statistics. Observability input ONLY — per §8.3 these
   * can NEVER establish source equivalence and are ignored by every decision.
   */
  source_statistics: z
    .object({
      latency_ms: z.number().nullish(),
      success_ratio: z.number().nullish(),
    })
    .nullish()
    .default(null),
}).strict();
export type ReuseDecisionInput = z.infer<typeof ReuseDecisionInputSchema>;
export type ReuseDecisionInputSpec = z.input<typeof ReuseDecisionInputSchema>;

const EndpointClassificationSchema = z.object({
  category: DestinationCategorySchema,
  allowed: z.boolean(),
  reason: z.string().max(512).optional(),
});

export const ReuseNetworkContextSchema = z.object({
  /** Job egress class; echoed verbatim on every output — never widened (§10.3). */
  egress_class: EgressClassSchema,
  /** DestinationClassifier result for the shared/registry endpoint (§10.1). */
  shared_endpoint: EndpointClassificationSchema,
  /** DestinationClassifier result for the exact authoritative origin endpoint (§10.3). */
  origin_endpoint: EndpointClassificationSchema,
  /** Hard Network byte/cost budget verdict (§10.5) — participates in every origin decision. */
  budget_verdict: BudgetVerdictSchema,
  /** Pre-classified endpoints for configured equivalence members, by authority id (§8.3). */
  equivalence_member_endpoints: z.record(z.string(), EndpointClassificationSchema).default({}),
}).strict();
export type ReuseNetworkContext = {
  egress_class: EgressClass;
  shared_endpoint: ClassificationResult;
  origin_endpoint: ClassificationResult;
  budget_verdict: BudgetVerdict;
  equivalence_member_endpoints: Record<string, ClassificationResult>;
};
export type ReuseNetworkContextInput = z.input<typeof ReuseNetworkContextSchema>;

// ---------------------------------------------------------------------------
// Decision output (T-001 closed vocabulary + L2 §10.2 attribution)
// ---------------------------------------------------------------------------

/** External/internal byte classification follows the existing accountant rule (§10.2/§10.5). */
export type ReuseByteClassification = "external" | "internal";

/** L2 §10.2 origin-fetch attribution tuple (credential-free). */
export interface ReuseOriginAttribution {
  operation_id: string;
  workload_id: string | null;
  tenant_id: string | null;
  /** Exact authority actually fetched (equivalence member only inside a configured set, §8.3). */
  source_authority_id: string;
  destination_category: DestinationCategory;
  metadata_control_bytes: number;
  artifact_body_bytes: number | null;
  byte_classification: ReuseByteClassification;
  budget_decision: BudgetVerdict;
}

/** ORIGIN_DECISION continuation (L2 §8.1): fetch the exact authorized origin, or fail truthfully. */
export interface ReuseOriginDecision {
  action: "fetch_origin" | "fail";
  /** Non-null only when routing inside an explicitly configured equivalence set (§8.3). */
  equivalent_authority_id: string | null;
  /** Bounded reason; non-null for action "fail". */
  reason_code: ReuseReason | null;
  attribution: ReuseOriginAttribution | null;
  detail: string;
}

/** Optional atomic shared admission of an origin-fetched object (L2 §8, §9). */
export interface ReuseAdmissionDecision {
  action: "admit" | "skip";
  reason_code: ReuseReason | null;
  detail: string;
}

export interface ReuseDecisionOutput {
  /** T-001 closed decision ({verdict, path, reason_code}); schema-validated. */
  decision: ReuseDecision;
  /** Present iff the state machine reached ORIGIN_DECISION (§8.1). */
  origin: ReuseOriginDecision | null;
  /** Shared-admission continuation for an authorized origin fetch; null otherwise. */
  admission: ReuseAdmissionDecision | null;
  /** True only when the shared lookup was actually consulted. */
  shared_lookup_attempted: boolean;
  /** True when a shared object failed integrity and its mapping must be quarantined (§11.3). */
  quarantine_shared_object: boolean;
  /** Egress class echoed verbatim from the Network context — never widened (§10.3). */
  egress_class: EgressClass;
  /** Human-readable bounded explanation; never carries credentials (§11.2). */
  detail: string;
}

// ---------------------------------------------------------------------------
// Pure decision function (L2 §8 state machine, §8.2 outcome table)
// ---------------------------------------------------------------------------

interface Stage {
  verdict: ReuseVerdict;
  reason: ReuseReason | null;
  note: string;
}

interface OriginOutcome {
  action: "fetch_origin" | "fail";
  reason: ReuseReason | null;
  equivalent_authority_id: string | null;
  member_category: DestinationCategory | null;
}

/** Stages that intend to continue to origin; a blocked origin reconciles them to the §8.2 terminal. */
const RECONCILABLE: readonly ReuseVerdict[] = ["shared_lookup_miss", "bypass", "origin_only"];

function parseOrThrow<T extends z.ZodType>(schema: T, value: unknown, label: string): z.output<T> {
  const result = schema.safeParse(value ?? null);
  if (!result.success) {
    throw new EcfError("validation", `${label}: ${result.error.issues[0]?.message ?? "invalid input"}`);
  }
  return result.data;
}

export function evaluateReusePolicy(
  inputSpec: ReuseDecisionInputSpec,
  configSpec: ReusePolicyConfigInput,
  networkSpec: ReuseNetworkContextInput,
): ReuseDecisionOutput {
  const config = parseOrThrow(ReusePolicyConfigSchema, configSpec, "reuse policy config");
  const network = parseOrThrow(ReuseNetworkContextSchema, networkSpec, "reuse network context");

  const parsedInput = ReuseDecisionInputSchema.safeParse(inputSpec ?? null);
  if (!parsedInput.success) {
    return boundedReject(
      `reuse decision input failed validation: ${parsedInput.error.issues[0]?.message ?? "invalid input"}`,
      network.egress_class,
    );
  }
  const input = parsedInput.data;

  // Semantic identity validation via the T-001 validator (read-only consume).
  let identity: ValidatedReusableArtifactIdentity | null = null;
  if (input.identity != null) {
    const validated = validateReusableArtifactIdentity(input.identity);
    if (!validated.ok) {
      return boundedReject(
        `validated reusable artifact identity required: ${validated.code}: ${validated.reason}`,
        network.egress_class,
      );
    }
    identity = validated.identity;
  }

  // Declared source authority for the resolution phase; must agree with any identity.
  let declaredAuthority: ReuseSourceAuthority | null = null;
  if (input.source_authority != null) {
    const parsed = ReuseSourceAuthoritySchema.safeParse(input.source_authority);
    if (!parsed.success) {
      return boundedReject("declared source authority failed validation", network.egress_class);
    }
    declaredAuthority = parsed.data;
    if (identity != null && stableStringify(declaredAuthority) !== stableStringify(identity.source_authority)) {
      return boundedReject(
        "declared source authority contradicts the validated identity source authority",
        network.egress_class,
      );
    }
  }

  const authorityId = (): string | null =>
    identity?.source_authority.authority_id ?? declaredAuthority?.authority_id ?? null;

  // --- §8.2 row 1: native-local hit wins; no mandatory shared lookup. -------
  if (input.native_hit) {
    return assemble(
      { verdict: "native_hit", reason: "native_hit", note: "native-local mechanism hit; no shared lookup required (§8.2)" },
      null,
      { network, input, identity, declaredAuthority, config, attempted: false, quarantine: false, attributed: false, resolutionPhase: false, admissionApplies: false },
    );
  }

  // --- §14.1 / §8.1: disabled or explicitly bypassed => no reuse machinery. --
  if (!config.enabled || input.policy_bypass) {
    const origin = originStage(network, input, identity, config, { allowEquivalence: false, attributed: false, authorityKnown: identity != null || declaredAuthority != null });
    return assemble(
      { verdict: "bypass", reason: "reuse_disabled", note: "reuse policy disabled/bypassed for this operation; origin owned by the native path (§14.1)" },
      origin,
      { network, input, identity, declaredAuthority, config, attempted: false, quarantine: false, attributed: false, resolutionPhase: false, admissionApplies: false },
    );
  }

  // --- §8.1: unresolvable mutable reference (no pinned digest) => truthful failure.
  if (input.reference_resolution === "failed") {
    if (identity != null) {
      return boundedReject("immutable identity present while reference resolution failed (contradictory input)", network.egress_class);
    }
    return assemble(
      { verdict: "failure", reason: "resolution_failed", note: "mutable reference unresolvable with no pinned digest; truthful failure (§8.2)" },
      { action: "fail", reason: "resolution_failed", equivalent_authority_id: null, member_category: null },
      { network, input, identity, declaredAuthority, config, attempted: false, quarantine: false, attributed: false, resolutionPhase: false, admissionApplies: false },
    );
  }

  // --- §8.1: mutable reference (tag/range/dist-tag) => resolve through the
  // authoritative source FIRST; no shared immutable lookup until digest established.
  if (input.reference_resolution === "pending") {
    if (identity != null) {
      return boundedReject("immutable identity present while reference is marked unresolved (contradictory input)", network.egress_class);
    }
    if (declaredAuthority == null) {
      return boundedReject("authoritative source authority required to resolve a mutable reference", network.egress_class);
    }
    const origin = originStage(network, input, identity, config, { allowEquivalence: false, attributed: true, authorityKnown: true });
    return assemble(
      { verdict: "origin_only", reason: "mutable_reference_requires_resolution", note: "mutable reference requires resolution through the authoritative source before any shared lookup (§8.1)" },
      origin,
      { network, input, identity, declaredAuthority, config, attempted: false, quarantine: false, attributed: true, resolutionPhase: true, admissionApplies: false },
    );
  }

  // --- Immutable path: a validated T-001 identity is required from here on. -
  if (identity == null) {
    return boundedReject("validated reusable artifact identity required for shared lookup or attributed origin fetch", network.egress_class);
  }

  // --- §3.1: reuse value eligibility (negative value => no shared acceleration).
  if (input.reuse_value_estimate != null && input.reuse_value_estimate < config.min_reuse_value_estimate) {
    const origin = originStage(network, input, identity, config, { allowEquivalence: true, attributed: true, authorityKnown: true });
    return assemble(
      { verdict: "origin_only", reason: "reuse_policy_not_eligible", note: "reuse value estimate below policy threshold; not eligible for shared acceleration (§3.1)" },
      origin,
      { network, input, identity, declaredAuthority, config, attempted: false, quarantine: false, attributed: true, resolutionPhase: false, admissionApplies: true },
    );
  }

  // --- §11.1/§4.3: scope authorization gates every shared outcome. ----------
  if (identity.sharing_scope === "tenant_private") {
    if (input.requester_tenant_id == null || identity.tenant_id == null || input.requester_tenant_id !== identity.tenant_id) {
      return assemble(
        { verdict: "reject", reason: "scope_not_authorized", note: "tenant_private consumption requires a matching requester tenant binding (§11.1)" },
        { action: "fail", reason: "scope_not_authorized", equivalent_authority_id: null, member_category: null },
        { network, input, identity, declaredAuthority, config, attempted: false, quarantine: false, attributed: false, resolutionPhase: false, admissionApplies: false },
      );
    }
  } else if (identity.sharing_scope === "shared_public") {
    // Belt and braces: T-001 validation already enforces explicit public eligibility.
    if (identity.source_authority.authorization_class !== "public") {
      return assemble(
        { verdict: "reject", reason: "scope_not_authorized", note: "shared_public requires explicit public-source eligibility; never inferred from digest equality (§11.4)" },
        { action: "fail", reason: "scope_not_authorized", equivalent_authority_id: null, member_category: null },
        { network, input, identity, declaredAuthority, config, attempted: false, quarantine: false, attributed: false, resolutionPhase: false, admissionApplies: false },
      );
    }
  } else {
    // local_ephemeral objects are not shareable; shared lookup is not eligible.
    const origin = originStage(network, input, identity, config, { allowEquivalence: true, attributed: true, authorityKnown: true });
    return assemble(
      { verdict: "origin_only", reason: "reuse_policy_not_eligible", note: "local_ephemeral scope is not shared-lookup eligible (§4.3)" },
      origin,
      { network, input, identity, declaredAuthority, config, attempted: false, quarantine: false, attributed: true, resolutionPhase: false, admissionApplies: true },
    );
  }

  // --- Shared gate (§8.1 shared lookup / §8.2 outage rows). ------------------
  const sharedBlocked = !network.shared_endpoint.allowed || input.shared_availability === "unavailable";
  if (sharedBlocked) {
    const origin = originStage(network, input, identity, config, { allowEquivalence: true, attributed: true, authorityKnown: true });
    return assemble(
      { verdict: "bypass", reason: "shared_object_unavailable", note: "shared subsystem unavailable; bypass-to-origin if Network permits — acceleration outage is not a correctness outage (§8.2, §14.2)" },
      origin,
      { network, input, identity, declaredAuthority, config, attempted: false, quarantine: false, attributed: true, resolutionPhase: false, admissionApplies: true },
    );
  }

  switch (input.shared_object_state) {
    case "present":
      return assemble(
        { verdict: "shared_lookup_hit", reason: "shared_object_available", note: "shared object available with valid scope/tenant/source/integrity verdicts (§8.2)" },
        null,
        { network, input, identity, declaredAuthority, config, attempted: true, quarantine: false, attributed: false, resolutionPhase: false, admissionApplies: false },
      );
    case "missing": {
      const origin = originStage(network, input, identity, config, { allowEquivalence: true, attributed: true, authorityKnown: true });
      return assemble(
        { verdict: "shared_lookup_miss", reason: "shared_object_missing", note: "shared miss; origin decision considers ONLY the exact authoritative source (§8.2)" },
        origin,
        { network, input, identity, declaredAuthority, config, attempted: true, quarantine: false, attributed: true, resolutionPhase: false, admissionApplies: true },
      );
    }
    case "integrity_mismatch": {
      // §11.3: never serve; reject/quarantine; origin fallback only if policy permits.
      const fallbackAuthorized = config.fallback_after_integrity_reject;
      const origin = fallbackAuthorized
        ? originStage(network, input, identity, config, { allowEquivalence: false, attributed: true, authorityKnown: true })
        : ({ action: "fail", reason: "integrity_mismatch", equivalent_authority_id: null, member_category: null } as const);
      return assemble(
        { verdict: "reject", reason: "integrity_mismatch", note: fallbackAuthorized
          ? "shared object failed integrity verification; quarantine; origin fallback to the exact authorized origin only if Network permits (§11.3)"
          : "shared object failed integrity verification; do not serve; quarantine; origin fallback not authorized by policy (§11.3)" },
        origin,
        { network, input, identity, declaredAuthority, config, attempted: true, quarantine: true, attributed: true, resolutionPhase: false, admissionApplies: fallbackAuthorized },
      );
    }
    case "not_consulted":
    default:
      // Ambiguous state-machine input: fail closed, never guess (pack §4).
      return boundedReject("shared object state not_consulted while the shared endpoint is reachable; ambiguous input", network.egress_class);
  }
}

// ---------------------------------------------------------------------------
// Internal decision helpers
// ---------------------------------------------------------------------------

/**
 * ORIGIN_DECISION (L2 §8.1/§10.3): hard budget -> Network classification of the
 * exact authoritative origin -> protocol status. Equivalence routing applies
 * ONLY inside a configured equivalence set whose member endpoint is permitted
 * on its own merits, and never on auth failures or budget blocks (§8.2, §8.3).
 */
function originStage(
  network: ReuseNetworkContext,
  input: ReuseDecisionInput,
  identity: ValidatedReusableArtifactIdentity | null,
  config: ReusePolicyConfig,
  opts: { allowEquivalence: boolean; attributed: boolean; authorityKnown: boolean },
): OriginOutcome {
  let blocked: ReuseReason | null = null;
  if (!network.budget_verdict.allowed) {
    blocked = "budget_not_permitted";
  } else if (!network.origin_endpoint.allowed) {
    blocked = "origin_denied";
  } else if (input.origin_status === "auth_failed") {
    blocked = "auth_failure"; // never route around private auth (§8.2)
  } else if (input.origin_status === "unavailable") {
    blocked = "origin_unavailable";
  }
  if (blocked == null) {
    if (opts.attributed && !opts.authorityKnown) {
      // Attribution requires a known source authority; refuse rather than guess.
      return { action: "fail", reason: "unsafe_source", equivalent_authority_id: null, member_category: null };
    }
    return { action: "fetch_origin", reason: null, equivalent_authority_id: null, member_category: null };
  }
  if (
    opts.allowEquivalence &&
    identity != null &&
    (blocked === "origin_denied" || blocked === "origin_unavailable")
  ) {
    const member = findEquivalenceMember(network, identity, config);
    if (member != null) {
      return { action: "fetch_origin", reason: null, equivalent_authority_id: member.authority_id, member_category: member.category };
    }
  }
  return { action: "fail", reason: blocked, equivalent_authority_id: null, member_category: null };
}

/**
 * §8.3: deterministic first member of the explicitly configured equivalence set
 * for this identity's authority whose endpoint classification is permitted on
 * its own merits. Statistics never participate; nothing outside the configured
 * member list can ever be selected.
 */
function findEquivalenceMember(
  network: ReuseNetworkContext,
  identity: ValidatedReusableArtifactIdentity,
  config: ReusePolicyConfig,
): { authority_id: string; category: DestinationCategory } | null {
  const set = config.equivalence_sets.find(
    (s) =>
      s.ecosystem === identity.ecosystem &&
      s.primary_authority_id === identity.source_authority.authority_id,
  );
  if (set == null) return null;
  for (const memberId of set.equivalent_members) {
    const endpoint = network.equivalence_member_endpoints[memberId];
    if (endpoint != null && endpoint.allowed) {
      return { authority_id: memberId, category: endpoint.category };
    }
  }
  return null;
}

/** §8.2 terminal outcome for a blocked origin at a continuing stage. */
function terminalFor(reason: ReuseReason): Stage | null {
  switch (reason) {
    case "budget_not_permitted":
      return { verdict: "origin_only", reason: "budget_not_permitted", note: "hard budget does not permit origin bytes; not admitted (§10.5)" };
    case "origin_denied":
      return { verdict: "failure", reason: "origin_denied", note: "origin denied by Network; truthful failure, no reusable artifact (§10.3)" };
    case "origin_unavailable":
      return { verdict: "failure", reason: "origin_unavailable", note: "origin unavailable with no safe shared object; truthful failure (§8.2)" };
    case "auth_failure":
      return { verdict: "failure", reason: "auth_failure", note: "origin authentication failed; no route-around (§8.2)" };
    case "resolution_failed":
      return { verdict: "failure", reason: "resolution_failed", note: "authoritative resolution failed; truthful failure (§8.2)" };
    default:
      return null; // stage verdict already carries the bounded truth
  }
}

function derivePath(verdict: ReuseVerdict, origin: OriginOutcome | null): ReusePath {
  if (verdict === "native_hit") return "native";
  if (verdict === "shared_lookup_hit") return "shared";
  if (verdict === "failure" || verdict === "reject") return "failure";
  return origin?.action === "fetch_origin" ? "origin" : "failure";
}

interface AssembleContext {
  network: ReuseNetworkContext;
  input: ReuseDecisionInput;
  identity: ValidatedReusableArtifactIdentity | null;
  declaredAuthority: ReuseSourceAuthority | null;
  config: ReusePolicyConfig;
  attempted: boolean;
  quarantine: boolean;
  attributed: boolean;
  resolutionPhase: boolean;
  admissionApplies: boolean;
}

function assemble(stage: Stage, origin: OriginOutcome | null, ctx: AssembleContext): ReuseDecisionOutput {
  let verdict = stage.verdict;
  let reason = stage.reason;
  let note = stage.note;

  // Reconcile a continuing stage whose origin fetch ended up blocked (§8.2).
  if (origin?.action === "fail" && RECONCILABLE.includes(stage.verdict)) {
    const terminal = origin.reason != null ? terminalFor(origin.reason) : null;
    if (terminal != null) {
      verdict = terminal.verdict;
      reason = terminal.reason;
      note = `${note}; ${terminal.note}`;
    }
  }

  let originDecision: ReuseOriginDecision | null = null;
  if (origin != null) {
    const attribution =
      origin.action === "fetch_origin" && ctx.attributed ? buildAttribution(origin, ctx) : null;
    let detailSuffix = "";
    if (origin.action === "fetch_origin" && origin.equivalent_authority_id != null) {
      detailSuffix = "equivalent-source routing inside configured equivalence set (§8.3)";
    } else if (origin.action === "fetch_origin" && ctx.input.origin_status === "auth_challenge_retry_authorized") {
      detailSuffix = "authoritative protocol challenge/retry path authorized (§8.2)";
    } else if (origin.action === "fetch_origin") {
      detailSuffix = "exact authoritative origin only; no speculative alternates (§8.2)";
    } else {
      detailSuffix = `origin fetch not permitted: ${origin.reason} (§10.3)`;
    }
    originDecision = {
      action: origin.action,
      equivalent_authority_id: origin.equivalent_authority_id,
      reason_code: origin.action === "fail" ? origin.reason : null,
      attribution,
      detail: `${note}; ${detailSuffix}`,
    };
  }

  const admission =
    originDecision?.action === "fetch_origin" && ctx.admissionApplies
      ? admissionDecision(ctx)
      : null;

  const decision = ReuseDecisionSchema.parse({
    verdict,
    path: derivePath(verdict, origin),
    reason_code: reason,
  });

  return {
    decision,
    origin: originDecision,
    admission,
    shared_lookup_attempted: ctx.attempted,
    quarantine_shared_object: ctx.quarantine,
    egress_class: ctx.network.egress_class,
    detail: note,
  };
}

/** L2 §10.2 attribution tuple; internal/external per the existing accountant rule. */
function buildAttribution(origin: OriginOutcome, ctx: AssembleContext): ReuseOriginAttribution {
  const authorityId =
    origin.equivalent_authority_id ??
    ctx.identity?.source_authority.authority_id ??
    ctx.declaredAuthority?.authority_id ??
    "";
  const category: DestinationCategory =
    origin.member_category ?? ctx.network.origin_endpoint.category;
  return {
    operation_id: ctx.input.operation_id,
    workload_id: ctx.input.workload_id ?? null,
    tenant_id: ctx.input.requester_tenant_id ?? null,
    source_authority_id: authorityId,
    destination_category: category,
    metadata_control_bytes: ctx.input.metadata_control_bytes,
    artifact_body_bytes: ctx.resolutionPhase ? null : (ctx.input.artifact_body_bytes ?? null),
    byte_classification: isInternalCategory(category) ? "internal" : "external",
    budget_decision: ctx.network.budget_verdict,
  };
}

/** Optional atomic shared admission (L2 §8, §9): policy-enabled and budget-permitted. */
function admissionDecision(ctx: AssembleContext): ReuseAdmissionDecision {
  if (!ctx.config.admission.enabled) {
    return { action: "skip", reason_code: "reuse_disabled", detail: "shared admission disabled by policy (§9)" };
  }
  if (!ctx.network.budget_verdict.allowed) {
    return { action: "skip", reason_code: "budget_not_permitted", detail: "hard budget does not permit admission (§10.5)" };
  }
  const max = ctx.config.admission.max_admissible_bytes;
  const size = ctx.identity?.size_bytes;
  if (max != null && size != null && size > max) {
    return { action: "skip", reason_code: "budget_not_permitted", detail: `object ${size}B exceeds the admissible size budget ${max}B (§9.4)` };
  }
  return { action: "admit", reason_code: null, detail: "origin-fetched object eligible for atomic shared admission (§8)" };
}

/** Fail-closed bounded rejection for unknown/ambiguous input — never guesses. */
function boundedReject(detail: string, egressClass: EgressClass): ReuseDecisionOutput {
  return {
    decision: ReuseDecisionSchema.parse({ verdict: "reject", path: "failure", reason_code: "unsafe_source" }),
    origin: {
      action: "fail",
      equivalent_authority_id: null,
      reason_code: "unsafe_source",
      attribution: null,
      detail: `${detail}; fail closed, never guess`,
    },
    admission: null,
    shared_lookup_attempted: false,
    quarantine_shared_object: false,
    egress_class: egressClass,
    detail,
  };
}
