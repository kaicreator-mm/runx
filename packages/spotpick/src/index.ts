/**
 * @ecf/spotpick — elastic compute engine library (§8.2, §21 M1).
 *
 * Public API surface. Composition (wiring providers, engines and the sweeper
 * together) happens in @ecf/cli / control-plane; this package only exports the
 * building blocks and codes against @ecf/contracts.
 */

// Registry (§8.2)
export { InMemoryProviderRegistry } from "./registry.ts";

// Fake provider — deterministic, dependency-free; reusable by other packages' tests
export { FakeProvider, FAKE_CATALOG, FAKE_REGIONS } from "./fake.ts";
export type { FakeProviderOptions, FakeInstanceSnapshot } from "./fake.ts";

// Offer engine (§8.2 offer / §20 ranking / §18 cache)
export { SpotpickOfferEngine } from "./offer-engine.ts";
export type { SpotpickOfferEngineOptions, OfferWarning, CollectResult } from "./offer-engine.ts";

// Lease engine (§8.2 acquire/observe/renew/release, §17)
export { SpotpickLeaseEngine } from "./lease-engine.ts";
export type { SpotpickLeaseEngineOptions } from "./lease-engine.ts";

// Sweeper / GC (§17.5)
export { Sweeper } from "./sweeper.ts";
export type { SweeperOptions, SweepReport, SweepItem, SweepError, LeaseRecord, LeaseLookup } from "./sweeper.ts";

// Observations (§7.2 startup/availability)
export { ObservationRecorder, percentile } from "./observations.ts";
export type { ObservationRecorderOptions } from "./observations.ts";

// Catalog snapshot (§18)
export { buildCatalog, buildCatalogSnapshot, DEFAULT_CATALOG_REQUIREMENT } from "./catalog.ts";
export type { CatalogBuildOptions, CatalogBuildResult, CatalogBuildWarning } from "./catalog.ts";

// Shared utilities (injectable clock)
export { systemClock, isoFromMillis, isoFromClock, interruptionBand } from "./internal.ts";
export type { Clock } from "./internal.ts";
