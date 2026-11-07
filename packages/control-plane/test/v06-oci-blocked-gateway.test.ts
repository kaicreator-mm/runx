/**
 * v0.6 CJ1: a job whose OCI admission is permanently BLOCKED must fail
 * terminally at assignment pickup, never drain/release the worker for
 * re-placement (which re-blocks on every worker forever).
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { RuntimeRevisionRecordSchema } from "@ecf/contracts";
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
      // R6 P1: the body agent_id must carry the authenticated token identity.
      hb({ agent_id: "agent-e", role: "elastic", lease_id: leaseId, observed_at: h.clock.now }),
      token("agent-e", leaseId, 1),
    );
    expect(res.assignment).toBeNull();
    expect(h.jobs.get(jobId).state).toBe("Failed");
    expect(["Releasing", "Released"]).toContain(h.leases.get(leaseId).state);

    await h.scheduler.tick();
    expect(h.jobs.get(jobId).state).toBe("Failed");
  });
  it("pool: BUILDING revision keeps the same undelivered assignment until READY", async () => {
    h = v06Harness();
    h.pool.registerNode(makeNode({ node_id: "node-1" }));
    const spec = makeSpec({ job: { tenant: "tenant-a" } });
    const candidate = {
      contract_version: "0.4.0-rt001-r1", revision_id: "revision-oci",
      tenant: "tenant-a", visibility: "tenant", source_kind: "dockerfile",
      source_id: "source-1", build_id: "build-1", prebuilt_index: null,
      platform: "linux/amd64", repository: spec.runtime.image,
      manifest_digest: spec.runtime.digest,
      manifest_media_type: "application/vnd.oci.image.manifest.v1+json",
      config_image_id: null, requirements: { kernel_min: null, libc: null },
      provenance_ref: null, evidence_ref: null,
      created_at: "2026-10-14T00:00:00Z", state: "BUILDING",
      publication: { complete: false, platform_verified: false, verified_at: null },
      build_token: "token-1", input_fingerprint: "fingerprint-1", error: null,
    };
    const revisions = vi.spyOn(h.store, "findOciRevisions")
      .mockReturnValue([RuntimeRevisionRecordSchema.parse(candidate)]);
    const jobId = h.jobs.submit(spec).job.job_id;
    await h.scheduler.tick();
    const before = await h.gateway.heartbeat(hb({ observed_at: h.clock.now }), token("agent-1", "node-1", 1));
    expect(before.assignment).toBeNull();
    expect(before.directives).toEqual([]);
    expect(h.jobs.get(jobId).state).toBe("Acquiring");
    expect(h.store.findAssignmentsForJob(jobId)).toHaveLength(1);
    revisions.mockReturnValue([RuntimeRevisionRecordSchema.parse({
      ...candidate, state: "READY",
      publication: { complete: true, platform_verified: true, verified_at: "2026-10-14T01:00:00Z" },
    })]);
    const after = await h.gateway.heartbeat(hb({ observed_at: h.clock.now }), token("agent-1", "node-1", 1));
    expect(after.assignment?.job_id).toBe(jobId);
    expect(after.assignment?.oci_runtime?.revision_id).toBe("revision-oci");
  });

  it("pool: transient Store failure does not fail or release a pending job", async () => {
    h = v06Harness();
    h.pool.registerNode(makeNode({ node_id: "node-1" }));
    const spec = makeSpec({ job: { tenant: "tenant-a" } });
    const revisions = vi.spyOn(h.store, "findOciRevisions")
      .mockImplementationOnce(() => { throw new Error("sqlite unavailable"); });
    const jobId = h.jobs.submit(spec).job.job_id;
    await h.scheduler.tick();
    const first = await h.gateway.heartbeat(hb({ observed_at: h.clock.now }), token("agent-1", "node-1", 1));
    expect(first.assignment).toBeNull();
    expect(first.directives).toEqual([]);
    expect(h.jobs.get(jobId).state).toBe("Acquiring");
    expect(h.store.findAssignmentsForJob(jobId)).toHaveLength(1);
    revisions.mockRestore();
  });

});
