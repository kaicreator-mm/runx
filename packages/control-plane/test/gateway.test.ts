/**
 * AgentGateway tests — full agent flow (AC1/AC10), epoch fencing (§17.3),
 * token auth (§16), cancel/drain, hard network budget (AC4, §10.5).
 */
import { beforeEach, describe, expect, it } from "vitest";
import { EcfError, signAgentToken } from "@ecf/contracts";
import type {
  AgentStatusEvent,
  AgentTokenPayload,
  ArtifactReadyEvent,
  HeartbeatRequest,
  LogChunk,
  NetworkReport,
} from "@ecf/contracts";
import { TEST_SECRET, makeHarness, makeNode, makeOffer, makeSpec } from "./fakes.ts";
import type { Harness } from "./fakes.ts";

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

/** Place a job on the pool and return it. */
async function placeOnPool(h: Harness, specOverrides: Parameters<typeof makeSpec>[0] = {}) {
  h.pool.registerNode(makeNode({ node_id: "node-1" }));
  const job = h.jobs.submit(makeSpec(specOverrides)).job;
  await h.scheduler.tick();
  expect(h.jobs.get(job.job_id).state).toBe("Acquiring");
  return job.job_id;
}

/** Place a job on elastic spot; returns { jobId, leaseId }. */
async function placeOnElastic(h: Harness, specOverrides: Parameters<typeof makeSpec>[0] = {}) {
  h.offerEngine.offers.push(makeOffer({ offer_id: "off-spot-1", billing: "spot" }));
  const job = h.jobs.submit(makeSpec(specOverrides)).job;
  await h.scheduler.tick();
  const placed = h.jobs.get(job.job_id);
  expect(placed.state).toBe("Acquiring");
  expect(placed.lease_id).toBeTruthy();
  return { jobId: job.job_id, leaseId: placed.lease_id as string };
}

describe("AgentGateway", () => {
  let h: Harness;
  beforeEach(() => {
    h = makeHarness();
  });

  it("full pool agent flow: assignment → status phases → logs → artifact → Completed (AC1/AC10)", async () => {
    const jobId = await placeOnPool(h, { network: { max_external_bytes: 100000 } });
    const tok = payload("agent-1", "node-1", 1);

    // first heartbeat delivers the assignment
    const res1 = await h.gateway.heartbeat(hb({ observed_at: h.clock.now, resources: { cpu_free: 6, memory_free_gib: 12, disk_free_gib: 90 } }), tok);
    expect(res1.epoch_ok).toBe(true);
    expect(res1.directives).toEqual([]);
    const assignment = res1.assignment;
    expect(assignment).not.toBeNull();
    expect(assignment?.job_id).toBe(jobId);
    expect(assignment?.job_attempt).toBe(1);
    expect(assignment?.lease_id).toBe("node-1");
    expect(assignment?.epoch).toBe(1);
    expect(assignment?.spec.execution.command).toEqual(["pnpm", "test"]);
    expect(assignment?.artifact_prefix).toBe(`jobs/${jobId}/`);
    expect(assignment?.network.egress_class).toBe("registries");
    // §16.3: task-scoped short-lived credentials
    const creds = assignment?.storage_credentials;
    expect(creds).not.toBeNull();
    expect(creds?.key_prefix).toBe(`tenants/default/jobs/${jobId}/`);
    expect(creds?.expires_at).toBe("2026-09-20T00:15:00Z"); // now + 900s default

    // redelivery while the job is still Acquiring (agent restart tolerance), stable id
    const res2 = await h.gateway.heartbeat(hb({ observed_at: h.clock.now }), tok);
    expect(res2.assignment?.assignment_id).toBe(assignment?.assignment_id);

    // status phases drive the §15 lifecycle
    await h.gateway.statusEvent(statusEv({ job_id: jobId, lease_id: "node-1", phase: "Preparing", runtime_cache_hit: true, at: h.clock.now }), tok);
    expect(h.jobs.get(jobId).state).toBe("Preparing");
    expect(h.jobs.get(jobId).started_at).not.toBeNull();
    expect(h.evidence.requireLatestForJob(jobId).runtime_cache_hit).toBe(true);

    // no assignment redelivery once the job progressed
    const res3 = await h.gateway.heartbeat(hb({ observed_at: h.clock.now, running_job_id: jobId, state: "busy" }), tok);
    expect(res3.assignment).toBeNull();

    await h.gateway.statusEvent(statusEv({ job_id: jobId, phase: "Running", at: h.clock.now }), tok);
    expect(h.jobs.get(jobId).state).toBe("Running");

    // logs: deduped by seq, out-of-order tolerated
    const chunk = (seq: number, text: string): LogChunk => ({
      job_id: jobId, job_attempt: 1, lease_id: "node-1", epoch: 1, seq, stream: "stdout", text, at: h.clock.now,
    });
    expect(h.gateway.logChunks([chunk(0, "a"), chunk(1, "b"), chunk(2, "c")], tok)).toEqual({ accepted: 3, duplicates: 0 });
    expect(h.gateway.logChunks([chunk(0, "a"), chunk(1, "b"), chunk(2, "c")], tok)).toEqual({ accepted: 0, duplicates: 3 });
    expect(h.gateway.logChunks([chunk(5, "f"), chunk(3, "d")], tok)).toEqual({ accepted: 2, duplicates: 0 });
    expect(h.store.listLogs(jobId).map((l) => l.seq)).toEqual([0, 1, 2, 3, 5]);

    // artifact event stored
    const art: ArtifactReadyEvent = {
      job_id: jobId, lease_id: "node-1", epoch: 1, artifact_id: "art-1",
      uri: `oss://ecf-artifacts/jobs/${jobId}/dist.tar.gz`, size_bytes: 2048, sha256: "deadbeef", at: h.clock.now,
    };
    expect(h.gateway.artifactReady(art, tok)).toEqual({ ack: true, stored: true });
    expect(h.gateway.artifactReady(art, tok).stored).toBe(false); // duplicate id ignored
    expect(h.store.listArtifacts(jobId)).toHaveLength(1);

    // completion records the result and gives capacity back
    await h.gateway.statusEvent(statusEv({ job_id: jobId, phase: "Collecting", at: h.clock.now }), tok);
    expect(h.jobs.get(jobId).state).toBe("Collecting");
    h.clock.advance(5);
    await h.gateway.statusEvent(statusEv({ job_id: jobId, phase: "Completed", exit_code: 0, at: h.clock.now }), tok);
    const done = h.jobs.get(jobId);
    expect(done.state).toBe("Completed");
    expect(done.result?.exit_code).toBe(0);
    expect(done.result?.state).toBe("Completed");
    expect(done.finished_at).toBe("2026-09-20T00:00:05Z");
    expect(h.pool.require("node-1").cpu_allocated).toBe(0); // capacity released
    expect(h.pool.require("node-1").memory_gib_allocated).toBe(0);
    expect(h.store.listAssignments("node-1")).toHaveLength(0);
    const ev = h.evidence.requireLatestForJob(jobId);
    expect(ev.outcome_state).toBe("Completed");
    expect(ev.actual_cost).not.toBeNull(); // AC10: estimated cost tracked on evidence
    expect(ev.decision.runtime?.digest).toBeTruthy();
  });

  it("pool node registers itself via heartbeat → capacity online → job placed and delivered", async () => {
    const tok = payload("agent-hb", "node-hb", 1);
    const res = await h.gateway.heartbeat(
      hb({ agent_id: "agent-hb", lease_id: "node-hb", resources: { cpu_free: 8, memory_free_gib: 16, disk_free_gib: 50 }, observed_at: h.clock.now }),
      tok,
    );
    expect(res.epoch_ok).toBe(true);
    const node = h.pool.require("node-hb");
    expect(node.status).toBe("online");
    expect(node.cpu_total).toBe(8);

    const job = h.jobs.submit(makeSpec()).job;
    await h.scheduler.tick();
    expect(h.jobs.get(job.job_id).state).toBe("Acquiring");

    // assignment delivered on the NEXT heartbeat
    const res2 = await h.gateway.heartbeat(hb({ agent_id: "agent-hb", lease_id: "node-hb", observed_at: h.clock.now }), tok);
    expect(res2.assignment?.job_id).toBe(job.job_id);
  });

  it("elastic flow: first heartbeat activates the lease and delivers via the assignment queue", async () => {
    const { jobId, leaseId } = await placeOnElastic(h);
    expect(h.leases.get(leaseId).state).toBe("Bound");
    const tok = payload("agent-e", leaseId, 1);
    const res = await h.gateway.heartbeat(
      hb({ agent_id: "agent-e", lease_id: leaseId, role: "elastic", observed_at: h.clock.now }),
      tok,
    );
    expect(res.epoch_ok).toBe(true);
    expect(h.leases.get(leaseId).state).toBe("Active"); // Bound→Active on first valid heartbeat
    expect(res.lease_expires_at).toBe(h.leases.get(leaseId).expires_at);
    expect(res.assignment?.job_id).toBe(jobId);
    expect(res.assignment?.lease_id).toBe(leaseId);

    await h.gateway.statusEvent(statusEv({ job_id: jobId, lease_id: leaseId, phase: "Preparing", at: h.clock.now }), tok);
    await h.gateway.statusEvent(statusEv({ job_id: jobId, lease_id: leaseId, phase: "Running", at: h.clock.now }), tok);
    expect(h.jobs.get(jobId).state).toBe("Running");

    // Completed → lease released (ephemeral worker, §17.6)
    await h.gateway.statusEvent(statusEv({ job_id: jobId, lease_id: leaseId, phase: "Collecting", at: h.clock.now }), tok);
    await h.gateway.statusEvent(statusEv({ job_id: jobId, lease_id: leaseId, phase: "Completed", exit_code: 0, at: h.clock.now }), tok);
    expect(h.jobs.get(jobId).state).toBe("Completed");
    expect(h.leases.get(leaseId).state).toBe("Released");
    expect(h.engine.callsOf("release")).toHaveLength(1);

    // a heartbeat after release is told to shut down
    const res2 = await h.gateway.heartbeat(hb({ agent_id: "agent-e", lease_id: leaseId, role: "elastic", observed_at: h.clock.now }), tok);
    expect(res2.directives).toContain("release");
    expect(res2.directives).toContain("shutdown");
    expect(res2.assignment).toBeNull();
  });

  it("stale epoch: heartbeat → epoch_ok:false without assignment; messages → stale_epoch (§17.3)", async () => {
    const { jobId, leaseId } = await placeOnElastic(h);
    const tok = payload("agent-e", leaseId, 1);
    await h.gateway.heartbeat(hb({ agent_id: "agent-e", lease_id: leaseId, role: "elastic", observed_at: h.clock.now }), tok);

    // rebind fencing: control plane bumps the epoch
    h.leases.bumpEpoch(leaseId);

    const stale = await h.gateway.heartbeat(hb({ agent_id: "agent-e", lease_id: leaseId, role: "elastic", observed_at: h.clock.now }), tok);
    expect(stale.epoch_ok).toBe(false);
    expect(stale.assignment).toBeNull();
    expect(stale.directives).toEqual(["shutdown"]);

    const freshTok = payload("agent-e2", leaseId, 2);
    const fresh = await h.gateway.heartbeat(hb({ agent_id: "agent-e2", lease_id: leaseId, epoch: 2, role: "elastic", observed_at: h.clock.now }), freshTok);
    expect(fresh.epoch_ok).toBe(true);

    // stale-epoch status/log/network messages are rejected
    try {
      await h.gateway.statusEvent(statusEv({ job_id: jobId, lease_id: leaseId, epoch: 1, phase: "Running", at: h.clock.now }), tok);
      expect.unreachable("should throw stale_epoch");
    } catch (err) {
      expect((err as EcfError).code).toBe("stale_epoch");
    }
    expect(() =>
      h.gateway.logChunks(
        [{ job_id: jobId, job_attempt: 1, lease_id: leaseId, epoch: 1, seq: 9, stream: "stdout", text: "x", at: h.clock.now }],
        tok,
      ),
    ).toThrowError(EcfError);
    const netRep: NetworkReport = { job_id: jobId, lease_id: leaseId, epoch: 1, external_bytes: 1, internal_bytes: 0, at: h.clock.now };
    await expect(h.gateway.networkReport(netRep, tok)).rejects.toThrowError(EcfError);
  });

  it("token auth: garbage or missing tokens are unauthorized (§16)", () => {
    expect(() => h.gateway.authenticate(undefined)).toThrowError(EcfError);
    expect(() => h.gateway.authenticate("Bearer not-a-token")).toThrowError(EcfError);
    const signed = signAgentToken({ agent_id: "a", lease_id: "l", epoch: 1 }, TEST_SECRET);
    expect(() => h.gateway.authenticate(`Bearer ${signed}`)).not.toThrow();
    expect(h.gateway.authenticate(`Bearer ${signed}`)).toEqual({ agent_id: "a", lease_id: "l", epoch: 1 });
    // wrong secret
    const forged = signAgentToken({ agent_id: "a", lease_id: "l", epoch: 1 }, "wrong-secret");
    try {
      h.gateway.authenticate(`Bearer ${forged}`);
      expect.unreachable();
    } catch (err) {
      expect((err as EcfError).code).toBe("unauthorized");
    }
  });

  it("cancel reaper: Acquiring with pending assignment behind an absent agent is finalized (§15)", async () => {
    // Assignment queued for node-1 but no heartbeat ever arrives (elastic-style
    // pending) — reproduced live: flag alone left the job stuck in Acquiring.
    const jobId = await placeOnPool(h);
    h.jobs.cancel(jobId);
    expect(h.jobs.get(jobId).state).toBe("Acquiring");

    const n = await h.gateway.reapCancellations(h.clock.now);
    expect(n).toBe(1);
    expect(h.jobs.get(jobId).state).toBe("Cancelled");
    expect(h.jobs.get(jobId).result?.state).toBe("Cancelled");
    expect(h.pool.require("node-1").cpu_allocated).toBe(0); // capacity released
  });

  it("cancel reaper: Running with stale owner is finalized; fresh owner is left to drain (§15)", async () => {
    const jobId = await placeOnPool(h);
    const tok = payload("agent-1", "node-1", 1);
    await h.gateway.heartbeat(hb({ observed_at: h.clock.now }), tok);
    await h.gateway.statusEvent(statusEv({ job_id: jobId, phase: "Running", at: h.clock.now }), tok);
    h.jobs.cancel(jobId);

    // fresh owner (heartbeat just now) → reaper leaves it for the drain path
    expect(await h.gateway.reapCancellations(h.clock.now)).toBe(0);
    expect(h.jobs.get(jobId).state).toBe("Running");

    // stale owner (no heartbeat for > 60s) → reaper finalizes it
    const later = new Date(Date.parse(h.clock.now) + 120_000).toISOString();
    expect(await h.gateway.reapCancellations(later)).toBe(1);
    expect(h.jobs.get(jobId).state).toBe("Cancelled");
  });

  it("cancel while running: heartbeat flags drain → job Cancelled, capacity released", async () => {
    const jobId = await placeOnPool(h);
    const tok = payload("agent-1", "node-1", 1);
    await h.gateway.heartbeat(hb({ observed_at: h.clock.now }), tok);
    await h.gateway.statusEvent(statusEv({ job_id: jobId, phase: "Preparing", at: h.clock.now }), tok);
    await h.gateway.statusEvent(statusEv({ job_id: jobId, phase: "Running", at: h.clock.now }), tok);

    h.jobs.cancel(jobId);
    expect(h.jobs.get(jobId).state).toBe("Running"); // flag only — agent path completes it

    const res = await h.gateway.heartbeat(hb({ observed_at: h.clock.now, running_job_id: jobId, state: "busy" }), tok);
    expect(h.jobs.get(jobId).state).toBe("Cancelled");
    expect(h.jobs.get(jobId).result?.state).toBe("Cancelled");
    expect(res.directives).toContain("drain");
    expect(res.directives).toContain("release");
    expect(h.pool.require("node-1").cpu_allocated).toBe(0);
  });

  it("interrupted status: none side_effects requeues attempt 2; external becomes terminal Interrupted (§8.4)", async () => {
    // retryable
    const jobId = await placeOnPool(h, { job: { idempotency_key: "int-none" } });
    const tok = payload("agent-1", "node-1", 1);
    await h.gateway.heartbeat(hb({ observed_at: h.clock.now }), tok);
    await h.gateway.statusEvent(statusEv({ job_id: jobId, phase: "Preparing", at: h.clock.now }), tok);
    await h.gateway.statusEvent(statusEv({ job_id: jobId, phase: "Running", at: h.clock.now }), tok);
    await h.gateway.statusEvent(statusEv({ job_id: jobId, phase: "Interrupted", message: "node drained", at: h.clock.now }), tok);
    const requeued = h.jobs.get(jobId);
    expect(requeued.state).toBe("Queued");
    expect(requeued.attempt).toBe(2);
    expect(h.pool.require("node-1").cpu_allocated).toBe(0); // capacity given back

    // external: terminal, never repeated
    const h2 = makeHarness();
    h2.pool.registerNode(makeNode({ node_id: "node-1" }));
    const extJob = h2.jobs.submit(makeSpec({
      job: { idempotency_key: "int-ext" },
      execution: { command: ["publish"], timeout_seconds: 60, side_effects: "external" },
    })).job;
    await h2.scheduler.tick();
    const tok2 = payload("agent-1", "node-1", 1);
    await h2.gateway.heartbeat(hb({ observed_at: h2.clock.now }), tok2);
    await h2.gateway.statusEvent(statusEv({ job_id: extJob.job_id, phase: "Running", at: h2.clock.now }), tok2);
    await h2.gateway.statusEvent(statusEv({ job_id: extJob.job_id, phase: "Interrupted", at: h2.clock.now }), tok2);
    const interrupted = h2.jobs.get(extJob.job_id);
    expect(interrupted.state).toBe("Interrupted");
    expect(interrupted.attempt).toBe(1); // NO auto retry
    expect(interrupted.result?.state).toBe("Interrupted");
  });

  it("failed status records exit code and message", async () => {
    const jobId = await placeOnPool(h);
    const tok = payload("agent-1", "node-1", 1);
    await h.gateway.heartbeat(hb({ observed_at: h.clock.now }), tok);
    await h.gateway.statusEvent(statusEv({ job_id: jobId, phase: "Running", at: h.clock.now }), tok);
    await h.gateway.statusEvent(statusEv({ job_id: jobId, phase: "Failed", exit_code: 137, message: "OOM", at: h.clock.now }), tok);
    const failed = h.jobs.get(jobId);
    expect(failed.state).toBe("Failed");
    expect(failed.result?.exit_code).toBe(137);
    expect(h.evidence.requireLatestForJob(jobId).outcome_state).toBe("Failed");
  });

  describe("hard network budget (§10.5, AC4)", () => {
    it("terminate: over-budget report cancels the job and releases the lease", async () => {
      const { jobId, leaseId } = await placeOnElastic(h, {
        job: { idempotency_key: "net-term" },
        network: { egress_class: "registries", max_external_bytes: 1000, budget_action: "terminate" },
      });
      const tok = payload("agent-e", leaseId, 1);
      await h.gateway.heartbeat(hb({ agent_id: "agent-e", lease_id: leaseId, role: "elastic", observed_at: h.clock.now }), tok);
      await h.gateway.statusEvent(statusEv({ job_id: jobId, lease_id: leaseId, phase: "Running", at: h.clock.now }), tok);

      // within budget → allowed
      const ok: NetworkReport = { job_id: jobId, lease_id: leaseId, epoch: 1, external_bytes: 999, internal_bytes: 500, at: h.clock.now };
      expect(await h.gateway.networkReport(ok, tok)).toEqual({ allowed: true, action: null, reason: null });

      // over budget → terminate: job cancelled, lease releasing/released (AC4)
      const over: NetworkReport = { job_id: jobId, lease_id: leaseId, epoch: 1, external_bytes: 1000, internal_bytes: 500, at: h.clock.now };
      const verdict = await h.gateway.networkReport(over, tok);
      expect(verdict.allowed).toBe(false);
      expect(verdict.action).toBe("terminate");
      expect(h.jobs.get(jobId).state).toBe("Cancelled");
      expect(h.jobs.get(jobId).result?.message).toContain("network budget exceeded");
      expect(["Releasing", "Released"]).toContain(h.leases.get(leaseId).state);
      expect(h.store.getNetworkUsageByLease(leaseId)?.external_bytes).toBe(1000);
      expect(h.evidence.requireLatestForJob(jobId).actual_network_usage?.external_bytes).toBe(1000);
    });

    it("deny/throttle: report refused, job keeps running for the agent to enforce", async () => {
      const { jobId, leaseId } = await placeOnElastic(h, {
        job: { idempotency_key: "net-deny" },
        network: { max_external_bytes: 100, budget_action: "deny" },
      });
      const tok = payload("agent-e", leaseId, 1);
      await h.gateway.heartbeat(hb({ agent_id: "agent-e", lease_id: leaseId, role: "elastic", observed_at: h.clock.now }), tok);
      await h.gateway.statusEvent(statusEv({ job_id: jobId, lease_id: leaseId, phase: "Running", at: h.clock.now }), tok);
      const over: NetworkReport = { job_id: jobId, lease_id: leaseId, epoch: 1, external_bytes: 101, internal_bytes: 0, at: h.clock.now };
      const verdict = await h.gateway.networkReport(over, tok);
      expect(verdict).toEqual({ allowed: false, action: "deny", reason: expect.stringContaining("budget") });
      expect(h.jobs.get(jobId).state).toBe("Running");

      // throttle variant
      const h2 = makeHarness();
      const p2 = await placeOnElastic(h2, {
        job: { idempotency_key: "net-throttle" },
        network: { max_external_bytes: 100, budget_action: "throttle" },
      });
      const tok2 = payload("agent-e", p2.leaseId, 1);
      await h2.gateway.heartbeat(hb({ agent_id: "agent-e", lease_id: p2.leaseId, role: "elastic", observed_at: h2.clock.now }), tok2);
      await h2.gateway.statusEvent(statusEv({ job_id: p2.jobId, lease_id: p2.leaseId, phase: "Running", at: h2.clock.now }), tok2);
      const v2 = await h2.gateway.networkReport(
        { job_id: p2.jobId, lease_id: p2.leaseId, epoch: 1, external_bytes: 500, internal_bytes: 0, at: h2.clock.now },
        tok2,
      );
      expect(v2.action).toBe("throttle");
      expect(h2.jobs.get(p2.jobId).state).toBe("Running");
    });
  });

  it("lease expiry produces a release directive (§17.4)", async () => {
    const { leaseId } = await placeOnElastic(h);
    const tok = payload("agent-e", leaseId, 1);
    await h.gateway.heartbeat(hb({ agent_id: "agent-e", lease_id: leaseId, role: "elastic", observed_at: h.clock.now }), tok);
    h.clock.advance(60 * 60); // past the 45min lease TTL
    const res = await h.gateway.heartbeat(hb({ agent_id: "agent-e", lease_id: leaseId, role: "elastic", observed_at: h.clock.now }), tok);
    expect(res.directives).toContain("release");
  });
});
