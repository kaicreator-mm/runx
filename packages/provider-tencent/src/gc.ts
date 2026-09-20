/**
 * GC support (§17.5): list CVM instances tagged as managed by a deployment,
 * for the independent sweeper. GC itself decides expiry/grace — we only report
 * provider-side truth (P6).
 *
 * Tag filtering uses DescribeInstances filters `tag:<key>` (documented CVM
 * filter form for tag key/value pairs). Region failures are isolated: a
 * region whose API errors is skipped and recorded in the returned warnings
 * (the sweeper must treat partial listings as "report only", never as proof
 * of absence).
 */
import { EcfLabel } from "@ecf/contracts";
import type { ManagedResource } from "@ecf/contracts";
import type { CvmClientFactory, CvmInstance } from "./client.ts";
import { TENCENT_DEFAULT_REGIONS } from "./facts.ts";

export interface ListManagedResult {
  resources: ManagedResource[];
  warnings: string[];
}

export function instanceToManagedResource(instance: CvmInstance, region: string): ManagedResource | null {
  if (!instance.InstanceId) return null;
  const labels: Record<string, string> = {};
  for (const tag of instance.Tags ?? []) labels[tag.Key] = tag.Value;
  return {
    resource_id: instance.InstanceId,
    provider: "tencent",
    region,
    labels,
    state: instance.InstanceState ?? null,
    created_at: instance.CreatedTime ?? null,
    expires_at_hint: labels[EcfLabel.expiresAt] ?? null,
  };
}

export async function listManagedInRegion(
  factory: CvmClientFactory,
  deployment: string,
  region: string,
): Promise<ManagedResource[]> {
  const client = await factory(region);
  const resources: ManagedResource[] = [];
  let offset = 0;
  const limit = 100;
  for (;;) {
    const resp = await client.DescribeInstances({
      Filters: [
        { Name: `tag:${EcfLabel.managed}`, Values: ["true"] },
        { Name: `tag:${EcfLabel.deployment}`, Values: [deployment] },
      ],
      Offset: offset,
      Limit: limit,
    });
    for (const instance of resp.InstanceSet ?? []) {
      const mapped = instanceToManagedResource(instance, region);
      if (mapped) resources.push(mapped);
    }
    const total = resp.TotalCount ?? 0;
    offset += limit;
    if (offset >= total || (resp.InstanceSet ?? []).length === 0) break;
  }
  return resources;
}

/** Best-effort across regions; failing regions surface as warnings. */
export async function listManagedAcrossRegions(
  factory: CvmClientFactory,
  deployment: string,
  regions?: readonly string[],
): Promise<ListManagedResult> {
  const effective = regions && regions.length > 0 ? regions : TENCENT_DEFAULT_REGIONS;
  const resources: ManagedResource[] = [];
  const warnings: string[] = [];
  for (const region of effective) {
    try {
      resources.push(...(await listManagedInRegion(factory, deployment, region)));
    } catch (err) {
      warnings.push(
        `tencent gc region ${region}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  return { resources, warnings };
}
