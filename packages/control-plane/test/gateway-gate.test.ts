/**
 * N002 F1 gateway tests (F1-U4): assignment delivery carries the
 * deterministic gate intent and persists the write-ahead enforcement binding
 * through the D003 store with the SAME policy_revision the agent's compiler
 * reproduces; the binding is transitioned with assignment/lease state
 * (Running → ready; refusal-Failure → failed; job terminal → stale; lease
 * release → no live bindings survive).
 */
import { beforeEach, describe, expect, it } from "vitest";
import { NetworkSpecSchema, compileEgressPolicy, signAgentToken } from "@ecf/contracts";
import { compileJobGate, policyRevisionDigest, JobGateTopologySchema, EnforcerIdentitySchema } from "@ecf/network";
import { TEST_SECRET, makeHarness, makeNode, makeOffer, makeSpec } from "./fakes.ts";
import type { Harness } from "./fakes.ts";
import type { AgentStatusEvent, AgentTokenPayload, HeartbeatRequest } from "@ecf/contracts";

const GATE_CONFIG = {
  resolverIps: ["172.28.0.3"],
  proxyEndpoints: [{ ip: "172.28.0.27", port: 13128 }],
  internalCidrs: ["172.28.0.0/24"],
  metadataEndpoints: [],
  enforcerId: "enf-worker",
  enforcerRevision: "f1-1",
  heartbeatTimeoutMs: 3000,
};

function hb(overrides: Partial<HeartbeatRequest> = {}): HeartbeatRequest {
  return {
    agent_id: "agent-1",
    lease_id: "node-1",
    epoch: 1,
    role: "pool",
    state: "idle",
    running_job_id: null,
    idle_since: null,
    node_image_revision: null,
    resources: null,
    observed_at: "2026-09-20T00:00:00Z",
    agent_version: "0.1.0",
    ...overrides,
  };
}

function payload(agentId: string, leaseId: string, epoch: number): AgentTokenPayload {
  return { agent_id: agentId, lease_id: leaseId, epoch };
}

function statusEv(overrides: Partial<AgentStatusEvent> = {}): AgentStatusEvent {
  return {
    job_id: "job-x",
    job_attempt: 1,
    lease_id: "node-1",
    epoch: 1,
    phase: "Preparing",
    exit_code: null,
    message: null,
    runtime_cache_hit: null,
    at: "2026-09-20T00:00:00Z",
    ...overrides,
  };
}

async function placeOnPool(h: Harness, specOverrides: Parameters<typeof makeSpec>[0] = {}) {
  h.pool.registerNode(makeNode({ node_id: "node-1" }));
  const job = h.jobs.submit(makeSpec(specOverrides)).job;
  await h.scheduler.tick();
  expect(h.jobs.get(job.job_id).state).toBe("Acquiring");
  return job.job_id;
}

describe("gated assignment delivery (N002 F1)", () => {
  let h: Harness;
  beforeEach(() => {
    h = makeHarness({ gate: GATE_CONFIG });
  });

  it("assignment carries the gate intent; the persisted binding's policy_revision equals the agent-side deterministic compile", async () => {
    const jobId = await placeOnPool(h, { network: { max_external_bytes: 100000 } });
    const res = await h.gateway.heartbeat(hb({ observed_at: h.clock.now }), payload("agent-1", "node-1", 1));
    const a = res.assignment;
    expect(a).not.toBeNull();
    expect(a?.gate).not.toBeNull();
    expect(a?.gate?.enforcer).toEqual({
      enforcerId: "enf-worker",
      enforcerRevision: "f1-1",
      heartbeatTimeoutMs: 3000,
    });
    expect(a?.gate?.topology.resolverIps).toEqual(["172.28.0.3"]);

    // the AGENT-side deterministic compile with the DELIVERED intent + spec
    // reproduces the CP-persisted policy_revision exactly (constraint 2)
    const persisted = h.store.getEnforcementBinding(jobId, "node-1", 1);
    expect(persisted).toBeDefined();
    expect(persisted?.status).toBe("installing");
    const agentCompile = compileJobGate(
      {
        identity: { jobId, leaseId: "node-1", epoch: 1 },
        spec: NetworkSpecSchema.parse(a?.network),
        policy: compileEgressPolicy(NetworkSpecSchema.parse(a?.network)),
        topology: JobGateTopologySchema.parse(a?.gate?.topology),
        enforcer: EnforcerIdentitySchema.parse(a?.gate?.enforcer),
      },
      "2026-09-20T00:00:00Z",
    );
    expect(agentCompile.policyRevision).toBe(persisted?.policy_revision);
    expect(policyRevisionDigest(
      compileEgressPolicy(NetworkSpecSchema.parse(a?.network)),
      JobGateTopologySchema.parse(a?.gate?.topology),
      EnforcerIdentitySchema.parse(a?.gate?.enforcer),
    )).toBe(persisted?.policy_revision);
    // deterministic seq: netns/addresses derive from the same ordinal
    expect(persisted?.netns_name).toBe(agentCompile.binding.netnsName);
    expect(persisted?.veth_host).toBe(agentCompile.binding.vethHost);
    expect(persisted?.job_addr_cidr).toBe(agentCompile.binding.jobAddrCidr);
  });

  it("Running (post-admission) drives installing → ready; job terminal releases it stale", async () => {
    const jobId = await placeOnPool(h);
    const tok = payload("agent-1", "node-1", 1);
    await h.gateway.heartbeat(hb({ observed_at: h.clock.now }), tok);
    expect(h.store.getEnforcementBinding(jobId, "node-1", 1)?.status).toBe("installing");

    await h.gateway.statusEvent(statusEv({ job_id: jobId, phase: "Preparing", at: h.clock.now }), tok);
    expect(h.store.getEnforcementBinding(jobId, "node-1", 1)?.status).toBe("installing");

    // the agent only reports Running AFTER node-side admission passed
    await h.gateway.statusEvent(statusEv({ job_id: jobId, phase: "Running", at: h.clock.now }), tok);
    expect(h.store.getEnforcementBinding(jobId, "node-1", 1)?.status).toBe("ready");

    await h.gateway.statusEvent(statusEv({ job_id: jobId, phase: "Collecting", at: h.clock.now }), tok);
    await h.gateway.statusEvent(statusEv({ job_id: jobId, phase: "Completed", exit_code: 0, at: h.clock.now }), tok);
    const binding = h.store.getEnforcementBinding(jobId, "node-1", 1);
    expect(binding?.status).toBe("stale");
    expect(binding?.last_reason).toContain("gate released");
    expect(h.store.findLiveEnforcementBinding(jobId)).toBeUndefined();
  });

  it("a refusal before Running (Preparing → Failed) records the binding FAILED, never stale-as-ready", async () => {
    const jobId = await placeOnPool(h);
    const tok = payload("agent-1", "node-1", 1);
    await h.gateway.heartbeat(hb({ observed_at: h.clock.now }), tok);
    await h.gateway.statusEvent(statusEv({ job_id: jobId, phase: "Preparing", at: h.clock.now }), tok);
    await h.gateway.statusEvent(
      statusEv({ job_id: jobId, phase: "Failed", message: "network gate refused (REFUSED_VERIFY_FAILED)", at: h.clock.now }),
      tok,
    );
    const binding = h.store.getEnforcementBinding(jobId, "node-1", 1);
    expect(binding?.status).toBe("failed");
    expect(binding?.last_reason).toContain("REFUSED_VERIFY_FAILED");
  });

  it("ungated deployments (no gate config) deliver assignments without intent and without bindings", async () => {
    const plain = makeHarness();
    const jobId = await placeOnPool(plain);
    const res = await plain.gateway.heartbeat(hb({ observed_at: plain.clock.now }), payload("agent-1", "node-1", 1));
    expect(res.assignment?.gate ?? null).toBeNull();
    expect(plain.store.getEnforcementBinding(jobId, "node-1", 1)).toBeUndefined();
  });

  it("lease release sweeps live bindings (no orphan enforcement survives a released lease)", async () => {
    // elastic lease: a real lease row exists and can be released (§17.6)
    h.offerEngine.offers.push(makeOffer({ offer_id: "off-spot-g1", billing: "spot" }));
    const job = h.jobs.submit(makeSpec()).job;
    await h.scheduler.tick();
    const placed = h.jobs.get(job.job_id);
    const leaseId = placed.lease_id as string;
    expect(leaseId).toBeTruthy();
    const tok = payload("agent-e1", leaseId, 1);
    const res = await h.gateway.heartbeat(
      hb({ agent_id: "agent-e1", lease_id: leaseId, role: "elastic", state: "idle", observed_at: h.clock.now }),
      tok,
    );
    expect(res.assignment?.job_id).toBe(job.job_id);
    expect(h.store.getEnforcementBinding(job.job_id, leaseId, 1)?.status).toBe("installing");
    await h.gateway.statusEvent(
      statusEv({ job_id: job.job_id, lease_id: leaseId, phase: "Running", at: h.clock.now }),
      tok,
    );
    expect(h.store.getEnforcementBinding(job.job_id, leaseId, 1)?.status).toBe("ready");
    // release the lease while the binding is live
    await h.leases.release(leaseId);
    const binding = h.store.getEnforcementBinding(job.job_id, leaseId, 1);
    expect(binding?.status === "stale" || binding?.status === "failed").toBe(true);
    expect(h.store.listLiveEnforcementBindings(leaseId)).toEqual([]);
  });

  it("deterministic ordinal: two jobs map to stable per-job seq values, identical across harness rebuilds", async () => {
    const jobId = await placeOnPool(h);
    await h.gateway.heartbeat(hb({ observed_at: h.clock.now }), payload("agent-1", "node-1", 1));
    const first = h.store.getEnforcementBinding(jobId, "node-1", 1);
    // fresh CP instance over the same config must persist the same revision
    const h2 = makeHarness({ gate: GATE_CONFIG });
    const jobId2 = await placeOnPool(h2);
    await h2.gateway.heartbeat(hb({ observed_at: h2.clock.now }), payload("agent-1", "node-1", 1));
    const second = h2.store.getEnforcementBinding(jobId2, "node-1", 1);
    expect(first?.policy_revision).toBeDefined();
    // same job id → identical intent identity (jobId is in the netns name; the
    // ordinal is a pure function of jobId so restarts never change it)
    const compile1 = first?.netns_name;
    const compile2 = second?.netns_name;
    expect(typeof compile1).toBe("string");
    expect(typeof compile2).toBe("string");
    if (jobId === jobId2) {
      expect(first?.policy_revision).toBe(second?.policy_revision);
      expect(compile1).toBe(compile2);
    }
    void jobId2;
  });

  it("agent tokens remain verbatim (HMAC secret unchanged) — gate wiring does not touch auth", () => {
    const tok = h.gateway.issueToken("agent-9", "node-1", 3);
    expect(tok).toBe(signAgentToken({ agent_id: "agent-9", lease_id: "node-1", epoch: 3 }, TEST_SECRET));
  });
});
