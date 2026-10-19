/**
 * v0.6 CJ1: a job whose OCI admission is permanently BLOCKED must fail
 * terminally at assignment pickup, never drain/release the worker for
 * re-placement (which re-blocks on every worker forever).
 */
import { afterEach, describe, expect, it } from "vitest";
import type { AgentTokenPayload, HeartbeatRequest } from "@ecf/contracts";
import { TEST_DEPLOYMENT, makeHarness, makeNode, makeOffer, makeSpec } from "./fakes.ts";
import type { Harness } from "./fakes.ts";

function hb(overrides: Partial<HeartbeatRequest> = {}): HeartbeatRequest {
  return {
    agent_id: "agent-1", lease_id: "node-1", epoch: 1, role: "pool", state: "idle",
    running_job_id: null, idle_since: null, node_image_revision: null, resources: null,
    observed_at: "2026-09-20T00:00:00Z", agent_version: "0.1.0",
    oci_runtime_protocol: "rt003_dockerfile_oci_v1",
    ...overrides,
  };
}
const token = (agentId: string, leaseId: string, epoch: number): AgentTokenPayload =>
  ({ agent_id: agentId, lease_id: leaseId, epoch });

/** v0.6 deployment pinned to tenant-a; makeSpec() jobs carry tenant "default". */
function v06Harness(): Harness {
  return makeHarness(
    { effectiveTenant: "tenant-a" },
    { v06DeploymentDomain: { tenant: "tenant-a", deployment_id: TEST_DEPLOYMENT } },
  );
}

describe("v0.6 blocked OCI assignment fails the job instead of churning workers", () => {
  let h: Harness;
  afterEach(async () => { await h.cp.close(); });

  it("pool: foreign-tenant job fails terminally with the blocked reason and no drain/release", async () => {
    h = v06Harness();
    h.pool.registerNode(makeNode({ node_id: "node-1" }));
    const jobId = h.jobs.submit(makeSpec()).job.job_id;
    await h.scheduler.tick();
    expect(h.jobs.get(jobId).state).toBe("Acquiring");

    const res = await h.gateway.heartbeat(hb({ observed_at: h.clock.now }), token("agent-1", "node-1", 1));
    expect(res.assignment).toBeNull();
    expect(res.directives).not.toContain("drain");
    expect(res.directives).not.toContain("release");
    const job = h.jobs.get(jobId);
    expect(job.state).toBe("Failed");
    expect(job.result?.message).toContain("DEPLOYMENT_TENANT_MISMATCH");
    expect(h.store.findAssignmentsForJob(jobId)).toHaveLength(0);

    // The same worker stays usable and is not re-offered the blocked job.
    const again = await h.gateway.heartbeat(hb({ observed_at: h.clock.now }), token("agent-1", "node-1", 1));
    expect(again.assignment).toBeNull();
    expect(again.directives).toEqual([]);
  });

  it("elastic: blocked job releases its lease once and is never re-placed", async () => {
    h = v06Harness();
    h.offerEngine.offers.push(makeOffer({ offer_id: "off-spot-1", billing: "spot" }));
    const jobId = h.jobs.submit(makeSpec()).job.job_id;
    await h.scheduler.tick();
    const leaseId = h.jobs.get(jobId).lease_id as string;
    expect(leaseId).toBeTruthy();

    const res = await h.gateway.heartbeat(
      hb({ role: "elastic", lease_id: leaseId, observed_at: h.clock.now }),
      token("agent-e", leaseId, 1),
    );
    expect(res.assignment).toBeNull();
    expect(h.jobs.get(jobId).state).toBe("Failed");
    expect(["Releasing", "Released"]).toContain(h.leases.get(leaseId).state);

    await h.scheduler.tick();
    expect(h.jobs.get(jobId).state).toBe("Failed");
  });
});
