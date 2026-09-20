/**
 * `ecf offers --cpu N --mem G [--provider p]… [--region r]… [--billing b] [--hours h] [--top 10] [--check-stock] [--json]`
 *
 * Ranked market data straight from the spotpick OfferEngine (§8.2/§20) — no
 * control plane involved. Cheapest expected total first (rerun factor for
 * spot interruption exposure included).
 */
import { parseArgs } from "node:util";
import { ComputeRequirementSchema, EcfError } from "@ecf/contracts";
import type { Billing } from "@ecf/contracts";
import { SpotpickOfferEngine } from "@ecf/spotpick";
import { loadConfig } from "../config.ts";
import { buildRegistry } from "../compose.ts";
import { fmtNum, printJson, printTable, usageError } from "../context.ts";
import type { CommandContext } from "../context.ts";

export async function run(args: string[], ctx: CommandContext): Promise<number> {
  const { values } = parseArgs({
    args,
    options: {
      provider: { type: "string", multiple: true },
      region: { type: "string", multiple: true },
      cpu: { type: "string" },
      mem: { type: "string" },
      arch: { type: "string" },
      billing: { type: "string" },
      hours: { type: "string" },
      top: { type: "string", default: "10" },
      "check-stock": { type: "boolean", default: false },
      dev: { type: "boolean", default: false },
      config: { type: "string" },
      json: { type: "boolean", default: false },
    },
    allowPositionals: false,
  });

  if (!values.cpu || !values.mem) throw usageError("offers requires --cpu N and --mem G");
  const cpu = Number(values.cpu);
  const mem = Number(values.mem);
  const hours = values.hours !== undefined ? Number(values.hours) : 1;
  const top = Number(values.top);
  if (!Number.isInteger(cpu) || cpu < 1) throw usageError(`--cpu must be a positive integer, got: ${values.cpu}`);
  if (!(mem > 0)) throw usageError(`--mem must be a positive number, got: ${values.mem}`);
  if (!(hours > 0)) throw usageError(`--hours must be positive, got: ${values.hours}`);
  if (!Number.isInteger(top) || top < 1) throw usageError(`--top must be a positive integer, got: ${values.top}`);

  const billing = (values.billing ? values.billing.split(",").map((s) => s.trim()) : undefined) as Billing[] | undefined;
  const req = ComputeRequirementSchema.safeParse({
    cpu,
    memory_gib: mem,
    arch: values.arch ?? "x86_64",
    regions: values.region ?? [],
    billing: billing ?? ["spot", "on_demand"],
    max_seconds: Math.max(60, Math.round(hours * 3600)),
    expected_hours: hours,
    interruptible: true,
  });
  if (!req.success) throw new EcfError("validation", `invalid offer requirement: ${req.error.message}`, req.error.issues);

  const { config } = loadConfig(values.config, ctx.env);
  const { registry, warnings } = buildRegistry(config, {
    dev: values.dev,
    env: ctx.env,
    only: values.provider && values.provider.length > 0 ? values.provider : undefined,
    warn: (m) => ctx.stderr(`[ecf] warning: ${m}`),
  });
  if (registry.list().length === 0) {
    throw new EcfError(
      "validation",
      `no providers available (requested: ${values.provider?.join(", ") ?? "from config"}); enable one via --dev, ECF_PROVIDER_FAKE/ALIYUN/TENCENT or ecf.config.json. Warnings: ${warnings.join("; ") || "none"}`,
    );
  }

  const engine = new SpotpickOfferEngine(registry);
  const estimates = await engine.rank(req.data);
  const shown = estimates.slice(0, top);

  const stocks: (boolean | null)[] = values["check-stock"]
    ? await Promise.all(
        shown.map(async (e) => {
          try {
            return await engine.checkStock(e.offer);
          } catch {
            return null; // stock check failed → unknown, never fatal here
          }
        }),
      )
    : shown.map(() => null);

  if (values.json) {
    printJson(ctx, {
      requirement: req.data,
      warnings,
      total_offers: estimates.length,
      offers: shown.map((e, i) => ({
        rank: i + 1,
        offer: e.offer,
        hourly: e.hourly,
        rerun_factor: e.rerun_factor,
        total: e.total,
        in_stock: stocks[i] ?? undefined,
      })),
    });
    return 0;
  }

  printTable(
    ctx,
    ["#", "PROVIDER", "REGION/ZONE", "TYPE", "VCPU", "GiB", "BILLING", "PRICE/h", "TOTAL", "RERUN", "STOCK"],
    shown.map((e, i) => [
      i + 1,
      e.offer.provider,
      `${e.offer.region}/${e.offer.zone || "-"}`,
      e.offer.instance_type,
      e.offer.vcpu,
      e.offer.memory_gib,
      e.offer.billing,
      `${fmtNum(e.offer.price_per_hour)} ${e.offer.currency}`,
      `${fmtNum(e.total)} CNY`,
      e.offer.billing === "spot" ? `${fmtNum(e.rerun_factor * 100, 1)}% (${e.offer.interruption_band || "-"})` : "-",
      stocks[i] === null ? "-" : stocks[i] ? "yes" : "NO",
    ]),
  );
  if (estimates.length > shown.length) ctx.stdout(`(${estimates.length - shown.length} more offers hidden — raise --top)`);
  return 0;
}
