/**
 * Engine interfaces consumed by the control plane and adapters. The spotpick
 * package implements these (§8.2); the control plane codes against them so
 * packages stay decoupled and composition happens in the CLI.
 */
import { z } from "zod";
import type { ComputeOffer, ComputeRequirement } from "./compute.ts";
import type { CostEstimate } from "./cost.ts";
import type { AcquireResult, ComputeLease, ObserveResult, ReleaseResult, RenewResult } from "./lease.ts";
import type { LaunchSpec, Provider } from "./provider.ts";

export interface ProviderRegistry {
  register(provider: Provider): void;
  get(name: string): Provider | undefined;
  list(): Provider[];
}

export interface OfferEngine {
  /** Collect offers across all registered providers that may satisfy `req` (catalog-cached). */
  collectOffers(req: ComputeRequirement): Promise<ComputeOffer[]>;
  /** Ranked estimates, cheapest expected total first (§20). */
  rank(req: ComputeRequirement): Promise<CostEstimate[]>;
  /** Right-before-launch stock check (P6: provider API is the final truth). */
  checkStock(offer: ComputeOffer): Promise<boolean>;
}

export interface LeaseEngine {
  acquire(lease: ComputeLease, spec: LaunchSpec): Promise<AcquireResult>;
  observe(lease: ComputeLease): Promise<ObserveResult>;
  renew(lease: ComputeLease, expiresAt: string): Promise<RenewResult>;
  release(lease: ComputeLease): Promise<ReleaseResult>;
}

export const ManagedResourceSchema = z.object({
  resource_id: z.string(),
  provider: z.string(),
  region: z.string(),
  labels: z.record(z.string(), z.string()).default({}),
  state: z.string().nullish(),
  created_at: z.string().nullish(),
  expires_at_hint: z.string().nullish(),
});
export type ManagedResource = z.infer<typeof ManagedResourceSchema>;

/** Optional provider capability supporting the independent sweeper (§17.5). */
export interface GcSupport {
  /** List provider-side resources labeled as managed by this deployment. */
  listManaged(deployment: string, region?: string): Promise<ManagedResource[]>;
}

export function supportsGc(provider: Provider): provider is Provider & GcSupport {
  return typeof (provider as Partial<GcSupport>).listManaged === "function";
}
