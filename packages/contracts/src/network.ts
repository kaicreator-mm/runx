/**
 * Network domain contracts (§10). Network is a first-class resource and a
 * hard gate (P5): internal first, no public IP workers, unified egress,
 * byte accounting, hard budgets, egress classes.
 */
import { z } from "zod";
import { ByteSizeSchema, parseBytes } from "./common.ts";

/** Egress classes, frozen (§10.4). Default: registries. */
export const EgressClassSchema = z.enum(["none", "internal", "registries", "allowlist", "internet"]);
export type EgressClass = z.infer<typeof EgressClassSchema>;

export const DEFAULT_EGRESS_CLASS: EgressClass = "registries";

/** What a budget violation triggers (§10.5) — decided by job policy. */
export const BudgetActionSchema = z.enum(["deny", "throttle", "terminate"]);
export type BudgetAction = z.infer<typeof BudgetActionSchema>;

export const NetworkSpecSchema = z.object({
  egress_class: EgressClassSchema.default(DEFAULT_EGRESS_CLASS),
  max_mbps: z.number().positive().nullish(),
  max_external_bytes: ByteSizeSchema.nullish(),
  /** Estimated external traffic cost ceiling, base currency. */
  max_external_cost: z.number().nonnegative().nullish(),
  /** Declared destinations for egress_class=allowlist. */
  allowlist: z.array(z.string()).default([]),
  budget_action: BudgetActionSchema.default("deny"),
});
export type NetworkSpec = z.infer<typeof NetworkSpecSchema>;

/**
 * Destination categories resolved by the egress gateway / dependency proxies
 * (§10.2, §10.6). "internal" covers platform + provider-internal services
 * (OSS/ACR internal endpoints, provider mirrors, DNS/NTP — §10.3).
 */
export const DestinationCategorySchema = z.enum([
  "platform",
  "provider_internal",
  "acr",
  "oss",
  "npm_proxy",
  "pypi_proxy",
  "maven_proxy",
  "git_mirror",
  "os_mirror",
  "registered_dependency_source",
  "allowlisted",
  "internet",
  "blocked",
]);
export type DestinationCategory = z.infer<typeof DestinationCategorySchema>;

const INTERNAL_CATEGORIES: readonly DestinationCategory[] = ["platform", "provider_internal"];

const REGISTRIES_CATEGORIES: readonly DestinationCategory[] = [
  ...INTERNAL_CATEGORIES,
  "acr",
  "oss",
  "npm_proxy",
  "pypi_proxy",
  "maven_proxy",
  "git_mirror",
  "os_mirror",
  "registered_dependency_source",
];

/** Is a destination category permitted under the given egress class? (§10.4) */
export function categoryAllowedByClass(cls: EgressClass, category: DestinationCategory): boolean {
  switch (cls) {
    case "none":
      return false;
    case "internal":
      return INTERNAL_CATEGORIES.includes(category);
    case "registries":
      return REGISTRIES_CATEGORIES.includes(category);
    case "allowlist":
      return REGISTRIES_CATEGORIES.includes(category) || category === "allowlisted";
    case "internet":
      return category !== "blocked";
  }
}

/**
 * Provider metadata endpoints that workers must NOT be able to reach (§16.6).
 * The node agent reads interruption metadata only through a controlled path.
 */
export const METADATA_ENDPOINTS: readonly string[] = [
  "100.100.100.200", // Aliyun
  "169.254.169.254", // Tencent / GCP / Azure / generic
  "169.254.0.23", // AWS
  "fd00:ec2::254", // AWS IPv6
];

// ---------------------------------------------------------------------------
// Usage accounting + hard budget (§10.5)
// ---------------------------------------------------------------------------

export const NetworkUsageSchema = z.object({
  external_bytes: z.number().int().nonnegative().default(0),
  internal_bytes: z.number().int().nonnegative().default(0),
  by_category: z.record(z.string(), z.number().int().nonnegative()).default({}),
  estimated_cost: z.number().nonnegative().default(0),
  updated_at: z.string().nullish(),
});
export type NetworkUsage = z.infer<typeof NetworkUsageSchema>;

export const BudgetVerdictSchema = z.object({
  allowed: z.boolean(),
  action: BudgetActionSchema.nullish(),
  reason: z.string().nullish(),
  remaining_bytes: z.number().int().nullish(),
  remaining_cost: z.number().nullish(),
});
export type BudgetVerdict = z.infer<typeof BudgetVerdictSchema>;

/**
 * Hard budget evaluation — NOT a scheduling score (P5, §10.5). When bytes or
 * cost exceed the ceiling the configured action must be enforced.
 */
export function evaluateNetworkBudget(spec: NetworkSpec, usage: NetworkUsage): BudgetVerdict {
  const maxBytes = spec.max_external_bytes != null ? parseBytes(spec.max_external_bytes) : null;
  if (maxBytes !== null && usage.external_bytes >= maxBytes) {
    return {
      allowed: false,
      action: spec.budget_action,
      reason: `external bytes ${usage.external_bytes} >= budget ${maxBytes}`,
      remaining_bytes: 0,
      remaining_cost: null,
    };
  }
  if (spec.max_external_cost != null && usage.estimated_cost >= spec.max_external_cost) {
    return {
      allowed: false,
      action: spec.budget_action,
      reason: `estimated external cost ${usage.estimated_cost} >= budget ${spec.max_external_cost}`,
      remaining_bytes: maxBytes !== null ? maxBytes - usage.external_bytes : null,
      remaining_cost: 0,
    };
  }
  return {
    allowed: true,
    action: null,
    reason: null,
    remaining_bytes: maxBytes !== null ? maxBytes - usage.external_bytes : null,
    remaining_cost:
      spec.max_external_cost != null ? spec.max_external_cost - usage.estimated_cost : null,
  };
}

/** Compiled egress policy handed to gateways / node firewalls. */
export const EgressPolicySchema = z.object({
  egress_class: EgressClassSchema,
  allowed_categories: z.array(DestinationCategorySchema).default([]),
  allowed_domains: z.array(z.string()).default([]),
  blocked_endpoints: z.array(z.string()).default([...METADATA_ENDPOINTS]),
  max_mbps: z.number().positive().nullish(),
  max_external_bytes: z.number().int().nonnegative().nullish(),
  max_external_cost: z.number().nonnegative().nullish(),
  budget_action: BudgetActionSchema.default("deny"),
});
export type EgressPolicy = z.infer<typeof EgressPolicySchema>;

export function compileEgressPolicy(spec: NetworkSpec): EgressPolicy {
  const all = [
    "platform",
    "provider_internal",
    "acr",
    "oss",
    "npm_proxy",
    "pypi_proxy",
    "maven_proxy",
    "git_mirror",
    "os_mirror",
    "registered_dependency_source",
    "allowlisted",
    "internet",
  ] as const satisfies readonly DestinationCategory[];
  return {
    egress_class: spec.egress_class,
    allowed_categories: all.filter((c) => categoryAllowedByClass(spec.egress_class, c)),
    allowed_domains: spec.allowlist,
    blocked_endpoints: [...METADATA_ENDPOINTS],
    max_mbps: spec.max_mbps ?? null,
    max_external_bytes: spec.max_external_bytes != null ? parseBytes(spec.max_external_bytes) : null,
    max_external_cost: spec.max_external_cost ?? null,
    budget_action: spec.budget_action,
  };
}
