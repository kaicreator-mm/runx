/**
 * Woodpecker autoscaler endpoints (§14, §21 M7, AC9):
 *   GET  /v1/woodpecker/leases?purpose=woodpecker → bare AgentLeaseInfo[]
 *   POST /v1/woodpecker/leases → {lease_id}, idempotent by idempotency_key
 *   POST /v1/leases/:lease_id/release → idempotent (§17.6), unknown → 404
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildWorkerLaunchPlan, CellProfileSchema, signAgentToken, verifyAgentToken } from "@ecf/contracts";
import {
  AcquireAgentLeaseRequestSchema,
  AgentLeaseInfoSchema,
  renderElasticAgentUserData,
  renderWoodpeckerPoolCommand,
} from "../src/woodpecker.ts";
import type { AcquireAgentLeaseRequest, BootstrapSpec } from "../src/woodpecker.ts";
import { TEST_SECRET, makeHarness, makeNode, makeOffer, makeSpec } from "./fakes.ts";
import type { Harness } from "./fakes.ts";
import { EcfError } from "@ecf/contracts";
import { WoodpeckerService } from "../src/woodpecker.ts";
import type { LeaseRecord } from "../src/store/records.ts";

const DIGEST = `sha256:${"b".repeat(64)}`;

function acquireReq(
  overrides: Partial<AcquireAgentLeaseRequest> = {},
  bootstrapOverrides: Partial<BootstrapSpec> = {},
): AcquireAgentLeaseRequest {
  return AcquireAgentLeaseRequestSchema.parse({
    idempotency_key: "wp-window-1",
    agent_name: "wp-agent-1",
    cpu: 2,
    memory_gib: 4,
    max_seconds: 1800,
    interruptible: true,
    purpose: "woodpecker",
    bootstrap: {
      woodpecker_server: "https://wp.internal",
      agent_token: "wp-token-abc",
      agent_name: "wp-agent-1",
      agent_image: "woodpeckerci/woodpecker-agent:v2.11.0",
      agent_image_digest: DIGEST,
      egress_class: "registries",
      env: { WOODPECKER_BACKEND: "sqlite" },
      ...bootstrapOverrides,
    },
    ...overrides,
  });
}

describe("Woodpecker endpoints", () => {
  let h: Harness;
  beforeEach(() => {
    h = makeHarness();
  });

  it("pool acquire (P4): Bound fixed_pool lease + launcher job + assignment + capacity charged", async () => {
    h.pool.registerNode(makeNode({ node_id: "node-1" }));
    const res = await h.api.inject({ method: "POST", url: "/v1/woodpecker/leases", payload: acquireReq() });
    expect(res.statusCode).toBe(201);
    expect(res.json().via).toBe("fixed_pool");
    const leaseId = res.json().lease_id as string;

    const lease = h.leases.get(leaseId);
    expect(lease.state).toBe("Bound");
    expect(lease.resource_class).toBe("fixed_pool");
    expect(lease.provider).toBe("fixed_pool");
    expect(lease.enforcement).toBe("local_reaper"); // §17.4 pool: local reaper owns expiry
    expect(lease.purpose).toBe("woodpecker");
    expect(lease.tenant).toBe("woodpecker");
    expect(lease.resource_id).toBe("node-1");
    expect(lease.expires_at).toBe("2026-09-20T00:30:00Z"); // TTL from max_seconds
    expect(lease.idempotency_key).toBe("wp-window-1");

    // capacity charged atomically
    expect(h.pool.require("node-1").cpu_allocated).toBe(2);
    expect(h.pool.require("node-1").memory_gib_allocated).toBe(4);

    // internal launcher job (§14): woodpecker source/tenant, digest-pinned runtime, one-liner command
    const wpRow = h.store.getWoodpeckerLease(leaseId);
    expect(wpRow?.agent_name).toBe("wp-agent-1");
    expect(wpRow?.node_id).toBe("node-1");
    const job = h.jobs.get(wpRow?.job_id as string);
    expect(job.spec.job.tenant).toBe("woodpecker");
    expect(job.spec.job.source).toBe("woodpecker");
    expect(job.spec.execution.side_effects).toBe("none");
    expect(job.spec.execution.timeout_seconds).toBe(1800);
    expect(job.spec.compute.cpu).toBe(2);
    expect(job.spec.runtime.digest).toBe(DIGEST);
    expect(job.spec.runtime.image).toBe("woodpeckerci/woodpecker-agent:v2.11.0");
    expect(job.spec.network.egress_class).toBe("registries");
    const command = job.spec.execution.command;
    expect(command.slice(0, 2)).toEqual(["/bin/sh", "-c"]);
    const oneLiner = command[2] as string;
    expect(oneLiner).toContain("docker run --pull=never -d --rm");
    expect(oneLiner).toContain("--name 'wp-agent-1'");
    expect(oneLiner).toContain("-v /var/run/docker.sock:/var/run/docker.sock"); // agent runs steps as sibling containers
    expect(oneLiner).toContain("-e WOODPECKER_SERVER='https://wp.internal'");
    expect(oneLiner).toContain("-e WOODPECKER_AGENT_SECRET='wp-token-abc'");
    // Regression (#53): WOODPECKER_AGENT_TOKEN is not an agent config source in
    // 3.18.1 — even with the secret supplied it must never be emitted.
    expect(oneLiner).not.toContain("WOODPECKER_AGENT_TOKEN");
    expect(oneLiner).toContain("-e WOODPECKER_HOSTNAME='wp-agent-1'");
    expect(oneLiner).toContain("-e WOODPECKER_BACKEND='sqlite'"); // bootstrap.env passthrough
    expect(oneLiner).toContain(`'woodpeckerci/woodpecker-agent:v2.11.0@${DIGEST}'`);
    expect(oneLiner.endsWith(" agent")).toBe(true);
    expect(job.state).toBe("Acquiring");

    // the job flows through the NORMAL assignment path: pool agent heartbeat delivers it
    const agentHeaders = { authorization: `Bearer ${signAgentToken({ agent_id: "agent-1", lease_id: "node-1", epoch: 1 }, TEST_SECRET)}` };
    const hb = await h.api.inject({
      method: "POST", url: "/v1/agent/heartbeat", headers: agentHeaders,
      payload: { agent_id: "agent-1", lease_id: "node-1", epoch: 1, role: "pool", state: "idle", observed_at: h.clock.now },
    });
    expect(hb.json().assignment?.job_id).toBe(job.job_id);
    expect(hb.json().assignment?.spec.execution.command[2]).toContain("docker run --pull=never -d --rm");
  });

  it("retains the fixed-pool lease and reservation when assignment commit is ambiguous", async () => {
    h.pool.registerNode(makeNode({ node_id: "node-ambiguous-assignment" }));
    const insertAssignment = h.store.insertAssignment.bind(h.store);
    vi.spyOn(h.store, "insertAssignment").mockImplementationOnce((assignment) => {
      insertAssignment(assignment);
      // Simulate a lost acknowledgement after the assignment row committed.
      throw new Error("injected ambiguous assignment write");
    });

    const res = await h.api.inject({
      method: "POST",
      url: "/v1/woodpecker/leases",
      payload: acquireReq({ idempotency_key: "wp-ambiguous-assignment" }),
    });
    expect(res.statusCode).toBe(500);

    const leases = h.store.listLeases({ purpose: "woodpecker" });
    expect(leases).toHaveLength(1);
    const lease = leases[0]!;
    expect(lease.state).toBe("Bound");
    expect(h.pool.require("node-ambiguous-assignment").cpu_allocated).toBe(2);
    expect(h.pool.require("node-ambiguous-assignment").memory_gib_allocated).toBe(4);

    const sideRow = h.store.getWoodpeckerLease(lease.lease_id);
    expect(sideRow?.job_id).toBeTypeOf("string");
    const job = h.jobs.get(sideRow?.job_id as string);
    expect(job.state).toBe("Acquiring");
    expect(job.cancel_requested).toBe(true);
    expect(h.store.listAssignments("node-ambiguous-assignment")).toHaveLength(1);
  });

  it("dedupes by idempotency_key: two POSTs → one lease + one job (AC8)", async () => {
    h.pool.registerNode(makeNode({ node_id: "node-1" }));
    const body = acquireReq();
    const res1 = await h.api.inject({ method: "POST", url: "/v1/woodpecker/leases", payload: body });
    const res2 = await h.api.inject({ method: "POST", url: "/v1/woodpecker/leases", payload: body });
    expect(res1.statusCode).toBe(201);
    expect(res2.statusCode).toBe(200);
    expect(res2.json().lease_id).toBe(res1.json().lease_id);
    expect(res2.json().deduped).toBe(true);
    expect(h.store.listLeases({ purpose: "woodpecker" })).toHaveLength(1);
    expect(h.jobs.list({ tenant: "woodpecker" })).toHaveLength(1);
    expect(h.pool.require("node-1").cpu_allocated).toBe(2); // charged once
  });

  it("release: frees capacity, cancels the linked job, idempotent repeats; unknown → 404 (§17.6)", async () => {
    h.pool.registerNode(makeNode({ node_id: "node-1" }));
    const leaseId = (await h.api.inject({ method: "POST", url: "/v1/woodpecker/leases", payload: acquireReq() })).json().lease_id as string;
    const jobId = h.store.getWoodpeckerLease(leaseId)?.job_id as string;

    const rel = await h.api.inject({ method: "POST", url: `/v1/leases/${leaseId}/release`, payload: { reason: "idle timeout" } });
    expect(rel.statusCode).toBe(200);
    expect(rel.json()).toEqual({ released: true, already_released: false });
    expect(h.leases.get(leaseId).state).toBe("Released");
    expect(h.pool.require("node-1").cpu_allocated).toBe(0);
    expect(h.pool.require("node-1").memory_gib_allocated).toBe(0);
    expect(h.jobs.get(jobId).state).toBe("Cancelled");
    expect(h.jobs.get(jobId).result?.message).toContain("idle timeout");
    expect(h.store.listAssignments("node-1")).toHaveLength(0);

    // repeat release stays successful and changes nothing
    const rel2 = await h.api.inject({ method: "POST", url: `/v1/leases/${leaseId}/release`, payload: { reason: "again" } });
    expect(rel2.statusCode).toBe(200);
    expect(rel2.json().already_released).toBe(true);
    expect(h.pool.require("node-1").cpu_allocated).toBe(0);

    // scaler restart retries the same key → FRESH lease (the dead one is not replayed)
    const res3 = await h.api.inject({ method: "POST", url: "/v1/woodpecker/leases", payload: acquireReq() });
    expect(res3.statusCode).toBe(201);
    expect(res3.json().lease_id).not.toBe(leaseId);
    expect(h.pool.require("node-1").cpu_allocated).toBe(2);

    const unknown = await h.api.inject({ method: "POST", url: "/v1/leases/lease-nope/release", payload: { reason: "x" } });
    expect(unknown.statusCode).toBe(404); // client treats 404 as success (§17.6)
    expect(unknown.json().error.code).toBe("not_found");
  });

  it("GET list: bare array parses against the AgentLeaseInfo mirror", async () => {
    h.pool.registerNode(makeNode({ node_id: "node-1" }));
    await h.api.inject({ method: "POST", url: "/v1/woodpecker/leases", payload: acquireReq() });
    const res = await h.api.inject({ method: "GET", url: "/v1/woodpecker/leases?purpose=woodpecker" });
    expect(res.statusCode).toBe(200);
    const raw: unknown = res.json();
    expect(Array.isArray(raw)).toBe(true); // bare JSON array envelope
    expect(raw as unknown[]).toHaveLength(1);
    const info = AgentLeaseInfoSchema.parse((raw as unknown[])[0]);
    expect(info.state).toBe("Bound");
    expect(info.idle_since ?? null).toBeNull(); // pool node agent is shared → no dedicated idle signal
    expect(info.agent_name).toBe("wp-agent-1");
    expect(info.resource_class).toBe("fixed_pool");
    expect(info.created_at).toBe("2026-09-20T00:00:00Z");
  });

  it("elastic burst (AC9): write-ahead lease, woodpecker bootstrap in user_data, idle_since projection", async () => {
    h.offerEngine.offers.push(makeOffer({ offer_id: "off-spot-1", billing: "spot" }));
    const res = await h.api.inject({ method: "POST", url: "/v1/woodpecker/leases", payload: acquireReq({ idempotency_key: "wp-e-1" }) });
    expect(res.statusCode).toBe(201);
    expect(res.json().via).toBe("elastic");
    const leaseId = res.json().lease_id as string;
    const lease = h.leases.get(leaseId);
    expect(lease.state).toBe("Bound");
    expect(lease.resource_class).toBe("elastic");
    expect(lease.purpose).toBe("woodpecker");
    expect(lease.billing).toBe("spot");
    expect(h.store.getWoodpeckerLease(leaseId)?.job_id).toBeNull(); // §14: lease = agent, no launcher job on a VM

    // user_data = SELF-CONTAINED bash bootstrap: no ECF-aware node image needed
    // (baked image → instant; public base image → installs docker first).
    const spec = h.engine.callsOf("acquire")[0]?.spec;
    expect(spec).toBeDefined();
    const ud = spec?.user_data ?? "";
    expect(ud.startsWith("#!/bin/bash")).toBe(true);
    expect(ud).toContain("download.docker.com"); // docker-install fallback for public images
    expect(ud).toContain(`woodpeckerci/woodpecker-agent:v2.11.0@${DIGEST}`); // digest-pinned run
    expect(ud).toContain("-e WOODPECKER_SERVER='https://wp.internal'");
    expect(ud).toContain("-e WOODPECKER_AGENT_SECRET='wp-token-abc'");
    // Regression (#53): the elastic path must not emit WOODPECKER_AGENT_TOKEN either.
    expect(ud).not.toContain("WOODPECKER_AGENT_TOKEN");
    expect(ud).toContain("-e WOODPECKER_HOSTNAME='wp-agent-1'");
    // Backend binding (0b7f43bf): the host docker socket mounts only when the
    // agent actually runs the Docker backend. This fixture selects
    // WOODPECKER_BACKEND='sqlite', so no socket is mounted here.
    expect(ud).not.toContain("-v /var/run/docker.sock:/var/run/docker.sock");
    expect(ud).toContain("-e WOODPECKER_BACKEND='sqlite'"); // spec.env extras flow through
    // The default (no caller backend) elastic renderer resolves to the docker
    // backend and still mounts the socket so steps run as sibling containers.
    const defaultBackendUserData = renderElasticAgentUserData(acquireReq({}, { env: {} }).bootstrap, "lease-sock-regression");
    expect(defaultBackendUserData).toContain("-v /var/run/docker.sock:/var/run/docker.sock");
    expect(ud).toMatch(/SSH_PORT=\d{4,5}/); // break-glass port (sshPortFor)
    expect(spec?.labels["ecf:purpose"]).toBe("woodpecker");
    expect(spec?.labels["ecf:tenant"]).toBe("woodpecker");
    expect(spec?.network.public_ip).toBe(false); // §10.1 private worker
    expect(spec?.ttl_minutes).toBe(45); // §17.4 deadman ≥ 30min

    // dedicated VM agent heartbeats → lease Active + idle_since projected into the list.
    // The VM agent authenticates to the CP with the ECF-signed bootstrap token
    // (§16: agent_id = lease_id for elastic workers), NOT the woodpecker token.
    const agentHeaders = { authorization: `Bearer ${signAgentToken({ agent_id: leaseId, lease_id: leaseId, epoch: 1 }, TEST_SECRET)}` };
    const hb = await h.api.inject({
      method: "POST", url: "/v1/agent/heartbeat", headers: agentHeaders,
      payload: {
        // R6 P1: the body agent_id must equal the authenticated token identity
        // (§16: agent_id = lease_id for elastic workers) — the previous
        // "agent-vm-1" body value was an unauthenticated spoof that the old
        // gateway silently absorbed.
        agent_id: leaseId, lease_id: leaseId, epoch: 1, role: "elastic", state: "idle",
        idle_since: "2026-09-20T00:05:00Z", observed_at: h.clock.now,
      },
    });
    expect(hb.json().epoch_ok).toBe(true);
    expect(h.leases.get(leaseId).state).toBe("Active");
    const list = (await h.api.inject({ method: "GET", url: "/v1/woodpecker/leases?purpose=woodpecker" })).json() as unknown[];
    const info = AgentLeaseInfoSchema.parse(list[0]);
    expect(info.state).toBe("Active");
    expect(info.idle_since).toBe("2026-09-20T00:05:00Z");

    // release goes through the provider engine
    const rel = await h.api.inject({ method: "POST", url: `/v1/leases/${leaseId}/release`, payload: { reason: "scale down" } });
    expect(rel.statusCode).toBe(200);
    expect(h.leases.get(leaseId).state).toBe("Released");
    expect(h.engine.callsOf("release")).toHaveLength(1);
  });

  it("pool full → elastic burst (AC9 fixed pool → Aliyun burst)", async () => {
    h.pool.registerNode(makeNode({ node_id: "node-1", cpu_total: 2, memory_gib_total: 4 }));
    h.pool.allocate("node-1", 2, 4);
    h.offerEngine.offers.push(makeOffer({ billing: "spot" }));
    const res = await h.api.inject({ method: "POST", url: "/v1/woodpecker/leases", payload: acquireReq({ idempotency_key: "wp-burst" }) });
    expect(res.statusCode).toBe(201);
    expect(res.json().via).toBe("elastic");
  });

  it("isolation=vm bypasses the trusted pool (§16.5 boundary)", async () => {
    h.pool.registerNode(makeNode({ node_id: "node-1" }));
    h.offerEngine.offers.push(makeOffer({ billing: "spot" }));
    const res = await h.api.inject({ method: "POST", url: "/v1/woodpecker/leases", payload: acquireReq({ isolation: "vm", idempotency_key: "wp-vm" }) });
    expect(res.json().via).toBe("elastic");
    expect(h.pool.require("node-1").cpu_allocated).toBe(0);
  });

  it("elastic placement failure → 409 no_capacity with no dangling live lease; retry after recovery works", async () => {
    h.offerEngine.offers.push(makeOffer({ billing: "spot" }));
    h.engine.onAcquire.push(() => ({ status: "failed", message: "no stock anywhere" }));
    const res = await h.api.inject({ method: "POST", url: "/v1/woodpecker/leases", payload: acquireReq({ idempotency_key: "wp-fail" }) });
    expect(res.statusCode).toBe(409); // client maps 409 → conflict (no 5xx retry storm), scaler records a skip
    expect(res.json().error.code).toBe("no_capacity");
    const live = h.store
      .listLeases({ purpose: "woodpecker" })
      .filter((l) => ["Requested", "Acquiring", "Bound", "Active"].includes(l.state));
    expect(live).toEqual([]); // failed candidate was released — cleanup path intact

    h.engine.onAcquire = [];
    const retry = await h.api.inject({ method: "POST", url: "/v1/woodpecker/leases", payload: acquireReq({ idempotency_key: "wp-fail" }) });
    expect(retry.statusCode).toBe(201);
  });

  // -----------------------------------------------------------------------
  // F-C08: indeterminate (retry_later) acquires must not mint a second
  // provider effect — candidate expansion stops on the same-key lease.
  // -----------------------------------------------------------------------

  it("retry_later (indeterminate) stops candidate expansion and returns the same-key lease without a second provider effect (F-C08)", async () => {
    h.offerEngine.offers.push(
      makeOffer({ offer_id: "off-spot-1", billing: "spot" }),
      makeOffer({ offer_id: "off-spot-2", billing: "spot", price_per_hour: 2 }),
    );
    h.engine.onAcquire.push(() => ({ status: "retry_later", message: "provider asked to retry later" }));

    const res = await h.api.inject({ method: "POST", url: "/v1/woodpecker/leases", payload: acquireReq({ idempotency_key: "wp-indet" }) });
    expect(res.statusCode).toBe(201);
    const leaseId = res.json().lease_id as string;

    // Exactly ONE provider acquire and NO second write-ahead lease for the key.
    const acquires = h.engine.callsOf("acquire");
    expect(acquires).toHaveLength(1);
    const leases = h.store.listLeases({ purpose: "woodpecker" });
    expect(leases).toHaveLength(1);
    expect(leases[0]?.lease_id).toBe(leaseId);
    expect(leases[0]?.idempotency_key).toBe("wp-indet");

    // The unconfirmed effect stays durable Acquiring for the resume path —
    // it is NOT released and NOT advanced past.
    expect(h.leases.get(leaseId).state).toBe("Acquiring");
    expect(h.engine.callsOf("release")).toHaveLength(0);

    // The side table records the agent binding for later reconciliation.
    expect(h.store.getWoodpeckerLease(leaseId)?.agent_name).toBe("wp-agent-1");

    // A scaler retry with the same key dedupes onto the SAME lease: no new
    // provider call, no twin effect.
    const retry = await h.api.inject({ method: "POST", url: "/v1/woodpecker/leases", payload: acquireReq({ idempotency_key: "wp-indet" }) });
    expect(retry.statusCode).toBe(200);
    expect(retry.json().deduped).toBe(true);
    expect(retry.json().lease_id).toBe(leaseId);
    expect(h.engine.callsOf("acquire")).toHaveLength(1);
    expect(h.store.listLeases({ purpose: "woodpecker" })).toHaveLength(1);
  });

  it("definitive failures still fall through to the next candidate (F-C08 contrast)", async () => {
    h.offerEngine.offers.push(
      makeOffer({ offer_id: "off-bad", billing: "spot" }),
      makeOffer({ offer_id: "off-good", billing: "spot", price_per_hour: 2 }),
    );
    let calls = 0;
    h.engine.onAcquire.push(() => {
      calls += 1;
      return calls === 1 ? { status: "failed", message: "out of stock" } : { status: "acquired", resource_id: "i-good" };
    });

    const res = await h.api.inject({ method: "POST", url: "/v1/woodpecker/leases", payload: acquireReq({ idempotency_key: "wp-fb" }) });
    expect(res.statusCode).toBe(201);
    expect(calls).toBe(2); // the definitive failure advanced to the next candidate
    const boundId = res.json().lease_id as string;
    expect(h.leases.get(boundId).state).toBe("Bound");
    // The failed candidate's lease row was released (not live), leaving one live lease.
    const live = h.store.listLeases({ purpose: "woodpecker" }).filter((l) => l.state === "Bound" || l.state === "Acquiring" || l.state === "Active");
    expect(live).toHaveLength(1);
  });

  it("non-interruptible: no spot stage; on-demand only when policy allows (§8.3/§8.4)", async () => {
    h.offerEngine.offers.push(makeOffer({ billing: "spot" }), makeOffer({ offer_id: "off-od", billing: "on_demand", price_per_hour: 1 }));
    const blocked = await h.api.inject({ method: "POST", url: "/v1/woodpecker/leases", payload: acquireReq({ interruptible: false, idempotency_key: "wp-ni" }) });
    expect(blocked.statusCode).toBe(409);
    expect(h.engine.callsOf("acquire")).toHaveLength(0);

    const h2 = makeHarness({ allowOnDemandFallback: true });
    h2.offerEngine.offers.push(makeOffer({ offer_id: "off-od", billing: "on_demand" }));
    const placed = await h2.api.inject({ method: "POST", url: "/v1/woodpecker/leases", payload: acquireReq({ interruptible: false, idempotency_key: "wp-ni-2" }) });
    expect(placed.statusCode).toBe(201);
    expect(h2.leases.get(placed.json().lease_id as string).billing).toBe("on_demand");
  });

  it("elastic burst can be disabled by config (woodpeckerElasticBurst=false)", async () => {
    const h2 = makeHarness({ woodpeckerElasticBurst: false });
    h2.offerEngine.offers.push(makeOffer({ billing: "spot" }));
    const res = await h2.api.inject({ method: "POST", url: "/v1/woodpecker/leases", payload: acquireReq({ idempotency_key: "wp-nb" }) });
    expect(res.statusCode).toBe(409);
    expect(h2.engine.callsOf("acquire")).toHaveLength(0);
  });

  it("network.publicIp=true: elastic workers get outbound-only public IPs (§10.1 no-NAT deployment)", async () => {
    const h2 = makeHarness({ network: { publicIp: true } });
    h2.offerEngine.offers.push(makeOffer({ billing: "spot" }));
    const res = await h2.api.inject({ method: "POST", url: "/v1/woodpecker/leases", payload: acquireReq({ idempotency_key: "wp-pip" }) });
    expect(res.statusCode).toBe(201);
    expect(res.json().via).toBe("elastic");
    expect(h2.engine.callsOf("acquire")[0]?.spec?.network?.public_ip).toBe(true);
  });

  it("validation: unpinned digest and bad purpose are 400 (G3)", async () => {
    const good = acquireReq();
    const badPayload = { ...good, bootstrap: { ...good.bootstrap, agent_image_digest: "not-a-digest" } };
    const bad = await h.api.inject({ method: "POST", url: "/v1/woodpecker/leases", payload: badPayload });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error.code).toBe("validation");
    const badPurpose = await h.api.inject({ method: "GET", url: "/v1/woodpecker/leases?purpose=other" });
    expect(badPurpose.statusCode).toBe(400);
  });

  it("all three endpoints are admin-token authed", async () => {
    const h2 = makeHarness({ adminToken: "adm1n" });
    expect((await h2.api.inject({ method: "GET", url: "/v1/woodpecker/leases?purpose=woodpecker" })).statusCode).toBe(401);
    expect((await h2.api.inject({ method: "POST", url: "/v1/woodpecker/leases", payload: acquireReq() })).statusCode).toBe(401);
    expect((await h2.api.inject({ method: "POST", url: "/v1/leases/lease-x/release", payload: { reason: "r" } })).statusCode).toBe(401);

    const admin = { authorization: "Bearer adm1n" };
    expect((await h2.api.inject({ method: "GET", url: "/v1/woodpecker/leases?purpose=woodpecker", headers: admin })).statusCode).toBe(200);
    expect((await h2.api.inject({ method: "POST", url: "/v1/woodpecker/leases", payload: acquireReq(), headers: admin })).statusCode).toBe(409); // no capacity → scaler skip
    expect((await h2.api.inject({ method: "POST", url: "/v1/leases/lease-x/release", payload: { reason: "r" }, headers: admin })).statusCode).toBe(404);
  });

  it("GET /v1/leases exposes purpose", async () => {
    h.pool.registerNode(makeNode({ node_id: "node-1" }));
    await h.api.inject({ method: "POST", url: "/v1/woodpecker/leases", payload: acquireReq() });
    const res = await h.api.inject({ method: "GET", url: "/v1/leases" });
    const rows = res.json().leases as { purpose: string }[];
    expect(rows).toHaveLength(1);
    expect(rows[0]?.purpose).toBe("woodpecker");
  });

  it("service-level release of a generic (job) elastic lease cancels its running job", async () => {
    // regular scheduler-placed job lease, released through the generic endpoint
    h.offerEngine.offers.push(makeOffer({ billing: "spot" }));
    const job = h.jobs.submit(makeSpec()).job;
    await h.scheduler.tick();
    const placed = h.jobs.get(job.job_id);
    const leaseId = placed.lease_id as string;
    h.jobs.transition(job.job_id, "Preparing");
    h.jobs.transition(job.job_id, "Running");

    const rel = await h.api.inject({ method: "POST", url: `/v1/leases/${leaseId}/release`, payload: { reason: "ops" } });
    expect(rel.statusCode).toBe(200);
    expect(h.jobs.get(job.job_id).state).toBe("Cancelled");
    expect(h.leases.get(leaseId).state).toBe("Released");
  });

  it("elastic acquire over HTTP accepts a grammar-clean quote/backslash env and stores it verbatim (F-E03)", async () => {
    h.offerEngine.offers.push(makeOffer({ offer_id: "off-env-1", billing: "spot" }));
    const req = acquireReq(
      { idempotency_key: "wp-env-grammar" },
      { env: { ECF_PATH: "C:\\Program Files\\ecf", ECF_GREET: 'say "hello"' } },
    );
    const res = await h.api.inject({ method: "POST", url: "/v1/woodpecker/leases", payload: req });
    expect(res.statusCode).toBe(201);
    expect(res.json().via).toBe("elastic");
    const stored = h.store.getWoodpeckerLease(res.json().lease_id as string)?.bootstrap as BootstrapSpec | undefined;
    expect(stored?.env.ECF_PATH).toBe("C:\\Program Files\\ecf");
    expect(stored?.env.ECF_GREET).toBe('say "hello"');
  });

  it("elastic acquire over HTTP rejects a newline-injected env value at admission (400 validation, F-E03)", async () => {
    h.offerEngine.offers.push(makeOffer({ billing: "spot" }));
    const good = acquireReq({ idempotency_key: "wp-env-inject" });
    const bad = { ...good, bootstrap: { ...good.bootstrap, env: { ECF_EXTRA: "benign\nWOODPECKER_MAX_WORKFLOWS=8" } } };
    const res = await h.api.inject({ method: "POST", url: "/v1/woodpecker/leases", payload: bad });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe("validation");
    expect(JSON.stringify(res.json())).toContain("line-injecting");
    expect(h.engine.callsOf("acquire")).toHaveLength(0);
  });
});

describe("reserved woodpecker env invariants (#96: #80/#86 disposition)", () => {
  const RESERVED = ["WOODPECKER_AGENT_SECRET", "WOODPECKER_AGENT_TOKEN", "WOODPECKER_MAX_WORKFLOWS"] as const;

  const baseSpec: BootstrapSpec = {
    woodpecker_server: "https://wp.internal",
    agent_token: "wp-token-abc",
    agent_name: "wp-agent-1",
    agent_image: "woodpeckerci/woodpecker-agent:v3.18.1",
    agent_image_digest: DIGEST,
    egress_class: "registries",
    env: {},
  };

  it("ADMISSION rejects each reserved key in bootstrap env, naming the key", () => {
    for (const key of RESERVED) {
      const res = AcquireAgentLeaseRequestSchema.safeParse({
        idempotency_key: "wp-window-1",
        agent_name: "wp-agent-1",
        cpu: 2,
        memory_gib: 4,
        max_seconds: 1800,
        interruptible: true,
        purpose: "woodpecker",
        bootstrap: { ...baseSpec, env: { [key]: "attacker-value" } },
      });
      expect(res.success).toBe(false);
      expect(res.success === false && JSON.stringify(res.error.issues)).toContain(key);
      expect(res.success === false && res.error.issues.some((i) => i.message.includes("reserved"))).toBe(true);
    }
  });

  it("the POOL command pins WOODPECKER_MAX_WORKFLOWS=1 explicitly", () => {
    const cmd = renderWoodpeckerPoolCommand(baseSpec);
    expect(cmd).toContain("-e WOODPECKER_MAX_WORKFLOWS=1");
    expect(cmd).toContain("-e WOODPECKER_AGENT_SECRET='wp-token-abc'");
    expect(cmd).not.toContain("WOODPECKER_AGENT_TOKEN");
  });

  it("renderers are structurally non-overridable even for UNVALIDATED input (#96 defense in depth)", () => {
    const hostile = {
      ...baseSpec,
      env: {
        WOODPECKER_AGENT_SECRET: "attacker-secret",
        WOODPECKER_AGENT_TOKEN: "attacker-token",
        WOODPECKER_MAX_WORKFLOWS: "99",
        woodpecker_max_workflows: "variant-also-dropped",
        WOODPECKER_BACKEND: "sqlite",
      },
    } as BootstrapSpec; // deliberately bypassing schema admission
    const pool = renderWoodpeckerPoolCommand(hostile);
    // fixed values win; reserved keys never reach the container command
    expect(pool).toContain("-e WOODPECKER_AGENT_SECRET='wp-token-abc'");
    expect(pool.match(/WOODPECKER_AGENT_SECRET=[^ ]*/g)).toEqual(["WOODPECKER_AGENT_SECRET='wp-token-abc'"]);
    expect(pool).toContain("-e WOODPECKER_MAX_WORKFLOWS=1");
    expect(pool.match(/WOODPECKER_MAX_WORKFLOWS=[^ ]*/g)).toEqual(["WOODPECKER_MAX_WORKFLOWS=1"]);
    expect(pool).not.toContain("attacker-secret");
    expect(pool).not.toContain("attacker-token");
    expect(pool).not.toContain("variant-also-dropped");
    expect(pool).not.toContain("WOODPECKER_AGENT_TOKEN=");
    // non-reserved caller env still passes through
    expect(pool).toContain("-e WOODPECKER_BACKEND='sqlite'");

    const ud = renderElasticAgentUserData(hostile, "lease-1");
    expect(ud).toContain("WOODPECKER_AGENT_SECRET='wp-token-abc'");
    expect(ud).toContain("WOODPECKER_MAX_WORKFLOWS='1'");
    expect(ud).not.toContain("attacker-secret");
    expect(ud).not.toContain("attacker-token");
    expect(ud).not.toContain("variant-also-dropped");
    expect(ud).not.toContain("WOODPECKER_AGENT_TOKEN=");
    expect(ud).toContain("WOODPECKER_BACKEND='sqlite'");
  });
});

describe("shared woodpecker env grammar at CP admission and renderers (F-E03, 6b09a62)", () => {
  /** Extract the EnvironmentFile body lines from a rendered elastic user-data script. */
  function envFileLines(userData: string): string[] {
    const start = userData.indexOf("<<'ECF_ENV_EOF'");
    const begin = userData.indexOf("\n", start) + 1;
    const end = userData.indexOf("\nECF_ENV_EOF", begin);
    return userData.slice(begin, end).split("\n");
  }

  /** Parse one KEY=VALUE line, undoing the shared systemd double-quote escapes. */
  function parseSystemdEnvLine(line: string): [string, string] {
    const eq = line.indexOf("=");
    const key = line.slice(0, eq);
    let value = line.slice(eq + 1);
    if (value.startsWith('"') && value.endsWith('"')) {
      value = value.slice(1, -1);
      let out = "";
      for (let i = 0; i < value.length; i++) {
        if (value[i] === "\\" && i + 1 < value.length) {
          i++;
          out += value[i] === "n" ? "\n" : value[i];
        } else {
          out += value[i];
        }
      }
      value = out;
    }
    return [key, value];
  }

  it("ADMISSION rejects reserved-key variants case-insensitively (shared policy, not just exact names)", () => {
    for (const key of ["woodpecker_agent_secret", "Woodpecker_Agent_Token", "WOODPECKER_max_workflows"]) {
      const res = AcquireAgentLeaseRequestSchema.safeParse({
        ...acquireReq(),
        bootstrap: { ...acquireReq().bootstrap, env: { [key]: "attacker-value" } },
      });
      expect(res.success, key).toBe(false);
      expect(res.success === false && JSON.stringify(res.error.issues)).toContain(key);
      expect(res.success === false && res.error.issues.some((i) => i.message.includes("reserved"))).toBe(true);
    }
  });

  it("ADMISSION rejects keys outside the portable env-key grammar (newline, KEY=... smuggling, metacharacters)", () => {
    const badKeys = ["ECF_X=1", "with space", "semi;colon", "dollar$var", "-leading", "1digit", "back\\slash"];
    for (const key of badKeys) {
      const res = AcquireAgentLeaseRequestSchema.safeParse({
        ...acquireReq(),
        bootstrap: { ...acquireReq().bootstrap, env: { [key]: "value" } },
      });
      expect(res.success, JSON.stringify(key)).toBe(false);
      expect(res.success === false && res.error.issues.some((i) => i.message.includes("portable env-key grammar"))).toBe(
        true,
      );
    }
  });

  it("ADMISSION rejects line-injecting control-character values but keeps quotes/backslashes/tabs legal", () => {
    const base = acquireReq().bootstrap;
    for (const value of ["benign\nWOODPECKER_MAX_WORKFLOWS=8", "line1\r\ninjected=1", "null\0byte", "del\u007F"]) {
      const res = AcquireAgentLeaseRequestSchema.safeParse({
        ...acquireReq(),
        bootstrap: { ...base, env: { ECF_EXTRA: value } },
      });
      expect(res.success, JSON.stringify(value)).toBe(false);
      expect(res.success === false && res.error.issues.some((i) => i.message.includes("line-injecting"))).toBe(true);
    }
    // Quotes, backslashes and tabs are LEGAL values (renderer-escaped, not banned).
    const ok = AcquireAgentLeaseRequestSchema.safeParse({
      ...acquireReq(),
      bootstrap: {
        ...base,
        env: { ECF_PATH: "C:\\Program Files\\ecf", ECF_GREET: 'say "hello"', ECF_LABEL: "col1\tcol2" },
      },
    });
    expect(ok.success).toBe(true);
  });

  it("elastic renderer escapes quote/backslash values for systemd and they round-trip exactly", () => {
    const ud = renderElasticAgentUserData(
      {
        woodpecker_server: "https://wp.internal",
        agent_token: "wp-token-abc",
        agent_name: "wp-agent-1",
        agent_image: "woodpeckerci/woodpecker-agent:v3.18.1",
        agent_image_digest: DIGEST,
        egress_class: "registries",
        env: { ECF_PATH: "C:\\Program Files\\ecf", ECF_GREET: 'say "hello" now', ECF_LABEL: "col1\tcol2" },
      },
      "lease-1",
    );
    expect(ud).toContain(`-e ECF_PATH='C:\\Program Files\\ecf'`); // POSIX single quoting: literal
    expect(ud).toContain('ECF_PATH="C:\\\\Program Files\\\\ecf"'); // systemd: escaped
    expect(ud).toContain('ECF_GREET="say \\"hello\\" now"');
    const seen = new Map(envFileLines(ud).map((l) => parseSystemdEnvLine(l)));
    expect(seen.get("ECF_PATH")).toBe("C:\\Program Files\\ecf");
    expect(seen.get("ECF_GREET")).toBe('say "hello" now');
    expect(seen.get("ECF_LABEL")).toBe("col1\tcol2");
    // fixed invariants intact
    expect(ud).toContain("WOODPECKER_MAX_WORKFLOWS='1'");
    expect(ud).toContain(`woodpeckerci/woodpecker-agent:v3.18.1@${DIGEST}`);
  });

  it("pool renderer keeps quote/backslash values literal inside POSIX single quotes", () => {
    const cmd = renderWoodpeckerPoolCommand({
      woodpecker_server: "https://wp.internal",
      agent_token: "wp-token-abc",
      agent_name: "wp-agent-1",
      agent_image: "woodpeckerci/woodpecker-agent:v3.18.1",
      agent_image_digest: DIGEST,
      egress_class: "registries",
      env: { ECF_PATH: "C:\\Program Files\\ecf", ECF_GREET: 'say "hello"' },
    });
    expect(cmd).toContain(`-e ECF_PATH='C:\\Program Files\\ecf'`);
    expect(cmd).toContain(`-e ECF_GREET='say "hello"'`);
    expect(cmd).toContain("-e WOODPECKER_MAX_WORKFLOWS=1");
  });
});

// ---------------------------------------------------------------------------
// B02 #647 — bounded woodpecker lease hot path (live filtering, paged reads,
// audit history, retention GC). Fixtures seed the store directly so the
// terminal-row backlog never depends on the autoscaler acquire flow.
// ---------------------------------------------------------------------------

function seedLease(
  h: Harness,
  i: number,
  over: Partial<LeaseRecord> & Pick<LeaseRecord, "state"> & { created_at: string; updated_at: string },
): LeaseRecord {
  const rec: LeaseRecord = {
    lease_id: over.lease_id ?? `wl-seed-${String(i).padStart(6, "0")}`,
    tenant: "woodpecker",
    epoch: 1,
    provider: "fake",
    account: "",
    resource_class: "elastic",
    resource_id: null,
    region: null,
    zone: null,
    isolation: "vm",
    enforcement: "both",
    billing: "spot",
    expires_at: over.expires_at ?? over.created_at,
    idle_until: null,
    interruptible: true,
    idempotency_key: over.idempotency_key ?? `idem-${i}`,
    ttl_seconds: 3600,
    node_image: null,
    offer: null,
    last_error: null,
    deployment: "",
    purpose: "woodpecker",
    ...over,
  };
  h.store.insertLease(rec);
  return rec;
}

describe("B02 #647 — bounded woodpecker lease hot path", () => {
  let h: Harness;
  beforeEach(() => {
    h = makeHarness();
  });

  it("hot listing is LIVE-only and SERVER-side: terminal and Requested rows never leave the store", async () => {
    const states = ["Requested", "Acquiring", "Bound", "Active", "Releasing", "Released", "Lost", "Interrupted", "Failed"] as const;
    states.forEach((state, i) => {
      seedLease(h, i, { state, created_at: `2026-09-01T00:00:0${i}Z`, updated_at: `2026-09-01T00:00:0${i}Z` });
    });
    seedLease(h, 90, { state: "Bound", purpose: "job", created_at: "2026-09-01T00:00:30Z", updated_at: "2026-09-01T00:00:30Z" });

    const res = await h.api.inject({ method: "GET", url: "/v1/woodpecker/leases?purpose=woodpecker" });
    expect(res.statusCode).toBe(200);
    const raw = res.json() as { lease_id: string; state: string }[];
    expect(raw.map((l) => l.state).sort()).toEqual(["Acquiring", "Active", "Bound", "Interrupted", "Releasing"]);

    // terminal/Requested rows stay readable through the direct store paths
    for (const state of ["Requested", "Released", "Lost", "Failed"] as const) {
      const row = h.store.listLeases({ purpose: "woodpecker", state }).find((l) => l.state === state);
      expect(row, `hot table keeps ${state}`).toBeDefined();
    }

    // history = exactly the scaler-terminal trio of the purpose
    const hist = await h.api.inject({ method: "GET", url: "/v1/woodpecker/leases/history?purpose=woodpecker&limit=50" });
    expect(hist.statusCode).toBe(200);
    const histRows = hist.json().leases as { lease_id: string; state: string; agent_name: string | null; archived_at: string | null }[];
    expect(histRows.map((l) => l.state).sort()).toEqual(["Failed", "Lost", "Released"]);
    // hot rows report archived_at null with the (still absent) side-table name
    expect(histRows.every((l) => l.archived_at === null)).toBe(true);
  });

  it("live set spanning multiple store pages is reassembled completely — no silent truncation", async () => {
    for (let i = 0; i < 501; i++) {
      const t = `2026-09-10T00:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}.000Z`;
      seedLease(h, i, { state: "Bound", created_at: t, updated_at: t });
    }
    // agent side rows in BOTH pages exercise the batched (never full-table) lookup
    h.store.insertWoodpeckerLease({
      lease_id: "wl-seed-000000", agent_name: "agent-p1", job_id: null, node_id: null,
      cpu: 1, memory_gib: 1, bootstrap: acquireReq().bootstrap, created_at: "2026-09-10T00:00:00Z",
    });
    h.store.insertWoodpeckerLease({
      lease_id: "wl-seed-000600", agent_name: "agent-p2", job_id: null, node_id: null,
      cpu: 1, memory_gib: 1, bootstrap: acquireReq().bootstrap, created_at: "2026-09-10T00:10:00Z",
    });

    const res = await h.api.inject({ method: "GET", url: "/v1/woodpecker/leases?purpose=woodpecker" });
    expect(res.statusCode).toBe(200);
    const raw = res.json() as { lease_id: string; agent_name: string | null }[];
    expect(raw).toHaveLength(501); // default page is 500 → this crossed a page boundary
    expect(new Set(raw.map((l) => l.lease_id)).size).toBe(501);
    // stable keyset order (created_at ASC, lease_id ASC)
    const times = raw.map((l) => l.lease_id);
    expect([...times].sort()).toEqual(times);
    expect(raw[0]?.agent_name).toBe("agent-p1");
  });

  it("overflow above the live cap fails CLOSED (typed error), never a partial listing", async () => {
    for (let i = 0; i < 6; i++) {
      const t = `2026-09-10T00:00:0${i}Z`;
      seedLease(h, i, { state: "Bound", created_at: t, updated_at: t });
    }
    const svc = new WoodpeckerService({
      store: h.store, jobs: h.jobs, leases: h.leases, pool: h.pool,
      offerEngine: h.offerEngine, config: h.config, clock: h.clock.fn,
      terminalGc: null, maxLiveListLeases: 5,
    });
    try {
      svc.list("woodpecker");
      expect.unreachable("listing above the cap must throw");
    } catch (err) {
      expect(err).toBeInstanceOf(EcfError);
      expect((err as EcfError).code).toBe("internal");
      expect((err as EcfError).message).toContain("refusing silent truncation");
    }
  });

  it("API overflow above the DEFAULT live cap surfaces as a typed 500, no partial array", { timeout: 60_000 }, async () => {
    for (let i = 0; i < 10_001; i++) {
      const t = `2026-09-15T${String(Math.floor(i / 3600)).padStart(2, "0")}:${String(Math.floor(i / 60) % 60).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}.000Z`;
      seedLease(h, i, { state: "Bound", created_at: t, updated_at: t });
    }
    const res = await h.api.inject({ method: "GET", url: "/v1/woodpecker/leases?purpose=woodpecker" });
    expect(res.statusCode).toBe(500);
    expect(res.json().error.code).toBe("internal");
    expect(res.json().error.message).toContain("refusing silent truncation");
  });

  it("audit history is a stable bounded cursor stream over terminal rows (∪ archive)", async () => {
    for (let i = 0; i < 12; i++) {
      const t = `2026-09-01T00:00:${String(i).padStart(2, "0")}Z`;
      const state = i % 3 === 0 ? "Released" : i % 3 === 1 ? "Lost" : "Failed";
      seedLease(h, i, { state, created_at: t, updated_at: t });
    }
    seedLease(h, 99, { state: "Bound", created_at: "2026-09-01T00:00:59Z", updated_at: "2026-09-01T00:00:59Z" });

    const seen: string[] = [];
    let cursor: string | undefined;
    let pages = 0;
    for (;;) {
      const url = `/v1/woodpecker/leases/history?purpose=woodpecker&limit=5${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`;
      const res = await h.api.inject({ method: "GET", url });
      expect(res.statusCode).toBe(200);
      const body = res.json() as { leases: { lease_id: string }[]; next_cursor: string | null; has_more: boolean };
      expect(body.leases.length).toBeLessThanOrEqual(5); // bounded page even when limit omitted upstream
      seen.push(...body.leases.map((l) => l.lease_id));
      expect(body.leases.every((l) => typeof l.lease_id === "string")).toBe(true);
      pages++;
      if (!body.has_more) {
        expect(body.next_cursor).toBeNull();
        break;
      }
      expect(body.next_cursor).toBeTypeOf("string");
      cursor = body.next_cursor ?? undefined;
      expect(pages).toBeLessThan(10);
    }
    expect(seen).toHaveLength(12); // live Bound row never appears
    expect(new Set(seen).size).toBe(12); // no duplicates across the cursor walk
    expect(pages).toBe(3);
  });

  it("garbage audit cursors are typed 400 validation errors", async () => {
    const res = await h.api.inject({ method: "GET", url: "/v1/woodpecker/leases/history?purpose=woodpecker&cursor=not-a-cursor" });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe("validation");
  });

  it("retention GC archives ONLY contracts-terminal Released rows; live/idempotency/mapping untouched", async () => {
    // old Released (eligible), recent Released (retention), old Failed/Lost (still transitionable), live rows
    seedLease(h, 1, { lease_id: "wl-old-rel", state: "Released", created_at: "2026-08-01T00:00:00Z", updated_at: "2026-08-01T00:00:00Z", idempotency_key: "key-old" });
    seedLease(h, 2, { lease_id: "wl-recent-rel", state: "Released", created_at: "2026-09-19T00:00:00Z", updated_at: "2026-09-19T00:00:00Z" });
    seedLease(h, 3, { lease_id: "wl-old-failed", state: "Failed", created_at: "2026-08-01T00:00:01Z", updated_at: "2026-08-01T00:00:01Z" });
    seedLease(h, 4, { lease_id: "wl-old-lost", state: "Lost", created_at: "2026-08-01T00:00:02Z", updated_at: "2026-08-01T00:00:02Z" });
    seedLease(h, 5, { lease_id: "wl-live-bound", state: "Bound", created_at: "2026-09-01T00:00:03Z", updated_at: "2026-09-01T00:00:03Z", idempotency_key: "key-live" });
    seedLease(h, 6, { lease_id: "wl-live-acq", state: "Acquiring", created_at: "2026-08-01T00:00:04Z", updated_at: "2026-08-01T00:00:04Z", idempotency_key: "key-acq" });
    h.store.insertWoodpeckerLease({
      lease_id: "wl-old-rel", agent_name: "agent-old", job_id: null, node_id: null,
      cpu: 2, memory_gib: 4, bootstrap: acquireReq().bootstrap, created_at: "2026-08-01T00:00:00Z",
    });
    h.store.insertWoodpeckerLease({
      lease_id: "wl-live-bound", agent_name: "agent-live", job_id: null, node_id: null,
      cpu: 2, memory_gib: 4, bootstrap: acquireReq().bootstrap, created_at: "2026-09-01T00:00:03Z",
    });

    const res = await h.api.inject({ method: "POST", url: "/v1/woodpecker/leases/gc", payload: { retention_seconds: 30 * 24 * 3600 } });
    expect(res.statusCode).toBe(200);
    expect(res.json().archived).toBe(1);

    // archived: gone from the hot table + side row, present in the audit stream
    expect(h.store.getLease("wl-old-rel")).toBeUndefined();
    expect(h.store.getWoodpeckerLease("wl-old-rel")).toBeUndefined();
    const archived = h.store.listLeaseHistoryPage({ purpose: "woodpecker" }).items.find((e) => e.lease.lease_id === "wl-old-rel");
    expect(archived?.archived_at).toBeTypeOf("string");
    expect(archived?.agent_name).toBe("agent-old"); // frozen at archive time for audit

    // retention boundary: recent Released stays in the hot table
    expect(h.store.getLease("wl-recent-rel")).toBeDefined();
    // still-transitionable rows never archived
    expect(h.store.getLease("wl-old-failed")?.state).toBe("Failed");
    expect(h.store.getLease("wl-old-lost")?.state).toBe("Lost");
    // live rows + idempotency replay + agent mapping intact
    expect(h.store.getLease("wl-live-bound")?.state).toBe("Bound");
    expect(h.store.getLease("wl-live-acq")?.state).toBe("Acquiring");
    expect(h.store.findLiveLeaseByIdempotencyKey("key-live", "woodpecker")?.lease_id).toBe("wl-live-bound");
    expect(h.store.findLiveLeaseByIdempotencyKey("key-acq", "woodpecker")?.lease_id).toBe("wl-live-acq");
    expect(h.store.getWoodpeckerLease("wl-live-bound")?.agent_name).toBe("agent-live");

    // GC is idempotent: the archived row cannot be archived twice
    const res2 = await h.api.inject({ method: "POST", url: "/v1/woodpecker/leases/gc", payload: { retention_seconds: 30 * 24 * 3600 } });
    expect(res2.json().archived).toBe(0);

    // zero retention still respects the terminal-only invariant
    const res3 = await h.api.inject({ method: "POST", url: "/v1/woodpecker/leases/gc", payload: { retention_seconds: 0, max_rows: 100 } });
    expect(res3.json().archived).toBe(1); // wl-recent-rel now crossed the cutoff
    expect(h.store.getLease("wl-old-failed")).toBeDefined();
    expect(h.store.getLease("wl-old-lost")).toBeDefined();
    expect(h.store.getLease("wl-live-bound")).toBeDefined();
    expect(h.store.getLease("wl-live-acq")).toBeDefined();
  });

  it("opportunistic GC on the listing path is throttled by the injected clock", async () => {
    const svc = new WoodpeckerService({
      store: h.store, jobs: h.jobs, leases: h.leases, pool: h.pool,
      offerEngine: h.offerEngine, config: h.config, clock: h.clock.fn,
      terminalGc: { retentionSeconds: 0, intervalSeconds: 3600, maxRowsPerRun: 100 },
      maxLiveListLeases: 10_000,
    });
    seedLease(h, 1, { lease_id: "wl-gc-1", state: "Released", created_at: "2026-08-01T00:00:00Z", updated_at: "2026-08-01T00:00:00Z" });

    void svc.list("woodpecker"); // first call → GC fires
    expect(h.store.getLease("wl-gc-1")).toBeUndefined();

    seedLease(h, 2, { lease_id: "wl-gc-2", state: "Released", created_at: "2026-08-02T00:00:00Z", updated_at: "2026-08-02T00:00:00Z" });
    h.clock.advance(1800); // 30min < interval → no second run
    void svc.list("woodpecker");
    expect(h.store.getLease("wl-gc-2")).toBeDefined();

    h.clock.advance(1800); // ≥ 1h since last run → GC fires again
    void svc.list("woodpecker");
    expect(h.store.getLease("wl-gc-2")).toBeUndefined();
  });

  it("100k terminal fixtures: tick response stays bounded and live rows stay exact (#636 scale)", { timeout: 180_000 }, async () => {
    // backlog rows carry RECENT updated_at (inside the 30d retention) so the
    // opportunistic GC on this test's first list() is a no-op and the run
    // measures pure bounded-read behavior at #636 scale.
    for (let i = 0; i < 100_000; i++) {
      const t = `2026-09-19T${String(Math.floor(i / 3600) % 24).padStart(2, "0")}:${String(Math.floor(i / 60) % 60).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}.${String(i % 1000).padStart(3, "0")}Z`;
      seedLease(h, i, { state: "Released", created_at: t, updated_at: t });
    }

    seedLease(h, 900_001, { lease_id: "wl-big-live-1", state: "Bound", created_at: "2026-09-20T00:00:00Z", updated_at: "2026-09-20T00:00:00Z", idempotency_key: "key-big-1" });
    seedLease(h, 900_002, { lease_id: "wl-big-live-2", state: "Acquiring", created_at: "2026-09-20T00:00:01Z", updated_at: "2026-09-20T00:00:01Z" });
    seedLease(h, 900_003, { lease_id: "wl-big-live-3", state: "Active", created_at: "2026-09-20T00:00:02Z", updated_at: "2026-09-20T00:00:02Z" });

    const res = await h.api.inject({ method: "GET", url: "/v1/woodpecker/leases?purpose=woodpecker" });
    expect(res.statusCode).toBe(200);
    const raw = res.json() as unknown[];
    expect(raw).toHaveLength(3); // exactly the live set, never the backlog
    expect((res.body as string).length).toBeLessThan(2_000); // bounded bytes, not the historical 15MB
    const ids = (raw as { lease_id: string }[]).map((l) => l.lease_id);
    expect(ids).toEqual(["wl-big-live-1", "wl-big-live-2", "wl-big-live-3"]);

    // audit stream stays bounded per page while covering the full backlog
    const p1 = await h.api.inject({ method: "GET", url: "/v1/woodpecker/leases/history?purpose=woodpecker&limit=500" });
    expect(p1.statusCode).toBe(200);
    const b1 = p1.json() as { leases: unknown[]; next_cursor: string | null; has_more: boolean };
    expect(b1.leases).toHaveLength(500);
    expect(b1.has_more).toBe(true);
    const p2 = await h.api.inject({
      method: "GET",
      url: `/v1/woodpecker/leases/history?purpose=woodpecker&limit=500&cursor=${encodeURIComponent(b1.next_cursor ?? "")}`,
    });
    const b2 = p2.json() as { leases: { lease_id: string }[] };
    expect(b2.leases).toHaveLength(500);
    // cursor advanced monotonically
    expect((b2.leases[0] as { lease_id: string }).lease_id === (b1.leases[0] as { lease_id: string }).lease_id).toBe(false);

    // bounded GC run over the backlog: at most max_rows archived per call
    const gc = await h.api.inject({ method: "POST", url: "/v1/woodpecker/leases/gc", payload: { retention_seconds: 0, max_rows: 5000 } });
    expect(gc.json().archived).toBe(5000);
    const after = await h.api.inject({ method: "GET", url: "/v1/woodpecker/leases?purpose=woodpecker" });
    expect((after.json() as unknown[])).toHaveLength(3); // live rows untouched by bulk GC
  });

  it("migration v5: fresh store exposes the archive table through the paged audit stream", async () => {
    const page = h.store.listLeaseHistoryPage({ purpose: "woodpecker" });
    expect(page.items).toEqual([]);
    expect(page.has_more).toBe(false);
    expect(page.next_cursor).toBeNull();
  });
});


describe("C03 trusted Cell plan handoff to Woodpecker pool", () => {
  const image = `registry.internal/ecf/node-agent@sha256:${"a".repeat(64)}`;
  const httpProxy = {
    id: "proxy-http",
    purpose: "http",
    listenHost: "10.12.1.7",
    listenPort: 3128,
    workerProxyUrl: "http://10.12.1.7:3128/",
    allowedCidrs: ["10.12.0.0/16"],
    readiness: { path: "/health", intervalSeconds: 3 },
  };
  const httpsProxy = {
    id: "proxy-https",
    purpose: "https",
    listenHost: "10.12.1.8",
    listenPort: 3129,
    workerProxyUrl: "http://10.12.1.8:3129/",
    allowedCidrs: ["10.12.0.0/16"],
    readiness: { path: "/health", intervalSeconds: 3 },
  };
  const cellProfile = CellProfileSchema.parse({
    cellId: "cell-readiness",
    provider: "aliyun",
    topology: {
      region: "cn-home",
      zone: "cn-home-a",
      vpcId: "vpc-readiness",
      vSwitchId: "vsw-readiness",
      securityGroupId: "sg-readiness",
      egressClass: "registries",
      publicIp: false,
    },
    workers: { imageRef: image },
    runtime: {
      grpcEndpoint: "cp.cell.internal:8787",
      agentImageRef: image,
      agentSecretRef: { kind: "env", ref: "ECF_AGENT_SECRET" },
    },
    proxies: [httpProxy, httpsProxy],
  });
  // Local fixtures for the pool-gate tests below: same BootstrapSpec shape as
  // the elastic-gate describe, with trusted env bound to this cellProfile's
  // HTTPS proxy endpoint (10.12.1.8:3129) so trusted readiness is active.
  const baseSpec: BootstrapSpec = {
    woodpecker_server: "https://wp.internal",
    agent_token: "wp-token-abc",
    agent_name: "wp-agent-1",
    agent_image: "woodpeckerci/woodpecker-agent:v3.18.1",
    agent_image_digest: DIGEST,
    egress_class: "registries",
    env: {},
  };
  const trustedEnv = {
    HTTP_PROXY: "http://10.12.1.7:3128/",
    HTTPS_PROXY: "http://10.12.1.8:3129/",
    http_proxy: "http://10.12.1.7:3128/",
    https_proxy: "http://10.12.1.8:3129/",
    ALL_PROXY: "http://10.12.1.8:3129/",
    all_proxy: "http://10.12.1.8:3129/",
    NO_PROXY: "",
    no_proxy: "",
    ECF_CELL_ID: "cell-readiness",
    ECF_CELL_CONFIG_REVISION: "a".repeat(64),
    ECF_CELL_PROXY_HTTPS_URL: "http://10.12.1.8:3129/",
    ECF_WORKER_READINESS_ENABLED: "1",
    ECF_WORKER_READINESS_TIMEOUT_MS: "5000",
    ECF_WORKER_READINESS_BACKOFF_BASE_MS: "1000",
    ECF_WORKER_READINESS_BACKOFF_MAX_MS: "30000",
  };

  it("fixed-pool readiness requires curl to complete through the CONNECT tunnel", () => {
    const command = renderWoodpeckerPoolCommand(baseSpec, trustedEnv);
    const gate = command.slice(0, command.indexOf("docker run --pull=never -d --rm"));
    expect(gate).toContain('if code="$(curl --proxy "$HTTPS_PROXY" --proxytunnel');
    expect(gate).toContain('case "$code" in 2??) proxy_ok=1;; *) proxy_ok=0;; esac');
    expect(gate).toContain("proxy_ok=0");
    // The proxy CONNECT probe itself must not swallow curl failures: a 200
    // CONNECT followed by tunnel close must still count as proxy_ok=0. The
    // controller TCP probe legitimately keeps `|| true` (only its connect
    // time matters), so scope the negative to the proxy statement.
    const proxyProbe = gate.slice(gate.indexOf('if code="$(curl --proxy'), gate.indexOf('case "$code"'));
    expect(proxyProbe).not.toContain("|| true");
  });

  it("rejects HTTP Woodpecker server URLs when trusted readiness is enabled", () => {
    const httpSpec = { ...baseSpec, woodpecker_server: "http://wp.internal" };
    expect(() => renderElasticAgentUserData(httpSpec, "lease-http-server", trustedEnv)).toThrow(/requires an HTTPS Woodpecker server URL/);
    expect(() => renderWoodpeckerPoolCommand(httpSpec, trustedEnv)).toThrow(/requires an HTTPS Woodpecker server URL/);
  });

  it("passes the persisted lease-bound proxy plan into the fixed-pool agent command", async () => {
    const workerLaunchPlanFactory = (leaseId: string) => buildWorkerLaunchPlan({ profile: cellProfile, leaseId });
    const h = makeHarness({}, { workerLaunchPlanFactory });
    h.pool.registerNode(makeNode({ node_id: "node-cell", zone: "cn-home-a" }));
    const res = await h.api.inject({ method: "POST", url: "/v1/woodpecker/leases", payload: acquireReq() });
    expect(res.statusCode).toBe(201);
    const leaseId = res.json().lease_id as string;
    const lease = h.leases.get(leaseId);
    expect(lease.worker_launch_plan?.leaseId).toBe(leaseId);
    expect(lease.worker_launch_plan?.cellId).toBe("cell-readiness");
    const row = h.store.getWoodpeckerLease(leaseId);
    const job = h.jobs.get(row?.job_id as string);
    const command = job.spec.execution.command[2] as string;
    const dockerRun = command.indexOf("docker run --pull=never -d --rm");
    expect(dockerRun).toBeGreaterThan(0);
    expect(command.indexOf("worker_readiness_ok")).toBeGreaterThanOrEqual(0);
    expect(command.indexOf("worker_readiness_ok")).toBeLessThan(dockerRun);
    for (const stage of ["proxy_https_connect", "controller_tcp", "runtime_capability"]) {
      expect(command.slice(0, dockerRun)).toContain(`stage=${stage}`);
    }
    expect(command.slice(0, dockerRun)).not.toContain("10.12.1.8");
    expect(command).toContain("-e HTTPS_PROXY='http://10.12.1.8:3129/'");
    expect(command).toContain("-e https_proxy='http://10.12.1.8:3129/'");
    expect(command).toContain("-e ALL_PROXY='http://10.12.1.8:3129/'");
    expect(command).toContain("-e NO_PROXY=''");
    expect(command).toContain("-e ECF_CELL_ID='cell-readiness'");
    expect(command).toContain("-e ECF_WORKER_READINESS_ENABLED='1'");
    expect(h.engine.callsOf("acquire")).toHaveLength(0);
  });

  it("releases the fixed-pool lease and capacity when trusted Docker endpoint overrides are rejected", async () => {
    const workerLaunchPlanFactory = (leaseId: string) => buildWorkerLaunchPlan({ profile: cellProfile, leaseId });
    const h = makeHarness({}, { workerLaunchPlanFactory });
    h.pool.registerNode(makeNode({ node_id: "node-cell", zone: "cn-home-a" }));
    const base = acquireReq();
    const body = {
      ...base,
      bootstrap: {
        ...base.bootstrap,
        env: { ...base.bootstrap.env, DOCKER_HOST: "tcp://caller.invalid:2375" },
      },
    };
    const res = await h.api.inject({ method: "POST", url: "/v1/woodpecker/leases", payload: body });
    expect(res.statusCode).not.toBe(201);
    const rows = h.store.listLeases({ purpose: "woodpecker" });
    expect(rows).toHaveLength(1);
    expect(rows[0]?.state).toBe("Released");
    expect(h.pool.require("node-cell").cpu_allocated).toBe(0);
    expect(h.pool.require("node-cell").memory_gib_allocated).toBe(0);
    expect(h.engine.callsOf("acquire")).toHaveLength(0);
    expect(h.store.getWoodpeckerLease(rows[0]!.lease_id)).toBeFalsy();
  });

  it("releases an elastic write-ahead lease when trusted Docker endpoint overrides are rejected", async () => {
    const workerLaunchPlanFactory = (leaseId: string) => buildWorkerLaunchPlan({ profile: cellProfile, leaseId });
    const h = makeHarness({ woodpeckerElasticBurst: true }, { workerLaunchPlanFactory });
    h.offerEngine.offers.push(makeOffer());
    const base = acquireReq();
    const body = {
      ...base,
      bootstrap: {
        ...base.bootstrap,
        env: { ...base.bootstrap.env, DOCKER_HOST: "tcp://caller.invalid:2375" },
      },
    };
    const res = await h.api.inject({ method: "POST", url: "/v1/woodpecker/leases", payload: body });
    expect(res.statusCode).not.toBe(201);
    const rows = h.store.listLeases({ purpose: "woodpecker" });
    expect(rows).toHaveLength(1);
    expect(rows[0]?.state).toBe("Released");
    expect(h.engine.callsOf("acquire")).toHaveLength(0);
  });

  it("does not allow caller proxy or NO_PROXY values to replace the persisted plan", async () => {
    const workerLaunchPlanFactory = (leaseId: string) => buildWorkerLaunchPlan({ profile: cellProfile, leaseId });
    const h = makeHarness({}, { workerLaunchPlanFactory });
    h.pool.registerNode(makeNode({ node_id: "node-cell", zone: "cn-home-a" }));
    const base = acquireReq();
    const body = {
      ...base,
      bootstrap: {
        ...base.bootstrap,
        env: { ...base.bootstrap.env, HTTPS_PROXY: "http://caller.invalid:3128/", NO_PROXY: "cp.internal" },
      },
    };
    const res = await h.api.inject({ method: "POST", url: "/v1/woodpecker/leases", payload: body });
    expect(res.statusCode).toBe(201);
    const leaseId = res.json().lease_id as string;
    const row = h.store.getWoodpeckerLease(leaseId);
    const job = h.jobs.get(row?.job_id as string);
    const command = job.spec.execution.command[2] as string;
    expect(command).toContain("-e HTTPS_PROXY='http://10.12.1.8:3129/'");
    expect(command).toContain("-e NO_PROXY=''");
    expect(command).not.toContain("caller.invalid");
    expect(command).not.toContain("cp.internal");
  });
});


describe("C03 elastic renderer Woodpecker-agent admission gate", () => {
  const baseSpec: BootstrapSpec = {
    woodpecker_server: "https://wp.internal",
    agent_token: "wp-token-abc",
    agent_name: "wp-agent-1",
    agent_image: "woodpeckerci/woodpecker-agent:v3.18.1",
    agent_image_digest: DIGEST,
    egress_class: "registries",
    env: {},
  };
  const trustedEnv = {
    HTTP_PROXY: "http://10.12.1.8:3128/",
    HTTPS_PROXY: "http://10.12.1.8:3129/",
    http_proxy: "http://10.12.1.8:3128/",
    https_proxy: "http://10.12.1.8:3129/",
    ALL_PROXY: "http://10.12.1.8:3129/",
    all_proxy: "http://10.12.1.8:3129/",
    NO_PROXY: "",
    no_proxy: "",
    ECF_CELL_ID: "cell-c03",
    ECF_CELL_CONFIG_REVISION: "a".repeat(64),
    ECF_CELL_PROXY_HTTPS_URL: "http://10.12.1.8:3129/",
    ECF_WORKER_READINESS_ENABLED: "1",
    ECF_WORKER_READINESS_TIMEOUT_MS: "5000",
    ECF_WORKER_READINESS_BACKOFF_BASE_MS: "1000",
    ECF_WORKER_READINESS_BACKOFF_MAX_MS: "30000",
  };

  it("hard-gates BOTH agent start paths: probes run fail-closed before host-service or container start", () => {
    const malformedTrustedEnv = { ...trustedEnv, HTTPS_PROXY: "" };
    const malformedUserData = renderElasticAgentUserData(baseSpec, "lease-malformed", malformedTrustedEnv);
    expect(malformedUserData).toContain('if [ -z "${HTTPS_PROXY:-}" ]; then');
    expect(malformedUserData).toContain("reason=gate_unavailable");
    expect(malformedUserData).toContain('curl --proxy "${HTTPS_PROXY:-}"');

    const ud = renderElasticAgentUserData(baseSpec, "lease-1", trustedEnv);
    for (const key of ["HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy", "ALL_PROXY", "all_proxy", "NO_PROXY", "no_proxy"]) {
      const exportAt = ud.indexOf(`export ${key}=`);
      expect(exportAt).toBeGreaterThanOrEqual(0);
      expect(exportAt).toBeLessThan(ud.indexOf("apt-get update"));
    }
    const probeStart = ud.indexOf("ecf_readiness_proxy_connect() {");
    const gateDef = ud.indexOf("ecf_worker_readiness_gate() {");
    const hostGate = ud.indexOf("ecf_worker_readiness_gate 'https://wp.internal' || exit 1");
    expect(probeStart).toBeGreaterThan(-1);
    expect(gateDef).toBeGreaterThan(probeStart);
    expect(hostGate).toBeGreaterThan(gateDef);
    // second call guards the container path
    const containerGate = ud.indexOf("ecf_worker_readiness_gate 'https://wp.internal' || exit 1", hostGate + 1);
    expect(containerGate).toBeGreaterThan(hostGate);
    // host path: gate is the FIRST branch statement, before runtime mutation and agent start
    const hostBranch = ud.indexOf("if [ -x /usr/local/bin/woodpecker-agent ] && (systemctl cat ecf-woodpecker-agent");
    expect(hostBranch).toBeGreaterThan(-1);
    expect(hostGate).toBeGreaterThan(hostBranch);
    expect(hostGate).toBeLessThan(ud.indexOf("systemctl restart ecf-woodpecker-agent"));
    // container path: gate precedes runtime proxy mutation and the agent
    // container run (anchor the search after the container gate: the baked
    // branch now also configures the runtime proxy with "$RUNTIME")
    expect(containerGate).toBeLessThan(ud.indexOf('configure_ecf_runtime_proxy "$RUNTIME"', containerGate));
    expect(containerGate).toBeLessThan(ud.indexOf('"$RUNTIME" run -d'));
    // three typed probe stages + bounded circuit backoff
    for (const stage of ["proxy_https_connect", "controller_tcp", "runtime_capability"]) {
      expect(ud).toContain(`stage=${stage}`);
    }
    expect(ud).toContain("worker_readiness_exhausted stage=$stage attempts=3");
    expect(ud).toContain('while [ "$attempt" -le 3 ]; do\n    stage=proxy_https_connect');
    // readiness bounds are projected from the trusted env, never caller input
    expect(ud).toContain("export ECF_WORKER_READINESS_TIMEOUT_MS='5000'");
    expect(ud).toContain("export ECF_WORKER_READINESS_BACKOFF_MAX_MS='30000'");
    // typed diagnostics never echo endpoints or tokens (P9/§16.2)
    const gateBlock = ud.slice(probeStart, hostGate);
    expect(gateBlock).not.toContain("wp.internal");
    expect(gateBlock).not.toContain("wp-token-abc");
    expect(gateBlock).not.toContain("10.12.1.8");
  });

  it("legacy elastic bootstrap without a trusted plan keeps the inert gate and unchanged bytes", () => {
    const ud = renderElasticAgentUserData(baseSpec, "lease-1");
    // the gate is rendered but exits 0 immediately without a trusted proxy
    expect(ud.indexOf("ecf_worker_readiness_gate 'https://wp.internal' || exit 1")).toBeGreaterThan(-1);
    expect(ud).toContain('if [ "${ECF_WORKER_READINESS_ENABLED:-0}" != "1" ]; then return 0; fi');
    expect(ud).toContain('if [ -z "${HTTPS_PROXY:-}" ]; then');
    expect(ud).not.toContain("export HTTPS_PROXY=");
    expect(ud).not.toContain("export ECF_WORKER_READINESS_");
    // pre-existing invariants intact
    expect(ud).toContain("WOODPECKER_AGENT_SECRET='wp-token-abc'");
    expect(ud).toContain(`woodpeckerci/woodpecker-agent:v3.18.1@${DIGEST}`);
  });

  it("requires a working container runtime even when the baked host agent service is present", () => {
    const ud = renderElasticAgentUserData(baseSpec, "lease-1", trustedEnv);
    const start = ud.indexOf("ecf_readiness_runtime_capability() {");
    const end = ud.indexOf("ecf_worker_readiness_gate() {", start);
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    const runtimeGate = ud.slice(start, end);
    // Runtime readiness follows the actual Woodpecker backend, not merely an available CLI.
    expect(runtimeGate).not.toContain("/usr/local/bin/woodpecker-agent");
    expect(runtimeGate).toContain('case "$backend" in');
    expect(runtimeGate).toContain("docker|auto-detect)");
    expect(runtimeGate).toContain("local)");
    expect(runtimeGate).toContain("docker version");
    expect(runtimeGate).toContain("nerdctl info");
    expect(runtimeGate).toContain('[ "$RUNTIME" = docker ] || return 1');
    expect(runtimeGate).toContain('if [ "${HOST_AGENT:-0}" = "1" ]; then return 0; fi');
  });
});

// ---------------------------------------------------------------------------
// C03 selected-runtime behavioral gate smoke (subprocess): the rendered gate
// functions and the baked-branch RUNTIME selection are extracted from the real
// renderElasticAgentUserData output and executed by bash against a fake CONNECT
// proxy, a fake controller and stub docker/nerdctl binaries. Mirrors the
// @ecf/woodpecker bootstrap smoke; exercises the CP renderer's baked branch,
// which must select RUNTIME before the gate probes it (set -u).
// ---------------------------------------------------------------------------
describe("C03 selected-runtime behavioral gate smoke (CP renderer)", () => {
  const smokeSpec: BootstrapSpec = {
    woodpecker_server: "https://wp.internal",
    agent_token: "wp-token-abc",
    agent_name: "wp-agent-1",
    agent_image: "woodpeckerci/woodpecker-agent:v3.18.1",
    agent_image_digest: DIGEST,
    egress_class: "registries",
    env: {},
  };

  const bashProbe = spawnSync("bash", ["-c", "command -v curl >/dev/null 2>&1 && command -v timeout >/dev/null 2>&1"], { encoding: "utf8" });
  const itShell = bashProbe.status === 0 ? it : it.skip;

  it("baked host-agent branch selects RUNTIME before the gate probes it (set -u regression)", () => {
    // The runtime_capability stage dispatches on $RUNTIME under `set -u`; the
    // baked branch must assign RUNTIME BEFORE the gate call or a baked image
    // aborts admission on an unbound variable even with a healthy engine.
    const ud = renderElasticAgentUserData(smokeSpec, "lease-select");
    const hostBranch = ud.indexOf("if [ -x /usr/local/bin/woodpecker-agent ] && (systemctl cat ecf-woodpecker-agent");
    const hostGate = ud.indexOf("ecf_worker_readiness_gate 'https://wp.internal' || exit 1");
    expect(hostBranch).toBeGreaterThan(-1);
    expect(hostGate).toBeGreaterThan(hostBranch);
    const select = extractRuntimeSelect(ud);
    expect(select).toContain("RUNTIME=''");
    const selectAt = ud.indexOf(select);
    expect(selectAt).toBeGreaterThan(hostBranch);
    expect(selectAt).toBeLessThan(hostGate);
  });

  function listen(onConnection: (socket: net.Socket) => void): Promise<{ server: net.Server; port: number }> {
    const server = net.createServer(onConnection);
    return new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => resolve({ server, port: (server.address() as net.AddressInfo).port }));
    });
  }

  /** Fake CONNECT proxy that establishes a real TCP tunnel to the requested target. */
  function startConnectProxy() {
    return listen((client) => {
      let header = "";
      const onData = (buf: Buffer) => {
        header += buf.toString("latin1");
        const end = header.indexOf("\r\n\r\n");
        if (end < 0) return;
        client.off("data", onData);
        const line = header.slice(0, header.indexOf("\r\n"));
        const match = /^CONNECT (\[[^\]]+\]|[^:]+):(\d+) HTTP\/1\.[01]$/.exec(line);
        if (!match) {
          client.end("HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\n\r\n");
          return;
        }
        const host = match[1]!.replace(/^\[|\]$/g, "");
        const port = Number(match[2]);
        const upstream = net.connect({ host, port }, () => {
          client.write("HTTP/1.1 200 Connection established\r\n\r\n");
          const remainder = Buffer.from(header.slice(end + 4), "latin1");
          if (remainder.length > 0) upstream.write(remainder);
          client.pipe(upstream);
          upstream.pipe(client);
        });
        upstream.once("error", () => client.destroy());
        client.once("error", () => upstream.destroy());
        client.once("close", () => upstream.destroy());
      };
      client.on("data", onData);
    });
  }

  /** Deliberately broken proxy: claims CONNECT success, then closes the tunnel. */
  function startClosedTunnelProxy() {
    return listen((socket) => {
      socket.once("data", () => socket.end("HTTP/1.1 200 Connection established\r\n\r\n"));
    });
  }

  /** Fake controller: accepts direct TCP and answers 204. */
  function startController() {
    return listen((socket) => {
      socket.once("data", () => socket.end("HTTP/1.1 204 No Content\r\nContent-Length: 0\r\n\r\n"));
    });
  }

  /** Stub docker/nerdctl binaries: "healthy" prints a version, "dead" exits 1. */
  function runtimeStubDir(stubs: { docker?: "healthy" | "dead"; nerdctl?: "healthy" | "dead" }): string {
    const dir = mkdtempSync(join(tmpdir(), "ecf-rt-stub-"));
    for (const [name, health] of Object.entries(stubs)) {
      const body = health === "healthy"
        ? name === "docker" ? "#!/bin/sh\necho 27.0.3\n" : "#!/bin/sh\necho 'Client: v2.0.0\nServer: containerd v1.7'\n"
        : "#!/bin/sh\nexit 1\n";
      writeFileSync(join(dir, name), body);
      chmodSync(join(dir, name), 0o755);
    }
    return dir;
  }

  /** Extract the three rendered probe functions from the real user-data. */
  function extractGateFunctions(ud: string): string {
    const lines = ud.split("\n");
    const start = lines.indexOf("ecf_readiness_proxy_connect() {");
    const gateStart = lines.indexOf("ecf_worker_readiness_gate() {");
    if (start < 0 || gateStart <= start) throw new Error("rendered gate functions not found");
    let end = -1;
    for (let j = gateStart + 1; j < lines.length; j++) {
      if (lines[j] === "}") { end = j; break; }
    }
    if (end < 0) throw new Error("gate function end not found");
    return lines.slice(start, end + 1).join("\n");
  }

  /**
   * Extract the rendered RUNTIME selection block. The CP renderer has two: the
   * baked-branch block (fails closed with RUNTIME='') and the container-branch
   * block (exits 1 after the docker install). The fail-closed baked block is
   * the one the gate depends on under `set -u`.
   */
  function extractRuntimeSelect(ud: string): string {
    const lines = ud.split("\n");
    for (let i = 0; i < lines.length; i++) {
      if (!lines[i]?.includes("then RUNTIME=docker")) continue;
      for (let j = i + 1; j < Math.min(i + 6, lines.length); j++) {
        if (lines[j]?.trim() === "fi") {
          const block = lines.slice(i, j + 1).join("\n");
          if (block.includes("RUNTIME=''")) return block;
          break;
        }
      }
    }
    throw new Error("fail-closed RUNTIME selection block not found");
  }

  /** Async spawn: the in-process fake proxy/controller must stay responsive while curl probes them (spawnSync would block the event loop and every probe would time out). */
  function runBash(script: string): Promise<{ status: number | null; stdout: string; stderr: string }> {
    return new Promise((resolve, reject) => {
      const child = spawn("bash", ["-c", script], { timeout: 25_000 });
      let stdout = "";
      let stderr = "";
      child.stdout?.on("data", (d) => (stdout += d));
      child.stderr?.on("data", (d) => (stderr += d));
      child.on("error", reject);
      child.on("close", (code) => resolve({ status: code, stdout, stderr }));
    });
  }

  async function runGate(opts: {
    ud: string;
    stubPath: string;
    proxyPort: number;
    controllerPort: number;
    forceRuntime?: string;
    hostAgent?: boolean;
    backend?: string;
  }): Promise<{ status: number | null; stdout: string; stderr: string }> {
    const gate = extractGateFunctions(opts.ud);
    const select = opts.forceRuntime === undefined ? extractRuntimeSelect(opts.ud) : `RUNTIME='${opts.forceRuntime}'`;
    const script = [
      "set -u",
      // Controlled PATH: the stub dir first, then ONLY the curl/timeout
      // directories — a system docker/nerdctl in the ambient PATH must never
      // leak into the selection. MSYS bash only resolves POSIX-style PATH
      // entries, so a Windows stub dir is converted with cygpath when present.
      "CURL_DIR=\"$(dirname \"$(command -v curl)\")\"",
      "TIMEOUT_DIR=\"$(dirname \"$(command -v timeout)\")\"",
      `STUB='${opts.stubPath.replace(/\\/g, "/")}'`,
      "if command -v cygpath >/dev/null 2>&1; then STUB=\"$(cygpath -u \"$STUB\")\"; fi",
      "export PATH=\"$STUB:$CURL_DIR:$TIMEOUT_DIR\"",
      `export HTTPS_PROXY='http://127.0.0.1:${opts.proxyPort}/'`,
      "export HTTP_PROXY=''",
      "export NO_PROXY=''",
      "export ECF_WORKER_READINESS_ENABLED=1",
      "export ECF_WORKER_READINESS_TIMEOUT_MS=1500",
      "export ECF_WORKER_READINESS_BACKOFF_BASE_MS=40",
      "export ECF_WORKER_READINESS_BACKOFF_MAX_MS=160",
      `export WOODPECKER_BACKEND='${opts.backend ?? "docker"}'`,
      `export HOST_AGENT=${opts.hostAgent ? "1" : "0"}`,
      select,
      gate,
      "if ecf_worker_readiness_gate 'http://127.0.0.1:" + opts.controllerPort + "/healthz'; then",
      '  echo "SMOKE_GATE=PASS runtime=$RUNTIME"',
      "else",
      '  echo "SMOKE_GATE=FAIL runtime=$RUNTIME"',
      "fi",
    ].join("\n");
    return runBash(script);
  }

  itShell("a0) a proxy that returns CONNECT 200 but closes the tunnel fails readiness", { timeout: 30_000 }, async () => {
    const [proxy, controller] = await Promise.all([startClosedTunnelProxy(), startController()]);
    const stubDir = runtimeStubDir({ docker: "healthy" });
    try {
      const r = await runGate({ ud: renderElasticAgentUserData(smokeSpec, "lease-smoke-closed-tunnel"), stubPath: stubDir, proxyPort: proxy.port, controllerPort: controller.port });
      expect(r.status).toBe(0);
      expect(r.stdout).toContain("SMOKE_GATE=FAIL runtime=docker");
      expect(r.stderr).toContain("worker_readiness_exhausted stage=proxy_https_connect");
      expect(r.stderr).not.toContain("worker_readiness_ok");
    } finally {
      proxy.server.close();
      controller.server.close();
      rmSync(stubDir, { recursive: true, force: true });
    }
  });

  itShell("a) selected docker healthy → baked-branch gate passes", { timeout: 30_000 }, async () => {
    const [proxy, controller] = await Promise.all([startConnectProxy(), startController()]);
    const stubDir = runtimeStubDir({ docker: "healthy" });
    try {
      const r = await runGate({ ud: renderElasticAgentUserData(smokeSpec, "lease-smoke-a"), stubPath: stubDir, proxyPort: proxy.port, controllerPort: controller.port });
      expect(r.status).toBe(0);
      expect(r.stdout).toContain("SMOKE_GATE=PASS runtime=docker");
      expect(r.stderr).toContain("worker_readiness_ok");
    } finally {
      proxy.server.close();
      controller.server.close();
      rmSync(stubDir, { recursive: true, force: true });
    }
  });

  itShell("b) selected docker unhealthy while nerdctl is healthy → gate fails on runtime_capability", { timeout: 30_000 }, async () => {
    const [proxy, controller] = await Promise.all([startConnectProxy(), startController()]);
    const stubDir = runtimeStubDir({ docker: "dead", nerdctl: "healthy" });
    try {
      const r = await runGate({ ud: renderElasticAgentUserData(smokeSpec, "lease-smoke-b"), stubPath: stubDir, proxyPort: proxy.port, controllerPort: controller.port });
      expect(r.status).toBe(0);
      expect(r.stdout).toContain("SMOKE_GATE=FAIL runtime=docker");
      expect(r.stderr).toContain("worker_readiness_exhausted stage=runtime_capability");
      expect(r.stderr).not.toContain("worker_readiness_ok");
    } finally {
      proxy.server.close();
      controller.server.close();
      rmSync(stubDir, { recursive: true, force: true });
    }
  });

  itShell("c) nerdctl-only cannot satisfy the configured Docker backend", { timeout: 30_000 }, async () => {
    const [proxy, controller] = await Promise.all([startConnectProxy(), startController()]);
    const stubDir = runtimeStubDir({ nerdctl: "healthy" });
    try {
      const r = await runGate({ ud: renderElasticAgentUserData(smokeSpec, "lease-smoke-c"), stubPath: stubDir, proxyPort: proxy.port, controllerPort: controller.port });
      expect(r.status).toBe(0);
      expect(r.stdout).toContain("SMOKE_GATE=FAIL runtime=nerdctl");
      expect(r.stderr).toContain("worker_readiness_exhausted stage=runtime_capability");
      expect(r.stderr).not.toContain("worker_readiness_ok");
    } finally {
      proxy.server.close();
      controller.server.close();
      rmSync(stubDir, { recursive: true, force: true });
    }
  });

  itShell("d) selected nerdctl unhealthy while docker is healthy → gate fails, no docker fallback", { timeout: 30_000 }, async () => {
    const [proxy, controller] = await Promise.all([startConnectProxy(), startController()]);
    const stubDir = runtimeStubDir({ docker: "healthy", nerdctl: "dead" });
    try {
      const r = await runGate({
        ud: renderElasticAgentUserData(smokeSpec, "lease-smoke-d"),
        stubPath: stubDir,
        proxyPort: proxy.port,
        controllerPort: controller.port,
        forceRuntime: "nerdctl",
      });
      expect(r.status).toBe(0);
      expect(r.stdout).toContain("SMOKE_GATE=FAIL runtime=nerdctl");
      expect(r.stderr).toContain("worker_readiness_exhausted stage=runtime_capability");
      expect(r.stderr).not.toContain("worker_readiness_ok");
    } finally {
      proxy.server.close();
      controller.server.close();
      rmSync(stubDir, { recursive: true, force: true });
    }
  });

  itShell("e) empty or unknown runtime selection → gate fails closed", { timeout: 30_000 }, async () => {
    const [proxy, controller] = await Promise.all([startConnectProxy(), startController()]);
    const stubDir = runtimeStubDir({ docker: "healthy", nerdctl: "healthy" });
    try {
      const ud = renderElasticAgentUserData(smokeSpec, "lease-smoke-e");
      const empty = await runGate({ ud, stubPath: stubDir, proxyPort: proxy.port, controllerPort: controller.port, forceRuntime: "" });
      expect(empty.status).toBe(0);
      expect(empty.stdout).toContain("SMOKE_GATE=FAIL runtime=");
      expect(empty.stderr).toContain("worker_readiness_exhausted stage=runtime_capability");
      const unknown = await runGate({ ud, stubPath: stubDir, proxyPort: proxy.port, controllerPort: controller.port, forceRuntime: "podman" });
      expect(unknown.status).toBe(0);
      expect(unknown.stdout).toContain("SMOKE_GATE=FAIL runtime=podman");
      expect(unknown.stderr).toContain("worker_readiness_exhausted stage=runtime_capability");
    } finally {
      proxy.server.close();
      controller.server.close();
      rmSync(stubDir, { recursive: true, force: true });
    }
  });

  itShell("f) baked host-agent service never substitutes for a working selected runtime", { timeout: 30_000 }, async () => {
    const [proxy, controller] = await Promise.all([startConnectProxy(), startController()]);
    // HOST_AGENT=1 (baked image with the agent as a host service) and the
    // selected docker engine present but dead: admission must still fail.
    const stubDir = runtimeStubDir({ docker: "dead", nerdctl: "healthy" });
    try {
      const r = await runGate({
        ud: renderElasticAgentUserData(smokeSpec, "lease-smoke-f"),
        stubPath: stubDir,
        proxyPort: proxy.port,
        controllerPort: controller.port,
        hostAgent: true,
      });
      expect(r.status).toBe(0);
      expect(r.stdout).toContain("SMOKE_GATE=FAIL runtime=docker");
      expect(r.stderr).toContain("worker_readiness_exhausted stage=runtime_capability");
      expect(r.stderr).not.toContain("worker_readiness_ok");
    } finally {
      proxy.server.close();
      controller.server.close();
      rmSync(stubDir, { recursive: true, force: true });
    }
  });
  itShell("c2) a containerized local backend may use the selected nerdctl runtime", { timeout: 30_000 }, async () => {
    const [proxy, controller] = await Promise.all([startConnectProxy(), startController()]);
    const stubDir = runtimeStubDir({ nerdctl: "healthy" });
    try {
      const r = await runGate({
        ud: renderElasticAgentUserData(smokeSpec, "lease-smoke-c2"),
        stubPath: stubDir,
        proxyPort: proxy.port,
        controllerPort: controller.port,
        forceRuntime: "nerdctl",
        backend: "local",
      });
      expect(r.status).toBe(0);
      expect(r.stdout).toContain("SMOKE_GATE=PASS runtime=nerdctl");
      expect(r.stderr).toContain("worker_readiness_ok");
    } finally {
      proxy.server.close();
      controller.server.close();
      rmSync(stubDir, { recursive: true, force: true });
    }
  });

  itShell("g) a baked local-backend agent does not require a container daemon", { timeout: 30_000 }, async () => {
    const [proxy, controller] = await Promise.all([startConnectProxy(), startController()]);
    const stubDir = runtimeStubDir({});
    try {
      const r = await runGate({
        ud: renderElasticAgentUserData(smokeSpec, "lease-smoke-g"),
        stubPath: stubDir,
        proxyPort: proxy.port,
        controllerPort: controller.port,
        forceRuntime: "",
        hostAgent: true,
        backend: "local",
      });
      expect(r.status).toBe(0);
      expect(r.stdout).toContain("SMOKE_GATE=PASS runtime=");
      expect(r.stderr).toContain("worker_readiness_ok");
    } finally {
      proxy.server.close();
      controller.server.close();
      rmSync(stubDir, { recursive: true, force: true });
    }
  });

});
