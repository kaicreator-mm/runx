/**
 * Right-before-launch stock check (P6: the provider API is the final truth).
 *
 * DescribeAvailableResource with PostPaid + SpotAsPriceGo/NoSpot per billing —
 * exactly like the Python predecessor's check_stock.
 */
import type { ComputeOffer } from "@ecf/contracts";
import type { EcsClientLike } from "./client.ts";

/** Can this exact offer be bought right now? (availability is an observation, §18) */
export async function checkOfferStock(ecs: EcsClientLike, offer: ComputeOffer): Promise<boolean> {
  const result = await ecs.describeAvailableResource({
    regionId: offer.region,
    zoneId: offer.zone !== "" ? offer.zone : undefined,
    instanceType: offer.instance_type,
    instanceChargeType: "PostPaid",
    spotStrategy: offer.billing === "spot" ? "SpotAsPriceGo" : "NoSpot",
    destinationResource: "InstanceType",
  });
  for (const zone of result.zones) {
    for (const sr of zone.supportedResources) {
      if (sr.value === offer.instance_type && sr.status === "Available") return true;
    }
  }
  return false;
}
