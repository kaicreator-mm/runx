/**
 * ObservationRecorder — §7.2 startup_observation / availability_observation.
 *
 * Availability is an observation, never the final fact (P6, §18): records
 * worker startup seconds and stock-check outcomes per (provider, region,
 * instance_type) so the offer engine can enrich offers with p50/p95 startup
 * and a sold-out rate. Percentiles use a simple sorted-array nearest-rank
 * method; the sold-out rate is the fraction of "not in stock" checks over the
 * retained window.
 */
import { EcfError } from "@ecf/contracts";
import type { AvailabilityObservation, StartupObservation, Timestamp } from "@ecf/contracts";
import { isoFromClock, systemClock, type Clock } from "./internal.ts";

export interface ObservationRecorderOptions {
  clock?: Clock;
  /** Max stock-check outcomes retained per key for the sold-out rate. */
  stockWindow?: number;
  /** Max startup samples retained per key for percentiles. */
  startupWindow?: number;
}

interface StockCheck {
  in_stock: boolean;
  at: Timestamp;
}

function key(provider: string, region: string, instanceType: string): string {
  return `${provider}|${region}|${instanceType}`;
}

/** Nearest-rank percentile over an ascending-sorted sample. */
export function percentile(sortedAsc: readonly number[], p: number): number {
  if (sortedAsc.length === 0) {
    throw new EcfError("validation", "percentile of empty sample");
  }
  if (p <= 0) return sortedAsc[0] as number;
  if (p >= 100) return sortedAsc[sortedAsc.length - 1] as number;
  const rank = Math.ceil((p / 100) * sortedAsc.length);
  const idx = Math.min(Math.max(rank - 1, 0), sortedAsc.length - 1);
  return sortedAsc[idx] as number;
}

export class ObservationRecorder {
  private readonly clock: Clock;
  private readonly stockWindow: number;
  private readonly startupWindow: number;
  private readonly startups = new Map<string, number[]>();
  private readonly stocks = new Map<string, StockCheck[]>();

  constructor(options: ObservationRecorderOptions = {}) {
    this.clock = options.clock ?? systemClock;
    this.stockWindow = options.stockWindow ?? 100;
    this.startupWindow = options.startupWindow ?? 100;
  }

  /** Record one worker startup duration (seconds) for a machine shape. */
  recordStartup(provider: string, region: string, instanceType: string, seconds: number): void {
    if (!Number.isFinite(seconds) || seconds < 0) {
      throw new EcfError("validation", `invalid startup seconds: ${seconds}`);
    }
    const k = key(provider, region, instanceType);
    const arr = this.startups.get(k) ?? [];
    arr.push(seconds);
    while (arr.length > this.startupWindow) arr.shift();
    this.startups.set(k, arr);
  }

  /** Record the outcome of a stock check (§7.2 availability observation). */
  recordStock(provider: string, region: string, instanceType: string, inStock: boolean): void {
    const k = key(provider, region, instanceType);
    const arr = this.stocks.get(k) ?? [];
    arr.push({ in_stock: inStock, at: isoFromClock(this.clock) });
    while (arr.length > this.stockWindow) arr.shift();
    this.stocks.set(k, arr);
  }

  /** p50/p95 startup seconds from retained samples, or undefined if none. */
  startup(provider: string, region: string, instanceType: string): StartupObservation | undefined {
    const arr = this.startups.get(key(provider, region, instanceType));
    if (!arr || arr.length === 0) return undefined;
    const sorted = [...arr].sort((a, b) => a - b);
    return {
      p50_seconds: percentile(sorted, 50),
      p95_seconds: percentile(sorted, 95),
      samples: sorted.length,
    };
  }

  /** Last in-stock value + sold-out rate over the retained window. */
  availability(provider: string, region: string, instanceType: string): AvailabilityObservation | undefined {
    const arr = this.stocks.get(key(provider, region, instanceType));
    if (!arr || arr.length === 0) return undefined;
    const last = arr[arr.length - 1] as StockCheck;
    const soldOut = arr.filter((c) => !c.in_stock).length;
    return {
      in_stock: last.in_stock,
      checked_at: last.at,
      sold_out_rate: soldOut / arr.length,
    };
  }
}
