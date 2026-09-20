/**
 * Internal helpers shared across @ecf/spotpick modules: injectable clock
 * (conventions: deterministic behavior, tests use fake timers), timestamp
 * formatting and error-message extraction. Not domain logic.
 */
import type { Timestamp } from "@ecf/contracts";

/** Injectable wall clock returning epoch milliseconds. */
export type Clock = () => number;

export const systemClock: Clock = () => Date.now();

/** ISO-8601 UTC (second precision, matching contracts nowIso) from epoch ms. */
export function isoFromMillis(ms: number): Timestamp {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
}

export function isoFromClock(clock: Clock): Timestamp {
  return isoFromMillis(clock());
}

/** ISO timestamp → epoch ms; NaN when the string is not parseable. */
export function millisOf(ts: string): number {
  return Date.parse(ts);
}

/** Best-effort human-readable message for a caught value. */
export function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Coarse interruption-rate band (§18 advice). Rates are fractions per hour:
 * <5% low, <15% medium, otherwise high. Empty string when unknown.
 */
export function interruptionBand(rate: number | null | undefined): string {
  if (rate == null || Number.isNaN(rate)) return "";
  if (rate < 0.05) return "low";
  if (rate < 0.15) return "medium";
  return "high";
}
