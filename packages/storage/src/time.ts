/**
 * Timestamp helper. Contracts timestamps are ISO-8601 UTC strings; nowIso()
 * strips milliseconds, so every timestamp this package produces uses the same
 * canonical form (CONVENTIONS rule 11).
 */
import type { Timestamp } from "@ecf/contracts";

/** Format a Date as the canonical ECF timestamp (ISO-8601 UTC, no millis). */
export function toIsoUtc(date: Date): Timestamp {
  return date.toISOString().replace(/\.\d{3}Z$/, "Z") as Timestamp;
}
