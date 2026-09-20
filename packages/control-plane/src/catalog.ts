/**
 * CatalogService — periodic market-data snapshots (§18). Refresh cadence is
 * policy-driven (instance catalog low frequency, spot prices at provider
 * granularity); the snapshot source is an injected refresher so no real
 * provider API is ever touched from this package.
 */
import { z } from "zod";
import { CatalogRefreshPolicySchema, CatalogSnapshotSchema, newId } from "@ecf/contracts";
import type { CatalogRefreshPolicy, CatalogSnapshot, Timestamp } from "@ecf/contracts";
import { defaultClock, secondsBetween } from "./config.ts";
import type { Clock } from "./config.ts";
import type { Store } from "./store/sqlite.ts";

/** Refreshers hand back raw (schema-input) fragments; defaults are applied on parse. */
export type CatalogSnapshotInput = z.input<typeof CatalogSnapshotSchema>;
export type CatalogRefresher = (now: Timestamp) => Promise<Partial<CatalogSnapshotInput>>;

export interface CatalogServiceDeps {
  store: Store;
  refresher: CatalogRefresher;
  deployment: string;
  policy?: CatalogRefreshPolicy;
  clock?: Clock;
}

export class CatalogService {
  private readonly store: Store;
  private readonly refresher: CatalogRefresher;
  private readonly deployment: string;
  private readonly policy: CatalogRefreshPolicy;
  private readonly clock: Clock;

  constructor(deps: CatalogServiceDeps) {
    this.store = deps.store;
    this.refresher = deps.refresher;
    this.deployment = deps.deployment;
    this.policy = deps.policy ?? CatalogRefreshPolicySchema.parse({});
    this.clock = deps.clock ?? defaultClock;
  }

  /** Fetch + persist one snapshot. */
  async refresh(now?: Timestamp): Promise<CatalogSnapshot> {
    const at = now ?? this.clock();
    const partial = await this.refresher(at);
    const snapshot = CatalogSnapshotSchema.parse({
      ...partial,
      snapshot_id: partial.snapshot_id ?? newId("catalog"),
      fetched_at: partial.fetched_at ?? at,
      deployment: partial.deployment ?? this.deployment,
    });
    this.store.insertCatalog({ id: snapshot.snapshot_id, fetched_at: snapshot.fetched_at, payload: snapshot });
    return snapshot;
  }

  /** Refresh only when the finest policy granularity (spot prices) is due (§18). */
  async refreshIfDue(now?: Timestamp): Promise<CatalogSnapshot | null> {
    const at = now ?? this.clock();
    const latest = this.getLatest();
    if (latest && secondsBetween(latest.fetched_at, at) < this.policy.spot_price_seconds) return null;
    return this.refresh(at);
  }

  getLatest(): CatalogSnapshot | undefined {
    const row = this.store.getLatestCatalog();
    return row ? (row.payload as CatalogSnapshot) : undefined;
  }
}
