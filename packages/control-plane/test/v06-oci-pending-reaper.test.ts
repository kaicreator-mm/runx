/**
 * #542 — OCI admission pending while elastic capacity expires.
 * Uses the real node:sqlite store and heartbeat/sweeper/scheduler paths.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { RuntimeRevisionRecordSchema } from "@ecf/contracts";
import type { AgentTokenPayload, HeartbeatRequest, JobSpec } from "@ecf/contracts";
import { TEST_DEPLOYMENT, makeHarness, makeNode, makeOffer, makeSpec } from "./fakes.ts";
import type { Harness } from "./fakes.ts";

const token = (agentId: string, leaseId: string): AgentTokenPayload => ({
  agent_id: agentId, lease_id: leaseId, epoch: 1,
});
function hb(role: "pool" | "elastic", leaseId: string): HeartbeatRequest {
  return {
    agent_id: "agent-1", lease_id: leaseId, epoch: 1, role, state: "idle",
    running_job_id: null, idle_since: null, node_image_revision: null,
    resources: null, observed_at: "2026-09-20T00:00:00Z",
    agent_version: "0.1.0", oci_runtime_protocol: "rt003_dockerfile_oci_v1",
  };
}
function revision(spec: JobSpec, ready = false) {
  return RuntimeRevisionRecordSchema.parse({
    contract_version: "0.4.0-rt001-r1", revision_id: "revision-oci",
    tenant: "tenant-a", visibility: "tenant", source_kind: "dockerfile",
    source_id: "source-1", build_id: "build-1", prebuilt_index: null,
    platform: "linux/amd64", repository: spec.runtime.image,
    manifest_digest: spec.runtime.digest,
    manifest_media_type: "application/vnd.oci.image.manifest.v1+json",
    config_image_id: null, requirements: { kernel_min: null, libc: null },
    provenance_ref: null, evidence_ref: null,
    created_at: "2026-09-20T00:00:00Z", state: ready ? "READY" : "BUILDING",
    publication: {
      complete: ready, platform_verified: ready,
      verified_at: ready ? "2026-09-20T00:00:00Z" : null,
    },
    build_token: "token-1", input_fingerprint: "fingerprint-1", error: null,
  });
}
function rig(extra: Record<string, unknown> = {}): Harness {
  return makeHarness(
    { effectiveTenant: "tenant-a", graceSeconds: 0, ...extra },
    { v06DeploymentDomain: { tenant: "tenant-a", deployment_id: TEST_DEPLOYMENT } },
  );
}
async function expire(h: Harness, leaseId: string) {
  const remaining = Math.ceil(
    (Date.parse(h.leases.get(leaseId).expires_at) - Date.parse(h.clock.now)) / 1000,
  );
  h.clock.advance(remaining + 1); // past expiry with graceSeconds=0
  const report = await h.sweeper.tick();
  expect(report.expiredReleased).toContain(leaseId);
  expect(h.leases.get(leaseId).state).toBe("Released");
}

describe("#542 undelivered OCI assignment bounded convergence", () => {
  let h: Harness;
  afterEach(async () => { if (h) await h.cp.close(); });

  it("elastic BUILDING → lease expires → same Job safely requeued → READY on new fenced lease", async () => {
    h = rig({ v06OciPendingMaxSeconds: 7200 });
    h.offerEngine.offers.push(makeOffer({ offer_id: "offer-1", billing: "spot" }));
    const spec = makeSpec({ job: { tenant: "tenant-a" } });
    const reads = vi.spyOn(h.store, "findOciRevisions").mockReturnValue([revision(spec)]);
    const jobId = h.jobs.submit(spec).job.job_id;
    await h.scheduler.tick();
    const firstLease = h.jobs.get(jobId).lease_id!;
    expect(firstLease).toBeTruthy();
    const pending = await h.gateway.heartbeat(hb("elastic", firstLease), token("agent-1", firstLease));
    expect(pending.assignment).toBeNull();
    expect(pending.directives).toEqual([]);
    expect(h.store.findAssignmentsForJob(jobId)).toHaveLength(1);
    expect(h.store.findAssignmentsForJob(jobId)[0]?.delivered).toBe(false);

    await expire(h, firstLease);
    // The generic sweeper releases the resource, but the Job still needs
    // explicit convergence while attached to the now-dead lease.
    expect(h.jobs.get(jobId).state).toBe("Acquiring");
    expect(await h.gateway.reapUndeliveredOci(h.clock.now)).toBe(1);
    expect(h.jobs.get(jobId)).toMatchObject({
      state: "Queued", lease_id: null, attempt: 2,
    });
    expect(h.store.findAssignmentsForJob(jobId)).toEqual([]);
    expect(await h.gateway.reapUndeliveredOci(h.clock.now)).toBe(0);
    const oldAgent = await h.gateway.heartbeat(hb("elastic", firstLease), token("agent-1", firstLease));
    expect(oldAgent.assignment).toBeNull();
    expect(oldAgent.directives).toContain("shutdown");

    h.clock.advance(31);
    await h.scheduler.tick();
    const secondLease = h.jobs.get(jobId).lease_id!;
    expect(secondLease).toBeTruthy();
    expect(secondLease).not.toBe(firstLease);
    reads.mockReturnValue([revision(spec, true)]);
    const admitted = await h.gateway.heartbeat(hb("elastic", secondLease), token("agent-1", secondLease));
    expect(admitted.assignment?.job_id).toBe(jobId);
    expect(admitted.assignment?.oci_runtime?.revision_id).toBe("revision-oci");
    expect(h.store.findAssignmentsForJob(jobId)).toHaveLength(1);
    expect(h.store.findAssignmentsForJob(jobId)[0]?.lease_id).toBe(secondLease);
    expect(h.jobs.get(jobId).attempt).toBe(2);
  });

  it("pool BUILDING exceeds global wait budget: fails once, frees capacity and does not churn", async () => {
    h = rig({ v06OciPendingMaxSeconds: 900 });
    h.pool.registerNode(makeNode({ node_id: "node-1" }));
    const spec = makeSpec({ job: { tenant: "tenant-a" } });
    vi.spyOn(h.store, "findOciRevisions").mockReturnValue([revision(spec)]);
    const jobId = h.jobs.submit(spec).job.job_id;
    await h.scheduler.tick();
    const pending = await h.gateway.heartbeat(hb("pool", "node-1"), token("agent-1", "node-1"));
    expect(pending.assignment).toBeNull();
    h.clock.advance(899);
    expect(await h.gateway.reapUndeliveredOci(h.clock.now)).toBe(0);
    h.clock.advance(1);
    expect(await h.gateway.reapUndeliveredOci(h.clock.now)).toBe(1);
    expect(h.jobs.get(jobId).state).toBe("Failed");
    expect(h.jobs.get(jobId).result?.message).toContain("OCI_PENDING_ADMISSION_TIMEOUT");
    expect(h.store.findAssignmentsForJob(jobId)).toEqual([]);
    expect(await h.gateway.reapUndeliveredOci(h.clock.now)).toBe(0);
    await h.scheduler.tick();
    expect(h.jobs.get(jobId).state).toBe("Failed");
  });

  it("Store temporarily unavailable is not terminal until the pending budget expires", async () => {
    h = rig({ v06OciPendingMaxSeconds: 900 });
    h.pool.registerNode(makeNode({ node_id: "node-1" }));
    const spec = makeSpec({ job: { tenant: "tenant-a" } });
    const reads = vi.spyOn(h.store, "findOciRevisions").mockImplementation(() => {
      throw new Error("SQLite transient read error");
    });
    const jobId = h.jobs.submit(spec).job.job_id;
    await h.scheduler.tick();
    const first = await h.gateway.heartbeat(hb("pool", "node-1"), token("agent-1", "node-1"));
    expect(first.assignment).toBeNull();
    h.clock.advance(300);
    expect(await h.gateway.reapUndeliveredOci(h.clock.now)).toBe(0);
    expect(h.jobs.get(jobId).state).toBe("Acquiring");
    reads.mockReturnValue([revision(spec, true)]);
    const recovered = await h.gateway.heartbeat(hb("pool", "node-1"), token("agent-1", "node-1"));
    expect(recovered.assignment?.oci_runtime?.revision_id).toBe("revision-oci");
    h.clock.advance(1000);
    // Delivered work is intentionally outside this reaper's retry authority.
    expect(await h.gateway.reapUndeliveredOci(h.clock.now)).toBe(0);
    expect(h.store.findAssignmentsForJob(jobId)[0]?.delivered).toBe(true);
  });

  it("external effects never auto-retry even when the OCI assignment was never delivered", async () => {
    h = rig({ v06OciPendingMaxSeconds: 7200, allowOnDemandFallback: true });
    h.offerEngine.offers.push(makeOffer({ offer_id: "offer-od", billing: "on_demand" }));
    const spec = makeSpec({
      job: { tenant: "tenant-a" },
      compute: { interruptible: false, billing: ["on_demand"] },
      execution: { side_effects: "external" },
    });
    vi.spyOn(h.store, "findOciRevisions").mockReturnValue([revision(spec)]);
    const jobId = h.jobs.submit(spec).job.job_id;
    await h.scheduler.tick();
    const leaseId = h.jobs.get(jobId).lease_id!;
    expect(leaseId).toBeTruthy();
    const pending = await h.gateway.heartbeat(hb("elastic", leaseId), token("agent-1", leaseId));
    expect(pending.assignment).toBeNull();
    await expire(h, leaseId);
    expect(await h.gateway.reapUndeliveredOci(h.clock.now)).toBe(1);
    expect(h.jobs.get(jobId).state).toBe("Failed");
    expect(h.jobs.get(jobId).attempt).toBe(1);
    expect(h.jobs.get(jobId).result?.message).toContain("OCI_UNDELIVERED_ELASTIC_LEASE_RELEASED");
    expect(h.store.findAssignmentsForJob(jobId)).toEqual([]);
    await h.scheduler.tick();
    expect(h.jobs.get(jobId).state).toBe("Failed");
  });

  it("no worker heartbeat: released OCI elastic lease converges without unsafe automatic replay", async () => {
    h = rig({ v06OciPendingMaxSeconds: 7200 });
    h.offerEngine.offers.push(makeOffer({ offer_id: "offer-no-worker", billing: "spot" }));
    const spec = makeSpec({ job: { tenant: "tenant-a" } });
    vi.spyOn(h.store, "findOciRevisions").mockReturnValue([revision(spec)]);
    const jobId = h.jobs.submit(spec).job.job_id;
    await h.scheduler.tick();
    const leaseId = h.jobs.get(jobId).lease_id!;
    expect(h.store.findAssignmentsForJob(jobId)).toEqual([]);
    await expire(h, leaseId);
    expect(await h.gateway.reapUndeliveredOci(h.clock.now)).toBe(1);
    expect(h.jobs.get(jobId)).toMatchObject({ state: "Interrupted", lease_id: leaseId });
    expect(h.jobs.get(jobId).result?.message).toContain("without proven-undelivered assignment");
    expect(h.store.findAssignmentsForJob(jobId)).toEqual([]);
    expect(await h.gateway.reapUndeliveredOci(h.clock.now)).toBe(0);
    await h.scheduler.tick();
    expect(h.jobs.get(jobId).state).toBe("Interrupted");
  });

  it("delivered assignment is never auto-replayed after owner lease expires", async () => {
    h = rig({ v06OciPendingMaxSeconds: 7200 });
    h.offerEngine.offers.push(makeOffer({ offer_id: "offer-delivered", billing: "spot" }));
    const spec = makeSpec({ job: { tenant: "tenant-a" } });
    vi.spyOn(h.store, "findOciRevisions").mockReturnValue([revision(spec, true)]);
    const jobId = h.jobs.submit(spec).job.job_id;
    await h.scheduler.tick();
    const leaseId = h.jobs.get(jobId).lease_id!;
    const delivered = await h.gateway.heartbeat(hb("elastic", leaseId), token("agent-1", leaseId));
    expect(delivered.assignment?.job_id).toBe(jobId);
    expect(h.store.findAssignmentsForJob(jobId)[0]?.delivered).toBe(true);
    await expire(h, leaseId);
    expect(await h.gateway.reapUndeliveredOci(h.clock.now)).toBe(1);
    expect(h.jobs.get(jobId).state).toBe("Interrupted");
    expect(h.jobs.get(jobId).attempt).toBe(1);
    expect(h.store.findAssignmentsForJob(jobId)).toEqual([]);
  });

  it("legacy v0.5.1 has no OCI pending reaper effect", async () => {
    h = makeHarness();
    h.pool.registerNode(makeNode({ node_id: "node-1" }));
    const jobId = h.jobs.submit(makeSpec()).job.job_id;
    await h.scheduler.tick();
    h.clock.advance(10000);
    expect(await h.gateway.reapUndeliveredOci(h.clock.now)).toBe(0);
    expect(h.jobs.get(jobId).state).toBe("Acquiring");
    expect(h.store.findAssignmentsForJob(jobId)).toHaveLength(1);
  });
});
