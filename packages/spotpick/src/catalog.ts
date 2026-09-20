/**
 * Catalog snapshot builder (§18 Catalog / Market Data).
 *
 * Turns each provider's listOffers output + providerFacts into a serializable
 * contracts CatalogSnapshot: deduped instance-type facts, one price fact per
 * offer, and interruption advice derived from the offers' spot interruption
 * fields. The control plane syncs this periodically so a job submission never
 * queries every provider API live (availability stays an observation, P6).
 *
 * Per-provider failures degrade to warnings, never a thrown build.
 */
import { CatalogSnapshotSchema, ComputeRequirementSchema } from "@ecf/contracts";
import type {
  CatalogSnapshot,
  ComputeOffer,
  ComputeRequirement,
  InterruptionAdvice,
  InstanceTypeFact,
  PriceFact,
  Provider,
  ProviderFacts,
} from "@ecf/contracts";
import { errMessage, interruptionBand, isoFromClock, systemClock, type Clock } from "./internal.ts";

/** Broad requirement used when the caller doesn't supply one (§18 full sync). */
export const DEFAULT_CATALOG_REQUIREMENT: ComputeRequirement = ComputeRequirementSchema.parse({
  cpu: 1,
  memory_gib: 1,
  max_seconds: 3600,
  billing: ["spot", "on_demand"],
});

export interface CatalogBuildWarning {
  provider: string;
  message: string;
}

export interface CatalogBuildOptions {
  deployment?: string;
  clock?: Clock;
  /** Query passed to each provider's listOffers; default is broad. */
  requirement?: ComputeRequirement;
  /** Explicit snapshot id; default is a deterministic content hash. */
  snapshotId?: string;
  onWarning?: (warning: CatalogBuildWarning) => void;
}

export interface CatalogBuildResult {
  snapshot: CatalogSnapshot;
  warnings: CatalogBuildWarning[];
  /** Provider facts collected alongside the offers (billing rules etc.). */
  facts: ProviderFacts[];
}

/**
 * Collect offers + facts from all providers and assemble a CatalogSnapshot.
 * Returns the snapshot plus any degradation warnings and the raw facts.
 */
export async function buildCatalog(
  providers: readonly Provider[],
  opts: CatalogBuildOptions = {},
): Promise<CatalogBuildResult> {
  const clock = opts.clock ?? systemClock;
  const fetchedAt = isoFromClock(clock);
  const req = opts.requirement ?? DEFAULT_CATALOG_REQUIREMENT;
  const providerList = [...providers];
  const warnings: CatalogBuildWarning[] = [];
  const facts: ProviderFacts[] = [];

  const settled = await Promise.allSettled(
    providerList.map(async (p) => {
      // Pull facts too: a provider whose facts call throws is degraded even if
      // listOffers would have worked, and facts carry the billing currency.
      const providerFacts = p.providerFacts();
      const offers = await p.listOffers(req);
      return { providerFacts, offers };
    }),
  );

  const instanceTypes: InstanceTypeFact[] = [];
  const seenInstanceTypes = new Set<string>();
  const prices: PriceFact[] = [];
  const advice: InterruptionAdvice[] = [];
  const seenAdvice = new Set<string>();
  const providerNames: string[] = [];

  for (const [i, res] of settled.entries()) {
    const provider = providerList[i];
    const name = provider?.name ?? `#${i}`;
    providerNames.push(name);
    if (res.status === "rejected") {
      const warning = { provider: name, message: errMessage(res.reason) };
      warnings.push(warning);
      opts.onWarning?.(warning);
      continue;
    }
    const { providerFacts: pf, offers } = res.value;
    facts.push(pf);
    for (const offer of offers) {
      collectOffer(offer, pf, instanceTypes, seenInstanceTypes, prices, advice, seenAdvice);
    }
  }

  const snapshotInput = {
    snapshot_id: opts.snapshotId ?? deterministicSnapshotId(fetchedAt, providerNames),
    fetched_at: fetchedAt,
    deployment: opts.deployment ?? "",
    providers: providerNames,
    instance_types: instanceTypes,
    prices,
    advice,
  };
  return { snapshot: CatalogSnapshotSchema.parse(snapshotInput), warnings, facts };
}

/** Convenience wrapper returning just the snapshot (task-facing signature). */
export async function buildCatalogSnapshot(
  providers: readonly Provider[],
  opts: CatalogBuildOptions = {},
): Promise<CatalogSnapshot> {
  const { snapshot } = await buildCatalog(providers, opts);
  return snapshot;
}

function collectOffer(
  offer: ComputeOffer,
  facts: ProviderFacts,
  instanceTypes: InstanceTypeFact[],
  seenInstanceTypes: Set<string>,
  prices: PriceFact[],
  advice: InterruptionAdvice[],
  seenAdvice: Set<string>,
): void {
  const itKey = `${offer.provider}|${offer.instance_type}`;
  if (!seenInstanceTypes.has(itKey)) {
    seenInstanceTypes.add(itKey);
    instanceTypes.push({
      provider: offer.provider,
      instance_type: offer.instance_type,
      vcpu: offer.vcpu,
      memory_gib: offer.memory_gib,
      gpu: offer.gpu,
      gpu_model: offer.gpu_model,
      arch: offer.arch,
      capabilities: [...offer.capabilities],
    });
  }

  prices.push({
    provider: offer.provider,
    region: offer.region,
    zone: offer.zone,
    instance_type: offer.instance_type,
    billing: offer.billing,
    price_per_hour: offer.price_per_hour,
    currency: offer.currency || facts.billing_rules.currency,
    observed_at: offer.fetched_at,
    source: offer.source,
  });

  // Interruption advice comes from spot offers' interruption fields (§18).
  if (offer.billing === "spot") {
    const advKey = `${offer.provider}|${offer.region}|${offer.zone}|${offer.instance_type}`;
    if (!seenAdvice.has(advKey)) {
      seenAdvice.add(advKey);
      advice.push({
        provider: offer.provider,
        region: offer.region,
        zone: offer.zone,
        instance_type: offer.instance_type,
        interruption_rate: offer.interruption_rate ?? undefined,
        band: offer.interruption_band || interruptionBand(offer.interruption_rate),
      });
    }
  }
}

function deterministicSnapshotId(fetchedAt: string, providerNames: readonly string[]): string {
  // Cheap, dependency-free deterministic id (no crypto needed for a label).
  const basis = `${fetchedAt}|${[...providerNames].sort().join(",")}`;
  let hash = 0;
  for (let i = 0; i < basis.length; i++) {
    hash = (hash * 31 + basis.charCodeAt(i)) | 0;
  }
  return `cat-${fetchedAt.replace(/[-:TZ]/g, "")}-${(hash >>> 0).toString(16).padStart(8, "0")}`;
}
