/**
 * GC support (§17.5): list provider-side resources labeled as managed by this
 * deployment so the independent sweeper can decide what to delete. GC only
 * deletes managed AND deployment-matching AND expired resources — this module
 * only LISTS; the sweeper (control plane) applies expiry/grace policy.
 */
import { EcfLabel } from "@ecf/contracts";
import type { ManagedResource } from "@ecf/contracts";
import { apiErrorMessage } from "./client.ts";
import type { AliyunClientFactory } from "./client.ts";
import { DEFAULT_REGIONS, DEFAULT_WORKERS, PROVIDER_NAME } from "./facts.ts";
import { mapLimit } from "./util.ts";

export interface ListManagedOptions {
  clientFactory: AliyunClientFactory;
  /** Used when no explicit region is requested and no regions list is given. */
  defaultRegion?: string;
  regions?: readonly string[];
  workers?: number;
  /** Per-region failures are appended here instead of failing the sweep. */
  warnings?: string[];
}

/**
 * Region coverage (F-C05): an explicit region scopes the sweep to that region;
 * otherwise the CONFIGURED regions list is covered in full — GC must never
 * silently collapse to defaultRegion alone. defaultRegion (which still guides
 * acquire for leases without a region) is unioned in so instances launched
 * through that fallback stay visible to the sweeper. Per-region failures are
 * isolated into `warnings` and never blind the other regions.
 */
function gcRegions(opts: ListManagedOptions, region?: string): string[] {
  if (region) return [region];
  const configured = [...(opts.regions ?? [])];
  if (configured.length === 0) return opts.defaultRegion ? [opts.defaultRegion] : [...DEFAULT_REGIONS];
  if (opts.defaultRegion && !configured.includes(opts.defaultRegion)) {
    return [opts.defaultRegion, ...configured];
  }
  return configured;
}

/**
 * DescribeInstances filtered by Tag (ecf:managed=true + ecf:deployment=X),
 * paged via NextToken. AutoReleaseTime gives the sweeper an expiry hint
 * (§17.4) — DescribeInstances returns it among the full instance attributes.
 */
export async function listManagedResources(
  opts: ListManagedOptions,
  deployment: string,
  region?: string,
): Promise<ManagedResource[]> {
  const regions = gcRegions(opts, region);
  const warnings = opts.warnings ?? [];

  const perRegion = await mapLimit(regions, opts.workers ?? DEFAULT_WORKERS, async (r): Promise<ManagedResource[]> => {
    const out: ManagedResource[] = [];
    try {
      const { ecs } = await opts.clientFactory(r);
      let nextToken: string | undefined;
      do {
        const result = await ecs.describeInstances({
          regionId: r,
          tagFilters: [
            { key: EcfLabel.managed, value: "true" },
            { key: EcfLabel.deployment, value: deployment },
          ],
          maxResults: 100,
          nextToken,
        });
        for (const inst of result.instances) {
          out.push({
            resource_id: inst.instanceId,
            provider: PROVIDER_NAME,
            region: r,
            labels: inst.tags,
            state: inst.status ?? null,
            created_at: inst.creationTime ?? null,
            expires_at_hint: inst.autoReleaseTime ?? null,
          });
        }
        nextToken = result.nextToken ?? undefined;
      } while (nextToken);
    } catch (err) {
      // One bad region must not blind the sweeper to the others.
      warnings.push(`${r}: ${apiErrorMessage(err)}`);
    }
    return out;
  });
  return perRegion.flat();
}
