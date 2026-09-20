/**
 * LeaseManager tests (§7.3, §17): write-ahead ordering, deterministic tokens,
 * renew/deadman behavior, observe reconciliation, idempotent release (AC8),
 * epoch fencing bookkeeping.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { LaunchSpecSchema, isStaleEpoch, leaseAcquireToken } from "@ecf/contracts";
import type { ComputeLease, LeaseState } from "@ecf/contracts";
import { JobService } from "../src/jobs.ts";
import { LeaseManager } from "../src/leases.ts";
import { SqliteStore } from "../src/store/sqlite.ts";
import { FakeLeaseEngine, TestClock, makeOffer, makeSpec } from "./fakes.ts";

function launchSpec(overrides: Record<string, unknown> = {}) {
  return LaunchSpecSchema.parse({
    region: "cn-home",
    instance_type: "ecs.g7.large",
    billing: "spot",
    ttl_minutes: 45,
    labels: { "ecf:managed": "true" },
    ...overrides,
  });
}

describe("LeaseManager", () => {
  let store: SqliteStore;
  let clock: TestClock;
  let engine: FakeLeaseEngine;
  let leases: LeaseManager;
  let jobs: JobService;

  beforeEach(() => {
    store = new SqliteStore(":memory:");
    clock = new TestClock();
    engine = new FakeLeaseEngine(clock);
    jobs = new JobService({ store, clock: clock.fn });
    leases = new LeaseManager({
      store,
      engine,
      jobs,
      clock: clock.fn,
      config: { deployment: "test-deploy", leaseTtlSeconds: 3600, renewLeadSeconds: 600, retryOnInterrupt: true },
    });
  });

  it("write-ahead: the Acquiring row exists BEFORE engine.acquire is called (§17.1)", async () => {
    const offer = makeOffer();
    const lease = leases.createWriteAhead({ provider: "aliyun", offer, ttl_seconds: 1800 });
    expect(store.getLease(lease.lease_id)?.state).toBe("Requested");
    expect(lease.epoch).toBe(1);

    let stateSeenByProvider: LeaseState | undefined;
    let rowSeenByProvider: LeaseState | undefined;
    engine.onAcquire.push((l: ComputeLease) => {
      stateSeenByProvider = l.state;
      rowSeenByProvider = store.getLease(l.lease_id)?.state; // the durable write-ahead row
      return undefined; // fall through to the default acquired result
    });

    const result = await leases.acquire(lease.lease_id, launchSpec());
    expect(result.status).toBe("acquired");
    expect(stateSeenByProvider).toBe("Acquiring");
    expect(rowSeenByProvider).toBe("Acquiring");

    const bound = leases.get(lease.lease_id);
    expect(bound.state).toBe("Bound");
    expect(bound.resource_id).toBe("i-test-1");
    expect(bound.region).toBe("cn-home");
    // no expires_at from the provider → now + ttl bookkeeping
    expect(bound.expires_at).toBe("2026-09-20T00:30:00Z");
  });

  it("deterministic acquire token: same lease+epoch → same token, bumped epoch → new token (AC8/§17.3)", () => {
    const lease = leases.createWriteAhead({ provider: "aliyun" });
    const t1 = leases.acquireToken(lease.lease_id);
    expect(t1).toBe(leaseAcquireToken({ lease_id: lease.lease_id, epoch: 1 }));
    expect(leases.acquireToken(lease.lease_id)).toBe(t1);
    const bumped = leases.bumpEpoch(lease.lease_id);
    expect(bumped.epoch).toBe(2);
    const t2 = leases.acquireToken(lease.lease_id);
    expect(t2).not.toBe(t1);
    // stale epoch fencing predicate agrees
    expect(isStaleEpoch(1, bumped.epoch)).toBe(true);
    expect(isStaleEpoch(2, bumped.epoch)).toBe(false);
  });

  it("acquire results: already_exists → Bound (provider dedupe, AC8)", async () => {
    const lease = leases.createWriteAhead({ provider: "aliyun" });
    engine.acquireResults.push({ status: "already_exists", resource_id: "i-dup", expires_at: "2026-09-20T02:00:00Z" });
    await leases.acquire(lease.lease_id, launchSpec());
    const bound = leases.get(lease.lease_id);
    expect(bound.state).toBe("Bound");
    expect(bound.resource_id).toBe("i-dup");
    expect(bound.expires_at).toBe("2026-09-20T02:00:00Z");
  });

  it("acquire results: failed → Failed with last_error; retry_later stays Acquiring and surfaces", async () => {
    const a = leases.createWriteAhead({ provider: "aliyun" });
    engine.acquireResults.push({ status: "failed", message: "insufficient stock" });
    await leases.acquire(a.lease_id, launchSpec());
    expect(leases.get(a.lease_id).state).toBe("Failed");
    expect(leases.get(a.lease_id).last_error).toContain("insufficient stock");

    const b = leases.createWriteAhead({ provider: "aliyun" });
    engine.acquireResults.push({ status: "retry_later", message: "throttled" });
    await leases.acquire(b.lease_id, launchSpec());
    expect(leases.get(b.lease_id).state).toBe("Acquiring");
    expect(leases.get(b.lease_id).last_error).toContain("throttled");
  });

  it("acquire refuses non-Requested leases; engine throws → Failed", async () => {
    const lease = leases.createWriteAhead({ provider: "aliyun" });
    await leases.acquire(lease.lease_id, launchSpec());
    await expect(leases.acquire(lease.lease_id, launchSpec())).rejects.toThrow(/Requested/);

    const b = leases.createWriteAhead({ provider: "aliyun" });
    engine.onAcquire.push(() => {
      throw new Error("provider API exploded");
    });
    const result = await leases.acquire(b.lease_id, launchSpec());
    expect(result.status).toBe("failed");
    expect(leases.get(b.lease_id).state).toBe("Failed");
    expect(leases.get(b.lease_id).last_error).toContain("exploded");
  });

  it("markActive: first heartbeat Bound→Active and registers the agent", async () => {
    const lease = leases.createWriteAhead({ provider: "aliyun" });
    await leases.acquire(lease.lease_id, launchSpec());
    clock.advance(5);
    const active = leases.markActive(lease.lease_id, "agent-1");
    expect(active.state).toBe("Active");
    expect(store.getAgent("agent-1")?.lease_id).toBe(lease.lease_id);
    expect(store.getAgent("agent-1")?.epoch).toBe(1);
    // idempotent when already Active
    expect(leases.markActive(lease.lease_id, "agent-1").state).toBe("Active");
  });

  it("renewDue extends via engine.renew within the lead window (§17.4)", async () => {
    const lease = leases.createWriteAhead({ provider: "aliyun", ttl_seconds: 1800 });
    engine.acquireResults.push({ status: "acquired", resource_id: "i-1", expires_at: "2026-09-20T00:30:00Z" });
    await leases.acquire(lease.lease_id, launchSpec());

    clock.advance(60 * 25); // 00:25 → 5 min left < 600s lead → due
    const summary = await leases.renewDue();
    expect(summary.renewed).toContain(lease.lease_id);
    const renewCall = engine.callsOf("renew").at(-1);
    expect(renewCall?.expiresAt).toBe("2026-09-20T00:55:00Z"); // now + ttl
    expect(leases.get(lease.lease_id).expires_at).toBe("2026-09-20T00:55:00Z");

    // not due anymore → no further renew calls
    const before = engine.callsOf("renew").length;
    await leases.renewDue();
    expect(engine.callsOf("renew")).toHaveLength(before);
  });

  it("renew unsupported → local_reaper enforcement, expiry extended anyway (§17.4)", async () => {
    const lease = leases.createWriteAhead({ provider: "fake-no-ttl", enforcement: "both", ttl_seconds: 600 });
    await leases.acquire(lease.lease_id, launchSpec());
    engine.renewResults.push({ status: "unsupported", message: "no AutoReleaseTime here" });
    clock.advance(300);
    const summary = await leases.renewDue();
    expect(summary.unsupported).toContain(lease.lease_id);
    const refreshed = leases.get(lease.lease_id);
    expect(refreshed.enforcement).toBe("local_reaper");
    expect(refreshed.expires_at).toBe("2026-09-20T00:15:00Z"); // now(00:05)+600s
    // subsequent renewDue does bookkeeping only — the engine is not asked again
    const before = engine.callsOf("renew").length;
    clock.advance(300);
    await leases.renewDue();
    expect(engine.callsOf("renew")).toHaveLength(before);
  });

  it("observeAll: not_found → Lost; interrupted drives §8.4 job outcomes", async () => {
    // lost lease with an attached external-side-effects job → job Interrupted, NO retry
    const extSpec = makeSpec({
      job: { idempotency_key: "ext-1" },
      execution: { command: ["deploy"], timeout_seconds: 60, side_effects: "external" },
    });
    const extJob = jobs.submit(extSpec).job;
    const l1 = leases.createWriteAhead({ provider: "aliyun" });
    await leases.acquire(l1.lease_id, launchSpec());
    leases.markActive(l1.lease_id, "agent-1");
    jobs.transition(extJob.job_id, "Placing");
    jobs.transition(extJob.job_id, "Acquiring", { lease_id: l1.lease_id });
    engine.observeResults.push({ status: "not_found", observed_at: clock.now });
    let summary = await leases.observeAll();
    expect(summary.lost).toContain(l1.lease_id);
    expect(leases.get(l1.lease_id).state).toBe("Lost");
    expect(jobs.get(extJob.job_id).state).toBe("Interrupted");
    expect(jobs.get(extJob.job_id).attempt).toBe(1); // §8.4: never auto-repeated

    // interrupted lease with a none-side-effects job → requeued attempt 2
    const noneSpec = makeSpec({ job: { idempotency_key: "none-1" } });
    const noneJob = jobs.submit(noneSpec).job;
    const l2 = leases.createWriteAhead({ provider: "aliyun" });
    await leases.acquire(l2.lease_id, launchSpec());
    leases.markActive(l2.lease_id, "agent-2");
    jobs.transition(noneJob.job_id, "Placing");
    jobs.transition(noneJob.job_id, "Acquiring", { lease_id: l2.lease_id });
    engine.observeResults.push({ status: "interrupted", observed_at: clock.now, message: "spot reclaim" });
    summary = await leases.observeAll();
    expect(summary.interrupted).toContain(l2.lease_id);
    expect(leases.get(l2.lease_id).state).toBe("Interrupted");
    const requeued = jobs.get(noneJob.job_id);
    expect(requeued.state).toBe("Queued");
    expect(requeued.attempt).toBe(2);
    expect(requeued.lease_id).toBeNull();
  });

  it("release: Bound → Releasing → Released; repeating stays successful (AC8, §17.6)", async () => {
    const lease = leases.createWriteAhead({ provider: "aliyun" });
    await leases.acquire(lease.lease_id, launchSpec());
    const first = await leases.release(lease.lease_id);
    expect(first.status).toBe("released");
    expect(leases.get(lease.lease_id).state).toBe("Released");
    expect(engine.callsOf("release")).toHaveLength(1);

    // not_found counts as success, twice is fine
    const second = await leases.release(lease.lease_id);
    expect(["released", "not_found"]).toContain(second.status);
    expect(leases.get(lease.lease_id).state).toBe("Released");
    expect(engine.callsOf("release")).toHaveLength(1); // no extra provider call
  });

  it("release: provider not_found counts as success; failure stays Releasing and retries later", async () => {
    const a = leases.createWriteAhead({ provider: "aliyun" });
    await leases.acquire(a.lease_id, launchSpec());
    engine.releaseResults.push({ status: "not_found" });
    expect(await leases.release(a.lease_id)).toEqual({ status: "not_found" });
    expect(leases.get(a.lease_id).state).toBe("Released");

    const b = leases.createWriteAhead({ provider: "aliyun" });
    await leases.acquire(b.lease_id, launchSpec());
    engine.releaseResults.push({ status: "failed", message: "api down" });
    await leases.release(b.lease_id);
    expect(leases.get(b.lease_id).state).toBe("Releasing");
    expect(leases.get(b.lease_id).last_error).toContain("api down");
    // retry succeeds (default fake result)
    await leases.release(b.lease_id);
    expect(leases.get(b.lease_id).state).toBe("Released");
  });

  it("release walks Requested/Acquiring through Failed (no direct edge) and fixed_pool leases finalize locally", async () => {
    const requested = leases.createWriteAhead({ provider: "aliyun" });
    await leases.release(requested.lease_id);
    expect(leases.get(requested.lease_id).state).toBe("Released");

    const poolLease = leases.createWriteAhead({ provider: "fixed_pool", resource_class: "fixed_pool", resource_id: "node-1" });
    await leases.acquire(poolLease.lease_id, launchSpec());
    const engineCallsBefore = engine.callsOf("release").length;
    const result = await leases.release(poolLease.lease_id);
    expect(result.status).toBe("released");
    expect(leases.get(poolLease.lease_id).state).toBe("Released");
    expect(engine.callsOf("release")).toHaveLength(engineCallsBefore); // no provider resource to delete
  });
});
