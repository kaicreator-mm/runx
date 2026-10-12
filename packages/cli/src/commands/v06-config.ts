/**
 * U01 CLI configuration/projection command module.
 * X01 owns final command registration and live CP evidence wiring.
 */
import { parseArgs } from "node:util";
import { loadConfig } from "../config.ts";
import type { CommandContext } from "../context.ts";
import { printJson, printKeyValues, printTable, usageError } from "../context.ts";
import {
  admitV06ExposureVisibility,
  projectV06OperatorConfig,
} from "../v06-product-config.ts";

export async function runV06Config(args: string[], ctx: CommandContext): Promise<number> {
  const OPTIONS = {
    config: { type: "string" },
    json: { type: "boolean", default: false },
    visibility: { type: "string" },
    "confirm-public": { type: "boolean", default: false },
  } as const;
  const { values } = parseArgs({ args, options: OPTIONS, allowPositionals: false });
  const { config } = loadConfig(values.config, ctx.env);
  const projection = projectV06OperatorConfig(config.v06);

  if (values.visibility != null) {
    if (!["private", "authenticated", "public"].includes(values.visibility)) {
      throw usageError("--visibility must be private|authenticated|public");
    }
    const admission = admitV06ExposureVisibility({
      config: config.v06,
      visibility: values.visibility as "private" | "authenticated" | "public",
      explicitPublicConfirmation: values["confirm-public"] === true,
    });
    if (!admission.admitted) {
      throw usageError(`v0.6 exposure request denied: ${admission.reason}`);
    }
  }

  if (values.json) {
    printJson(ctx, {
      deployment: config.deployment,
      capabilities: projection,
      ingress: {
        provider: config.v06.ingress.provider ?? null,
        approvedCellIngressIdentityRef: config.v06.ingress.approvedCellIngressIdentityRef ?? null,
        publicExposureEnabled: config.v06.ingress.publicExposureEnabled,
      },
    });
    return 0;
  }

  printKeyValues(ctx, [
    ["deployment", config.deployment],
    ["ingress.provider", config.v06.ingress.provider],
    ["ingress.guard_ref", config.v06.ingress.approvedCellIngressIdentityRef],
    ["public_exposure", config.v06.ingress.publicExposureEnabled ? "enabled (per-action confirmation required)" : "disabled"],
  ]);
  ctx.stdout("");
  printTable(ctx, ["CAPABILITY", "CONFIGURED", "QUALIFICATION", "HEALTH", "PROFILE_REF"], projection.map((p) => [
    p.capability, p.configured, p.qualification, p.health, p.profileRef,
  ]));
  return 0;
}
