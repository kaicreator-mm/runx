import { z } from "zod";

const OpaqueRefSchema = z.string()
  .min(1)
  .max(128)
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9._:-]*$/, "must be an opaque approved reference");

export const V06ConditionalFeatureConfigSchema = z.object({
  enabled: z.boolean().default(false),
  profileRef: OpaqueRefSchema.nullish(),
}).strict().superRefine((value, ctx) => {
  if (value.enabled && value.profileRef == null) {
    ctx.addIssue({ code: "custom", path: ["profileRef"], message: "enabled capability requires approved profileRef" });
  }
});
export type V06ConditionalFeatureConfig = z.infer<typeof V06ConditionalFeatureConfigSchema>;

export const V06IngressOperatorConfigSchema = z.object({
  enabled: z.boolean().default(false),
  provider: z.enum(["cloudflare", "operator_proxy"]).nullish(),
  providerProfileRef: OpaqueRefSchema.nullish(),
  approvedCellIngressIdentityRef: OpaqueRefSchema.nullish(),
  /** Permission to request public exposure. Every public action still needs an explicit per-action confirmation. */
  publicExposureEnabled: z.boolean().default(false),
}).strict().superRefine((value, ctx) => {
  if (value.enabled && value.provider == null) {
    ctx.addIssue({ code: "custom", path: ["provider"], message: "enabled ingress requires a provider" });
  }
  if (value.enabled && value.providerProfileRef == null) {
    ctx.addIssue({ code: "custom", path: ["providerProfileRef"], message: "enabled ingress requires approved providerProfileRef" });
  }
  if (value.enabled && value.approvedCellIngressIdentityRef == null) {
    ctx.addIssue({ code: "custom", path: ["approvedCellIngressIdentityRef"], message: "enabled ingress requires approved Cell ingress identity" });
  }
  if (!value.enabled && value.publicExposureEnabled) {
    ctx.addIssue({ code: "custom", path: ["publicExposureEnabled"], message: "public exposure cannot be enabled while ingress is disabled" });
  }
});
export type V06IngressOperatorConfig = z.infer<typeof V06IngressOperatorConfigSchema>;

/**
 * U01 deliberately accepts only approved opaque references.
 * There is no tenant selector, filesystem/export path, provider secret, raw
 * proxy command, docker endpoint or worker address in this schema.
 */
export const CliV06OperatorConfigSchema = z.object({
  workspace: V06ConditionalFeatureConfigSchema.prefault({}),
  network: V06ConditionalFeatureConfigSchema.prefault({}),
  nativeRuntime: V06ConditionalFeatureConfigSchema.prefault({}),
  ingress: V06IngressOperatorConfigSchema.prefault({}),
}).strict();
export type CliV06OperatorConfig = z.infer<typeof CliV06OperatorConfigSchema>;

export const V06QualificationSchema = z.enum([
  "QUALIFIED",
  "NOT_QUALIFIED_DISABLED",
  "BLOCKED_MISSING_EVIDENCE",
]);
export type V06Qualification = z.infer<typeof V06QualificationSchema>;

export const V06HealthSchema = z.enum(["UNKNOWN", "AVAILABLE", "UNAVAILABLE"]);
export type V06Health = z.infer<typeof V06HealthSchema>;

export interface V06CapabilityEvidence {
  qualification: V06Qualification;
  health: V06Health;
  evidenceRef?: string | null;
}

export interface V06CapabilityProjection {
  capability: "workspace_nfs" | "network_optimization" | "native_runtime" | "ingress";
  configured: boolean;
  profileRef: string | null;
  qualification: V06Qualification;
  health: V06Health;
  evidenceRef: string | null;
  conditional: boolean;
}

function projectFeature(
  capability: V06CapabilityProjection["capability"],
  configured: boolean,
  profileRef: string | null | undefined,
  evidence?: V06CapabilityEvidence,
): V06CapabilityProjection {
  if (!configured) {
    return {
      capability,
      configured: false,
      profileRef: profileRef ?? null,
      qualification: "NOT_QUALIFIED_DISABLED",
      health: "UNKNOWN",
      evidenceRef: null,
      conditional: true,
    };
  }
  if (evidence == null) {
    return {
      capability,
      configured: true,
      profileRef: profileRef ?? null,
      qualification: "BLOCKED_MISSING_EVIDENCE",
      health: "UNKNOWN",
      evidenceRef: null,
      conditional: true,
    };
  }
  return {
    capability,
    configured: true,
    profileRef: profileRef ?? null,
    qualification: evidence.qualification,
    health: evidence.health,
    evidenceRef: evidence.evidenceRef ?? null,
    conditional: evidence.qualification !== "QUALIFIED" || evidence.health !== "AVAILABLE",
  };
}

export function projectV06OperatorConfig(
  config: CliV06OperatorConfig,
  evidence: Partial<Record<V06CapabilityProjection["capability"], V06CapabilityEvidence>> = {},
): V06CapabilityProjection[] {
  return [
    projectFeature("workspace_nfs", config.workspace.enabled, config.workspace.profileRef, evidence.workspace_nfs),
    projectFeature("network_optimization", config.network.enabled, config.network.profileRef, evidence.network_optimization),
    projectFeature("native_runtime", config.nativeRuntime.enabled, config.nativeRuntime.profileRef, evidence.native_runtime),
    projectFeature("ingress", config.ingress.enabled, config.ingress.providerProfileRef, evidence.ingress),
  ];
}

export function admitV06ExposureVisibility(input: {
  config: CliV06OperatorConfig;
  visibility: "private" | "authenticated" | "public";
  explicitPublicConfirmation: boolean;
}): { admitted: true } | { admitted: false; reason: "INGRESS_DISABLED" | "PUBLIC_EXPOSURE_DISABLED" | "PUBLIC_CONFIRMATION_REQUIRED" } {
  if (!input.config.ingress.enabled) return { admitted: false, reason: "INGRESS_DISABLED" };
  if (input.visibility !== "public") return { admitted: true };
  if (!input.config.ingress.publicExposureEnabled) {
    return { admitted: false, reason: "PUBLIC_EXPOSURE_DISABLED" };
  }
  if (!input.explicitPublicConfirmation) {
    return { admitted: false, reason: "PUBLIC_CONFIRMATION_REQUIRED" };
  }
  return { admitted: true };
}
