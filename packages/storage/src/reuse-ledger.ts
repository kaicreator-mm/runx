/**
 * T11 (#614) — ReuseObjectStore internal ACCOUNTING/EVICTION-BOOKKEEPING
 * ledger (bounded extraction).
 *
 * Owns the in-process bookkeeping that §9.6 accounting snapshots and the
 * refetch-after-eviction gate consult:
 *
 *   - the bounded accounting-event ledger (oldest events drop past the cap;
 *     every append also fans out to the optional `onAccountingEvent` hook —
 *     same order, same bounded behavior as before the extraction);
 *   - the running byte/event totals (`admitted`/`evicted`/`refetch`), which
 *     stay NULL until this process has an observation — missing measurement
 *     is never coerced to zero;
 *   - the per-physical-key eviction markers consumed by the refetch gate
 *     (keyed by the DERIVED PHYSICAL KEY, never the fingerprint).
 *
 * Extracted from ReuseObjectStore (reuse-store.ts) — pure bookkeeping moves;
 * all measurement, eviction-selection and serve algorithms stay in the store.
 */
import type { ReuseEvictionReason } from "@ecf/contracts";
// Erased type-only imports from the owning module: the ledger is an internal
// extraction of ReuseObjectStore bookkeeping, so the public event/snapshot
// shapes stay single-sourced in reuse-store.ts (no runtime cycle).
import type {
  ReuseAccountingEvent,
  ReuseAccountingSnapshot,
} from "./reuse-store.ts";

const EVENT_LEDGER_MAX = 10_000;

export interface ReuseAccountingTotals {
  admittedBytesTotal: number | null;
  evictedBytesTotal: number | null;
  refetchEventCount: number | null;
}

export class ReuseAccountingLedger {
  private readonly onAccountingEvent: ((event: ReuseAccountingEvent) => void) | undefined;
  private readonly accountingLedger: ReuseAccountingEvent[] = [];
  private admittedBytesTotal: number | null = null;
  private evictedBytesTotal: number | null = null;
  private refetchEventCount: number | null = null;
  private readonly evictedMarkers = new Map<string, { refetchSignaled: boolean; reason: ReuseEvictionReason | null }>();

  constructor(onAccountingEvent?: (event: ReuseAccountingEvent) => void) {
    this.onAccountingEvent = onAccountingEvent;
  }

  /** Bounded ledger append (oldest dropped past the cap) + hook fan-out. */
  emit(event: ReuseAccountingEvent): void {
    this.accountingLedger.push(event);
    if (this.accountingLedger.length > EVENT_LEDGER_MAX) {
      this.accountingLedger.splice(0, this.accountingLedger.length - EVENT_LEDGER_MAX);
    }
    this.onAccountingEvent?.(event);
  }

  /** Observed accounting events (bounded in-process ledger; oldest dropped). */
  list(): readonly ReuseAccountingEvent[] {
    return this.accountingLedger;
  }

  totals(): ReuseAccountingTotals {
    return {
      admittedBytesTotal: this.admittedBytesTotal,
      evictedBytesTotal: this.evictedBytesTotal,
      refetchEventCount: this.refetchEventCount,
    };
  }

  /** §9.6 snapshot totals projection (null-preserving, never fabricated). */
  snapshotTotals(): Pick<
    ReuseAccountingSnapshot,
    "admitted_bytes_total" | "evicted_bytes_total" | "refetch_after_eviction_events"
  > {
    const totals = this.totals();
    return {
      admitted_bytes_total: totals.admittedBytesTotal,
      evicted_bytes_total: totals.evictedBytesTotal,
      refetch_after_eviction_events: totals.refetchEventCount,
    };
  }

  addAdmitted(bytes: number): void {
    this.admittedBytesTotal = (this.admittedBytesTotal ?? 0) + bytes;
  }

  addEvicted(bytes: number): void {
    this.evictedBytesTotal = (this.evictedBytesTotal ?? 0) + bytes;
  }

  /** One-time refetch signal accounting per eviction marker. */
  markRefetchSignaled(key: string): void {
    const marker = this.evictedMarkers.get(key);
    if (marker == null || marker.refetchSignaled) return;
    marker.refetchSignaled = true;
    this.refetchEventCount = (this.refetchEventCount ?? 0) + 1;
  }

  marker(key: string): { refetchSignaled: boolean; reason: ReuseEvictionReason | null } | undefined {
    return this.evictedMarkers.get(key);
  }

  setMarker(key: string, reason: ReuseEvictionReason | null): void {
    this.evictedMarkers.set(key, { refetchSignaled: false, reason });
  }

  clearMarker(key: string): void {
    this.evictedMarkers.delete(key);
  }
}
