/**
 * In-memory ProviderRegistry (§8.2). The composition root (@ecf/cli /
 * control plane) registers elastic providers at startup; spotpick engines
 * resolve them by name (lease.provider / offer.provider).
 */
import { EcfError } from "@ecf/contracts";
import type { Provider, ProviderRegistry } from "@ecf/contracts";

export class InMemoryProviderRegistry implements ProviderRegistry {
  private readonly providers = new Map<string, Provider>();

  /** Duplicate names are a composition bug, not a runtime surprise. */
  register(provider: Provider): void {
    if (this.providers.has(provider.name)) {
      throw new EcfError("conflict", `provider already registered: ${provider.name}`);
    }
    this.providers.set(provider.name, provider);
  }

  get(name: string): Provider | undefined {
    return this.providers.get(name);
  }

  list(): Provider[] {
    return [...this.providers.values()];
  }

  /** Convenience for composition/tests; returns whether the provider existed. */
  unregister(name: string): boolean {
    return this.providers.delete(name);
  }
}
