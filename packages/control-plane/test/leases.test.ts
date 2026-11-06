/**
 * LeaseManager tests (§7.3, §17): write-ahead ordering, deterministic tokens,
 * renew/deadman behavior, observe reconciliation, idempotent release (AC8),
 * epoch fencing bookkeeping.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CellProfileSchema, buildWorkerLaunchPlan, EcfError, LaunchSpecSchema, isStaleEpoch, leaseAcquireToken } from "@ecf/contracts";
import type { ComputeLease, LeaseState, Provider } from "@ecf/contracts";
import { JobService } from "../src/jobs.ts";
import { LeaseManager } from "../src/leases.ts";
import { SqliteStore } from "../src/store/sqlite.ts";
import { rowToLease } from "../src/store/row-codecs.ts";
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

  it("acquire refuses non-Requested leases; definitive engine validation errors → Failed", async () => {
    const lease = leases.createWriteAhead({ provider: "aliyun" });
    await leases.acquire(lease.lease_id, launchSpec());
    await expect(leases.acquire(lease.lease_id, launchSpec())).rejects.toThrow(/Requested/);

    const b = leases.createWriteAhead({ provider: "aliyun" });
    engine.onAcquire.push(() => {
      throw new EcfError("validation", "launch spec invalid (no provider call was made)");
    });
    const result = await leases.acquire(b.lease_id, launchSpec());
    expect(result.status).toBe("failed");
    expect(leases.get(b.lease_id).state).toBe("Failed");
    expect(leases.get(b.lease_id).last_error).toContain("invalid");
  });

  // F-C01/F-C04: a transport-level throw (response loss) is INDETERMINATE —
  // the provider effect may exist, so the lease stays Acquiring and recoverable.
  it("acquire engine transport throw → indeterminate: lease stays Acquiring, result retry_later", async () => {
    const b = leases.createWriteAhead({ provider: "aliyun" });
    engine.onAcquire.push(() => {
      throw new Error("socket hang up (response lost)");
    });
    const result = await leases.acquire(b.lease_id, launchSpec());
    expect(result.status).toBe("retry_later");
    expect(leases.get(b.lease_id).state).toBe("Acquiring");
    expect(leases.get(b.lease_id).last_error).toContain("socket hang up");
    // the SAME lease resumes (resumeAcquire) with the same token — no remint
    engine.onAcquire.length = 0;
    const resumed = await leases.resumeAcquire(b.lease_id, launchSpec());
    expect(resumed.status).toBe("acquired");
    expect(leases.get(b.lease_id).state).toBe("Bound");
    expect(engine.callsOf("acquire")).toHaveLength(2); // same durable lease retried
    expect(engine.callsOf("acquire")![0]!.leaseId).toBe(engine.callsOf("acquire")![1]!.leaseId);
  });

  // F-C03/F-C04: resource-ID-less success is unrepresentable — never Bound.
  it("acquire committed result without resource_id never binds; lease stays Acquiring (indeterminate)", async () => {
    const a = leases.createWriteAhead({ provider: "aliyun" });
    engine.acquireResults.push({ status: "already_exists", message: "duplicate token but instance not recoverable yet" });
    const r1 = await leases.acquire(a.lease_id, launchSpec());
    expect(r1.status).toBe("retry_later");
    expect(leases.get(a.lease_id).state).toBe("Acquiring");
    expect(leases.get(a.lease_id).resource_id).toBeNull();

    const b = leases.createWriteAhead({ provider: "aliyun" });
    engine.acquireResults.push({ status: "acquired" }); // no resource_id either
    const r2 = await leases.acquire(b.lease_id, launchSpec());
    expect(r2.status).toBe("retry_later");
    expect(leases.get(b.lease_id).state).toBe("Acquiring");
    expect(leases.get(b.lease_id).resource_id).toBeNull();

    // recovery converges once the provider confirms the exact owned resource
    engine.acquireResults.push({ status: "already_exists", resource_id: "i-confirmed" });
    await leases.resumeAcquire(b.lease_id, launchSpec());
    expect(leases.get(b.lease_id).state).toBe("Bound");
    expect(leases.get(b.lease_id).resource_id).toBe("i-confirmed");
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

  it("release walks Requested through Failed (no direct edge) and resource-less leases finalize locally without a provider call", async () => {
    const requested = leases.createWriteAhead({ provider: "aliyun" });
    const engineCallsBefore = engine.callsOf("release").length;
    await leases.release(requested.lease_id);
    expect(leases.get(requested.lease_id).state).toBe("Released");
    // F-C04: a Requested lease provably has no provider effect (write-ahead
    // §17.1) — cancelling it must not pretend to delete a provider resource.
    expect(engine.callsOf("release")).toHaveLength(engineCallsBefore);

    const poolLease = leases.createWriteAhead({ provider: "fixed_pool", resource_class: "fixed_pool", resource_id: "node-1" });
    await leases.acquire(poolLease.lease_id, launchSpec());
    const engineCallsBeforePool = engine.callsOf("release").length;
    const result = await leases.release(poolLease.lease_id);
    expect(result.status).toBe("released");
    expect(leases.get(poolLease.lease_id).state).toBe("Released");
    expect(engine.callsOf("release")).toHaveLength(engineCallsBeforePool); // no provider resource to delete
  });

  // F-C07: Acquiring requires reconciliation, not a pretend local release.
  it("release of an elastic Acquiring lease refuses the pretend release and keeps the lease recoverable", async () => {
    const lease = leases.createWriteAhead({ provider: "aliyun" });
    await leases.acquire(lease.lease_id, launchSpec());
    engine.acquireResults.length = 0;
    engine.onAcquire.push(() => ({ status: "retry_later", message: "throttled" }));
    const second = leases.createWriteAhead({ provider: "aliyun" });
    await leases.acquire(second.lease_id, launchSpec());

    const engineCallsBefore = engine.callsOf("release").length;
    const result = await leases.release(second.lease_id);
    expect(result.status).toBe("failed");
    expect(result.message).toContain("Acquiring");
    // still recoverable: a later resumeAcquire converges the same effect
    expect(leases.get(second.lease_id).state).toBe("Acquiring");
    expect(engine.callsOf("release")).toHaveLength(engineCallsBefore);

    // and the recovery path does converge it afterwards
    engine.onAcquire.length = 0;
    await leases.resumeAcquire(second.lease_id, launchSpec());
    expect(leases.get(second.lease_id).state).toBe("Bound");
    const afterBind = await leases.release(second.lease_id);
    expect(afterBind.status).toBe("released");
    expect(leases.get(second.lease_id).state).toBe("Released");
  });

  // F-C07: terminal invariants under observe/release races — no Released→Failed
  // resurrection from a stale observe snapshot.
  it("observeAll: a lease released mid-observe is never demoted by the stale observe result", async () => {
    const lease = leases.createWriteAhead({ provider: "aliyun" });
    engine.acquireResults.push({ status: "acquired", resource_id: "i-race" });
    await leases.acquire(lease.lease_id, launchSpec());
    const origObserve = engine.observe.bind(engine);
    engine.observe = async (l: ComputeLease) => {
      // release() wins the race while observe is in flight
      await leases.release(l.lease_id);
      return origObserve(l);
    };
    engine.observeResults.push({ status: "not_found", observed_at: clock.fn() });
    const summary = await leases.observeAll();
    expect(summary.lost).toEqual([]); // the stale not_found must not apply
    expect(leases.get(lease.lease_id).state).toBe("Released");
  });

  it("observeAll: an interrupt observed on an Active lease keeps terminal states terminal (no Failed park over Released)", async () => {
    const lease = leases.createWriteAhead({ provider: "aliyun" });
    engine.acquireResults.push({ status: "acquired", resource_id: "i-race-2" });
    await leases.acquire(lease.lease_id, launchSpec());
    const origObserve = engine.observe.bind(engine);
    engine.observe = async (l: ComputeLease) => {
      await leases.release(l.lease_id);
      return { status: "interrupt_scheduled" as const, observed_at: clock.fn() };
    };
    const summary = await leases.observeAll();
    expect(summary.interrupted).toEqual([]);
    expect(leases.get(lease.lease_id).state).toBe("Released");
  });

  // F-C07: a committed acquire whose lease was concurrently parked must not
  // resurrect the lease from a stale in-flight result.
  it("acquire: a Bound write never lands on a lease that left Acquiring mid-flight", async () => {
    const lease = leases.createWriteAhead({ provider: "aliyun" });
    engine.onAcquire.push((l) => {
      // another authority definitively fails the lease while acquire is in flight
      store.updateLease(l.lease_id, { state: "Failed", last_error: "definitively failed elsewhere" }, clock.fn());
      return undefined; // fall through to the default acquired result
    });
    await leases.acquire(lease.lease_id, launchSpec());
    expect(leases.get(lease.lease_id).state).toBe("Failed");
    expect(leases.get(lease.lease_id).resource_id).toBeNull();
  });

  // F-C07: renew must not write over a lease whose state moved mid-flight.
  it("renewDue: a lease released mid-renew keeps its terminal state and expiry", async () => {
    const lease = leases.createWriteAhead({ provider: "aliyun", ttl_seconds: 1800 });
    engine.acquireResults.push({ status: "acquired", resource_id: "i-r", expires_at: "2026-09-20T00:30:00Z" });
    await leases.acquire(lease.lease_id, launchSpec());
    clock.advance(60 * 25);
    const origRenew = engine.renew.bind(engine);
    engine.renew = async (l: ComputeLease, expiresAt: string) => {
      await leases.release(l.lease_id);
      return origRenew(l, expiresAt);
    };
    const summary = await leases.renewDue();
    expect(summary.renewed).toEqual([]);
    const after = leases.get(lease.lease_id);
    expect(after.state).toBe("Released");
    expect(after.expires_at).toBe("2026-09-20T00:30:00Z"); // not extended over the release
  });
});


describe("C02-A trusted Cell plan persistence and pre-acquire capability gate", () => {
  const image = `registry.internal/agent@sha256:${"a".repeat(64)}`;
  const profile = () => CellProfileSchema.parse({
    cellId: "cell-lease-plan",
    provider: "aliyun",
    topology: {
      region: "cn-home", zone: "cn-home-a", vpcId: "vpc-lease",
      vSwitchId: "vsw-lease", securityGroupId: "sg-lease",
      egressClass: "registries", publicIp: false,
    },
    workers: { imageRef: image },
    runtime: {
      grpcEndpoint: "cp.cell.internal:8787",
      agentImageRef: image,
      agentSecretRef: { kind: "env", ref: "ECF_AGENT_SECRET" },
    },
    proxies: [{
      id: "proxy-main", purpose: "http", listenHost: "10.12.1.7", listenPort: 3128,
      workerProxyUrl: "http://10.12.1.7:3128/", allowedCidrs: ["10.12.0.0/16"],
      readiness: { path: "/health", intervalSeconds: 3 },
    }, {
      // C03: woodpecker Cell plans require an HTTPS proxy endpoint — the
      // worker admission gate proves the HTTPS CONNECT path before registration.
      id: "proxy-main-tls", purpose: "https", listenHost: "10.12.1.8", listenPort: 3129,
      workerProxyUrl: "http://10.12.1.8:3129/", allowedCidrs: ["10.12.0.0/16"],
      readiness: { path: "/health", intervalSeconds: 3 },
    }],
  });
  const config = {
    deployment: "test-deploy", leaseTtlSeconds: 3600, renewLeadSeconds: 600, retryOnInterrupt: true,
  };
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
    leases = new LeaseManager({ store, engine, jobs, clock: clock.fn, config });
  });

  afterEach(() => {
    store.close();
  });

  it("rejects a Woodpecker Cell plan without HTTPS proxy before inserting a durable lease", () => {
    // Same Cell topology, but with the HTTPS proxy endpoint removed: the plan is
    // present yet cannot prove the HTTPS CONNECT admission path.
    const workerLaunchPlanFactory = vi.fn((leaseId: string) =>
      buildWorkerLaunchPlan({
        profile: { ...profile(), proxies: (profile().proxies ?? []).filter((p) => p.purpose !== "https") },
        leaseId,
      }));
    const cellLeases = new LeaseManager({
      store, engine, jobs, clock: clock.fn, config, workerLaunchPlanFactory,
    });
    const insertLease = vi.spyOn(store, "insertLease");
    expect(() => cellLeases.createWriteAhead({
      provider: "fixed_pool",
      resource_class: "fixed_pool",
      purpose: "woodpecker",
      resource_id: "node-no-proxy",
      region: "cn-home",
      zone: "cn-home-a",
    })).toThrow(/requires an HTTPS proxy endpoint/i);
    expect(insertLease).not.toHaveBeenCalled();
  });

  it("persists the trusted Cell plan for fixed-pool Woodpecker leases without provider SG effects", () => {
    const workerLaunchPlanFactory = vi.fn((leaseId: string) => buildWorkerLaunchPlan({ profile: profile(), leaseId }));
    const capability = {
      name: "aliyun",
      account: "acc-test",
      reconcileCellSecurityGroupIngress: vi.fn(),
    };
    const cellLeases = new LeaseManager({
      store, engine, jobs, clock: clock.fn, config,
      providers: [capability as unknown as Provider], workerLaunchPlanFactory,
    });
    const created = cellLeases.createWriteAhead({
      provider: "fixed_pool",
      resource_class: "fixed_pool",
      purpose: "woodpecker",
      resource_id: "node-1",
      region: "cn-home",
      zone: "cn-home-a",
    });

    expect(created.cell_id).toBe("cell-lease-plan");
    expect(created.worker_launch_plan?.leaseId).toBe(created.lease_id);
    expect(store.getLease(created.lease_id)?.worker_launch_plan).toEqual(created.worker_launch_plan);
    expect(workerLaunchPlanFactory).toHaveBeenCalledOnce();
    expect(cellLeases.bindFixedPool(created.lease_id, { resource_id: "node-1" }).state).toBe("Bound");
    expect(capability.reconcileCellSecurityGroupIngress).not.toHaveBeenCalled();
    expect(engine.callsOf("acquire")).toHaveLength(0);
  });

  it("never performs provider SG reconciliation for fixed-pool leases even through acquire()", async () => {
    const workerLaunchPlanFactory = vi.fn((leaseId: string) => buildWorkerLaunchPlan({ profile: profile(), leaseId }));
    const capability = {
      name: "aliyun",
      account: "acc-test",
      reconcileCellSecurityGroupIngress: vi.fn(),
    };
    const cellLeases = new LeaseManager({
      store, engine, jobs, clock: clock.fn, config,
      providers: [capability as unknown as Provider], workerLaunchPlanFactory,
    });
    const created = cellLeases.createWriteAhead({
      provider: "fixed_pool",
      resource_class: "fixed_pool",
      purpose: "woodpecker",
      resource_id: "node-2",
      region: "cn-home",
      zone: "cn-home-a",
    });
    const result = await cellLeases.acquire(created.lease_id, launchSpec());
    expect(result.status).toBe("acquired");
    expect(capability.reconcileCellSecurityGroupIngress).not.toHaveBeenCalled();
    expect(engine.callsOf("acquire")).toHaveLength(1);
  });

  it("reconciles the trusted Cell plan for elastic Woodpecker before provider acquire", async () => {
    const events: string[] = [];
    const workerLaunchPlanFactory = vi.fn((leaseId: string) => buildWorkerLaunchPlan({ profile: profile(), leaseId }));
    const capability = {
      name: "aliyun",
      account: "acc-test",
      reconcileCellSecurityGroupIngress: vi.fn(async () => {
        events.push("cell-sg");
        return {
          marker: "ecf-cell-proxy:cell-lease-plan",
          authorize: [],
          revoke: [],
        };
      }),
    };
    const cellLeases = new LeaseManager({
      store, engine, jobs, clock: clock.fn, config,
      providers: [capability as unknown as Provider], workerLaunchPlanFactory,
    });
    engine.onAcquire.push(() => {
      events.push("provider");
      return undefined;
    });
    const created = cellLeases.createWriteAhead({
      provider: "aliyun", offer: makeOffer(), purpose: "woodpecker",
    });

    expect(created.cell_id).toBe("cell-lease-plan");
    expect(created.worker_launch_plan?.leaseId).toBe(created.lease_id);
    expect(workerLaunchPlanFactory).toHaveBeenCalledOnce();
    expect((await cellLeases.acquire(created.lease_id, launchSpec())).status).toBe("acquired");
    expect(events).toEqual(["cell-sg", "provider"]);
    expect(engine.callsOf("acquire")).toHaveLength(1);
  });

  it("atomically persists the exact plan before Cell SG reconcile and provider acquire", async () => {
    const events: string[] = [];
    const planFactory = (leaseId: string) => buildWorkerLaunchPlan({ profile: profile(), leaseId });
    const capability = {
      name: "aliyun",
      account: "acc-test",
      reconcileCellSecurityGroupIngress: vi.fn(async () => {
        events.push("cell-sg");
        return { marker: "ecf-cell-proxy:cell-lease-plan", authorize: [], revoke: [] };
      }),
    };
    const cellLeases = new LeaseManager({
      store, engine, jobs, clock: clock.fn, config, providers: [capability as unknown as Provider],
      workerLaunchPlanFactory: planFactory,
    });
    const created = cellLeases.createWriteAhead({ provider: "aliyun", offer: makeOffer() });
    expect(created.cell_id).toBe("cell-lease-plan");
    expect(created.cell_config_revision).toBe(created.worker_launch_plan?.configRevision);
    expect(created.worker_launch_plan_revision).toBe(created.worker_launch_plan?.planRevision);
    expect(created.worker_launch_plan_digest).toBe(created.worker_launch_plan?.planRevision);
    expect(Object.isFrozen(created.worker_launch_plan)).toBe(true);
    expect(Object.isFrozen(created.worker_launch_plan?.topology)).toBe(true);
    expect(store.getLease(created.lease_id)?.worker_launch_plan).toEqual(created.worker_launch_plan);
    engine.onAcquire.push((lease) => {
      events.push("provider-acquire");
      const persisted = store.getLease(lease.lease_id);
      expect(persisted?.worker_launch_plan).toEqual(created.worker_launch_plan);
      expect(persisted?.state).toBe("Acquiring");
      return undefined;
    });
    const result = await cellLeases.acquire(created.lease_id, launchSpec());
    expect(result.status).toBe("acquired");
    expect(events).toEqual(["cell-sg", "provider-acquire"]);
    expect(capability.reconcileCellSecurityGroupIngress).toHaveBeenCalledTimes(1);
  });

  it("rejects a trusted Cell backend that conflicts with the selected lease provider before insert", () => {
    const cellLeases = new LeaseManager({
      store, engine, jobs, clock: clock.fn, config,
      workerLaunchPlanFactory: (leaseId) => buildWorkerLaunchPlan({ profile: profile(), leaseId }),
    });
    expect(() => cellLeases.createWriteAhead({ provider: "fake", offer: makeOffer() }))
      .toThrow(/backend conflicts with the selected lease provider/);
    expect(store.listLeases({}).some((lease) => lease.cell_id === "cell-lease-plan")).toBe(false);
  });

  it("fails closed before provider acquire when a proxy-enabled Cell lacks CellNetworkProvider", async () => {
    const cellLeases = new LeaseManager({
      store, engine, jobs, clock: clock.fn, config,
      workerLaunchPlanFactory: (leaseId) => buildWorkerLaunchPlan({ profile: profile(), leaseId }),
      providers: [],
    });
    const created = cellLeases.createWriteAhead({ provider: "aliyun", offer: makeOffer() });
    const result = await cellLeases.acquire(created.lease_id, launchSpec());
    expect(result.status).toBe("failed");
    expect(engine.callsOf("acquire")).toHaveLength(0);
    expect(cellLeases.get(created.lease_id).state).toBe("Failed");
  });

  it("rejects corrupt/missing snapshots and preserves legacy no-Cell rows", () => {
    const cellLeases = new LeaseManager({
      store, engine, jobs, clock: clock.fn, config,
      workerLaunchPlanFactory: (leaseId) => buildWorkerLaunchPlan({ profile: profile(), leaseId }),
    });
    const cell = cellLeases.createWriteAhead({ provider: "aliyun", offer: makeOffer() });
    const toRow = (lease: ReturnType<LeaseManager["createWriteAhead"]>) => ({
      ...lease,
      interruptible: lease.interruptible ? 1 : 0,
      node_image_json: lease.node_image == null ? null : JSON.stringify(lease.node_image),
      offer_json: lease.offer == null ? null : JSON.stringify(lease.offer),
      worker_launch_plan_json: lease.worker_launch_plan == null ? null : JSON.stringify(lease.worker_launch_plan),
    });
    const validRow = toRow(cell);
    expect(() => rowToLease({ ...validRow, worker_launch_plan_digest: "f".repeat(64) }))
      .toThrow(/identity, revision or integrity digest mismatch/);
    expect(() => rowToLease({ ...validRow, worker_launch_plan_json: null }))
      .toThrow(/missing its durable WorkerLaunchPlan/);

    const legacy = leases.createWriteAhead({ provider: "aliyun", offer: makeOffer() });
    const legacyRow = toRow(legacy);
    expect(rowToLease(legacyRow).cell_id).toBeNull();
    expect(rowToLease(legacyRow).worker_launch_plan).toBeNull();
  });

  it("retains the exact immutable snapshot in the terminal lease archive", () => {
    const cellLeases = new LeaseManager({
      store, engine, jobs, clock: clock.fn, config,
      workerLaunchPlanFactory: (leaseId) => buildWorkerLaunchPlan({ profile: profile(), leaseId }),
    });
    const created = cellLeases.createWriteAhead({ provider: "aliyun", offer: makeOffer() });
    store.updateLease(created.lease_id, { state: "Released" }, clock.fn());
    const archived = store.archiveTerminalLeases({
      purpose: "job", olderThanUpdatedAt: "9999-12-31T00:00:00Z", maxRows: 10, archivedAt: clock.fn(),
    });
    expect(archived.archived).toBe(1);
    const history = store.listLeaseHistoryPage({ purpose: "job", limit: 10 });
    expect(history.items[0]?.lease.worker_launch_plan).toEqual(created.worker_launch_plan);
  });
});
