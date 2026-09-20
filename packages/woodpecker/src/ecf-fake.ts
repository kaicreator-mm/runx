/**
 * In-package fake of the ECF control-plane lease client. Records every call so
 * tests can assert exact lease accounting (§22 E6, AC9) with no network. Also
 * reusable by other packages' e2e suites.
 */
import { nowIso } from "@ecf/contracts";
import type {
  AcquireAgentLeaseRequest,
  AgentLeaseInfo,
  AgentLeaseState,
  EcfLeaseClient,
  LeasePurpose,
} from "./types.ts";

export class FakeEcfLeaseClient implements EcfLeaseClient {
  /** Every acquire request received (including duplicate idempotency keys). */
  readonly acquireCalls: AcquireAgentLeaseRequest[] = [];
  readonly releaseCalls: { leaseId: string; reason: string }[] = [];
  readonly listCalls: LeasePurpose[] = [];
  /** Incremented when acquireAgentLease is called with an already-seen key. */
  dedupCount = 0;
  /**
   * When true (default), an acquired lease is immediately visible via
   * listAgentLeases. Set false to simulate control-plane lag so the scaler's
   * in-flight tracking is exercised.
   */
  immediate = true;

  private readonly leases = new Map<string, AgentLeaseInfo>();
  private readonly byKey = new Map<string, string>();
  private counter = 0;

  async listAgentLeases(purpose: LeasePurpose): Promise<AgentLeaseInfo[]> {
    this.listCalls.push(purpose);
    return [...this.leases.values()].map((l) => ({ ...l }));
  }

  async acquireAgentLease(req: AcquireAgentLeaseRequest): Promise<{ lease_id: string }> {
    this.acquireCalls.push(req);
    const existing = this.byKey.get(req.idempotency_key);
    if (existing !== undefined) {
      // Idempotent dedup (§17.1): same key -> same lease, no new resource.
      this.dedupCount++;
      return { lease_id: existing };
    }
    const leaseId = `lease-${++this.counter}`;
    this.byKey.set(req.idempotency_key, leaseId);
    if (this.immediate) {
      this.leases.set(leaseId, {
        lease_id: leaseId,
        state: "Acquiring",
        idle_since: undefined,
        created_at: nowIso(),
        agent_name: req.agent_name,
        resource_class: "elastic",
      });
    }
    return { lease_id: leaseId };
  }

  async releaseLease(leaseId: string, reason: string): Promise<void> {
    this.releaseCalls.push({ leaseId, reason });
    const lease = this.leases.get(leaseId);
    if (lease) lease.state = "Released";
    // §17.6: releasing an unknown/already-released lease is a no-op success.
  }

  // --- test helpers -------------------------------------------------------

  /** Insert/replace a lease directly (bypasses acquire accounting). */
  seedLease(info: AgentLeaseInfo): void {
    this.leases.set(info.lease_id, { ...info });
  }

  setLeaseState(leaseId: string, state: AgentLeaseState, idleSince?: string): void {
    const lease = this.leases.get(leaseId);
    if (!lease) return;
    lease.state = state;
    lease.idle_since = idleSince;
  }

  liveLeases(): AgentLeaseInfo[] {
    return [...this.leases.values()]
      .filter((l) => l.state === "Acquiring" || l.state === "Bound" || l.state === "Active")
      .map((l) => ({ ...l }));
  }

  allLeases(): AgentLeaseInfo[] {
    return [...this.leases.values()].map((l) => ({ ...l }));
  }
}
