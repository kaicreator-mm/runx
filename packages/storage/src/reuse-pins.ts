/**
 * T11 (#614) — ReuseObjectStore internal PIN/LEASE table (bounded extraction).
 *
 * Owns the in-flight pin/lease lifecycle: which reuse body keys are pinned
 * (served by an active stream/read or an explicit lease) and the lease-id →
 * key reverse map. Physical deletion of a pinned object is refused (`in_use`)
 * by the store surfaces; the table itself only mints, tracks and releases.
 * Extracted from ReuseObjectStore (reuse-store.ts) where lifecycle ownership
 * is unambiguous — the mint/release/idempotence behavior is unchanged (F0):
 * releasing twice is a no-op, an emptied pin set is dropped from the table.
 */
import { randomUUID } from "node:crypto";
// Erased type-only import from the owning module: the public handle shape
// stays single-sourced in reuse-store.ts (no runtime cycle).
import type { ReuseLeaseHandle } from "./reuse-store.ts";

export class ReusePinTable {
  private readonly pins = new Map<string, Set<string>>();
  private readonly leases = new Map<string, string>();

  isPinned(key: string): boolean {
    return this.pins.has(key);
  }

  /** Mint a lease handle for `key`; `release()` is idempotent. */
  acquire(key: string, holder: string | null): ReuseLeaseHandle {
    const leaseId = `lease-${randomUUID()}`;
    let set = this.pins.get(key);
    if (set == null) {
      set = new Set();
      this.pins.set(key, set);
    }
    set.add(leaseId);
    this.leases.set(leaseId, key);
    const leases = this.leases;
    const pins = this.pins;
    return {
      leaseId,
      key,
      holder,
      release(): void {
        ReusePinTable.releaseLease(leases, pins, leaseId);
      },
    };
  }

  /** Mint an internal (anonymous) pin for `key`; returns the lease id. */
  pin(key: string): string {
    const leaseId = `lease-${randomUUID()}`;
    let set = this.pins.get(key);
    if (set == null) {
      set = new Set();
      this.pins.set(key, set);
    }
    set.add(leaseId);
    this.leases.set(leaseId, key);
    return leaseId;
  }

  /** Release a pin/lease by id (idempotent; unknown ids are a no-op). */
  release(leaseId: string): void {
    ReusePinTable.releaseLease(this.leases, this.pins, leaseId);
  }

  private static releaseLease(
    leases: Map<string, string>,
    pins: Map<string, Set<string>>,
    leaseId: string,
  ): void {
    const key = leases.get(leaseId);
    if (key == null) return; // idempotent
    leases.delete(leaseId);
    const set = pins.get(key);
    if (set != null) {
      set.delete(leaseId);
      if (set.size === 0) pins.delete(key);
    }
  }
}
