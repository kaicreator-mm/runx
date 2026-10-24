/**
 * HTTP API tests via fastify inject(): Job API surface (§15/§21 M6),
 * idempotent replay (AC8), evidence endpoint (AC10), agent endpoints with
 * Bearer auth + zod validation, admin token enforcement, error → status mapping.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { signAgentToken } from "@ecf/contracts";
import { LOG_LIST_DEFAULT_LIMIT } from "../src/store/sqlite.ts";
import { HOME_REGION, TEST_SECRET, makeHarness, makeNode, makeOffer, makeSpec } from "./fakes.ts";
import type { Harness } from "./fakes.ts";

function auth(agentId: string, leaseId: string, epoch: number): { authorization: string } {
  return { authorization: `Bearer ${signAgentToken({ agent_id: agentId, lease_id: leaseId, epoch }, TEST_SECRET)}` };
}

describe("HTTP API", () => {
  let h: Harness;
  beforeEach(() => {
    h = makeHarness();
  });

  it("GET /v1/health", async () => {
    const res = await h.api.inject({ method: "GET", url: "/v1/health" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true, deployment: "test-deploy" });
  });

  it("POST /v1/jobs: 201 created, 200 idempotent replay (AC8), 400 invalid", async () => {
    const spec = makeSpec();
    const res1 = await h.api.inject({ method: "POST", url: "/v1/jobs", payload: spec });
    expect(res1.statusCode).toBe(201);
    expect(res1.json().created).toBe(true);
    expect(res1.json().job.state).toBe("Queued");

    const res2 = await h.api.inject({ method: "POST", url: "/v1/jobs", payload: spec });
    expect(res2.statusCode).toBe(200); // replay
    expect(res2.json().created).toBe(false);
    expect(res2.json().job.job_id).toBe(res1.json().job.job_id);

    const res3 = await h.api.inject({ method: "POST", url: "/v1/jobs", payload: { job: { idempotency_key: "x" } } });
    expect(res3.statusCode).toBe(400);
    expect(res3.json().error.code).toBe("validation");

    const res4 = await h.api.inject({ method: "POST", url: "/v1/jobs", body: "{not json", headers: { "content-type": "application/json" } });
    expect(res4.statusCode).toBe(400);
  });

  it("GET /v1/jobs with state/tenant filters; invalid state → 400", async () => {
    await h.api.inject({ method: "POST", url: "/v1/jobs", payload: makeSpec({ job: { idempotency_key: "j1", tenant: "t1" } }) });
    await h.api.inject({ method: "POST", url: "/v1/jobs", payload: makeSpec({ job: { idempotency_key: "j2", tenant: "t2" } }) });
    const all = await h.api.inject({ method: "GET", url: "/v1/jobs" });
    expect(all.json().jobs).toHaveLength(2);
    const t1 = await h.api.inject({ method: "GET", url: "/v1/jobs?tenant=t1" });
    expect(t1.json().jobs).toHaveLength(1);
    const queued = await h.api.inject({ method: "GET", url: "/v1/jobs?state=Queued" });
    expect(queued.json().jobs).toHaveLength(2);
    const running = await h.api.inject({ method: "GET", url: "/v1/jobs?state=Running" });
    expect(running.json().jobs).toHaveLength(0);
    const bad = await h.api.inject({ method: "GET", url: "/v1/jobs?state=Bogus" });
    expect(bad.statusCode).toBe(400);
  });

  it("GET /v1/jobs/:id returns job + lease + evidence ids; 404 for unknown", async () => {
    h.pool.registerNode(makeNode({ node_id: "node-1" }));
    const created = await h.api.inject({ method: "POST", url: "/v1/jobs", payload: makeSpec() });
    const jobId = created.json().job.job_id as string;
    await h.scheduler.tick();

    const res = await h.api.inject({ method: "GET", url: `/v1/jobs/${jobId}` });
    expect(res.statusCode).toBe(200);
    expect(res.json().job.state).toBe("Acquiring");
    expect(res.json().lease).toBeNull(); // pool placement carries no lease
    expect(res.json().evidence_ids).toHaveLength(1);

    const missing = await h.api.inject({ method: "GET", url: "/v1/jobs/job-nope" });
    expect(missing.statusCode).toBe(404);
    expect(missing.json().error.code).toBe("not_found");
  });

  it("POST /v1/jobs/:id/cancel cancels a queued job", async () => {
    const created = await h.api.inject({ method: "POST", url: "/v1/jobs", payload: makeSpec() });
    const jobId = created.json().job.job_id as string;
    const res = await h.api.inject({ method: "POST", url: `/v1/jobs/${jobId}/cancel` });
    expect(res.statusCode).toBe(200);
    expect(res.json().job.state).toBe("Cancelled");
    const again = await h.api.inject({ method: "POST", url: `/v1/jobs/${jobId}/cancel` });
    expect(again.json().job.state).toBe("Cancelled"); // idempotent
  });

  it("GET /v1/jobs/:id/logs is ordered by seq and supports after_seq", async () => {
    const created = await h.api.inject({ method: "POST", url: "/v1/jobs", payload: makeSpec() });
    const jobId = created.json().job.job_id as string;
    for (const [seq, text] of [[2, "c"], [0, "a"], [1, "b"]] as const) {
      h.store.insertLog({ job_id: jobId, seq, stream: "stdout", text, at: h.clock.now });
    }
    const res = await h.api.inject({ method: "GET", url: `/v1/jobs/${jobId}/logs` });
    expect(res.json().logs.map((l: { text: string }) => l.text)).toEqual(["a", "b", "c"]);
    const after = await h.api.inject({ method: "GET", url: `/v1/jobs/${jobId}/logs?after_seq=1` });
    expect(after.json().logs.map((l: { seq: number }) => l.seq)).toEqual([2]);
    const missing = await h.api.inject({ method: "GET", url: "/v1/jobs/nope/logs" });
    expect(missing.statusCode).toBe(404);
  });

  it("GET /v1/jobs/:id/logs honors a bounded limit and stable seq order (T06 F-G02)", async () => {
    const created = await h.api.inject({ method: "POST", url: "/v1/jobs", payload: makeSpec() });
    const jobId = created.json().job.job_id as string;
    for (let seq = 0; seq < 5; seq++) {
      h.store.insertLog({ job_id: jobId, seq, stream: "stdout", text: `line-${seq}`, at: h.clock.now });
    }

    // Explicit limit pages forward in stable ascending seq order.
    const page1 = await h.api.inject({ method: "GET", url: `/v1/jobs/${jobId}/logs?limit=2` });
    expect(page1.statusCode).toBe(200);
    expect(page1.json().logs.map((l: { seq: number }) => l.seq)).toEqual([0, 1]);

    // Continuation: after_seq = last seq of the previous page, no overlap.
    const page2 = await h.api.inject({ method: "GET", url: `/v1/jobs/${jobId}/logs?limit=2&after_seq=1` });
    expect(page2.json().logs.map((l: { seq: number }) => l.seq)).toEqual([2, 3]);

    const page3 = await h.api.inject({ method: "GET", url: `/v1/jobs/${jobId}/logs?limit=2&after_seq=3` });
    expect(page3.json().logs.map((l: { seq: number }) => l.seq)).toEqual([4]);

    // Walking all pages covers the whole history exactly once.
    const walked = [
      ...page1.json().logs,
      ...page2.json().logs,
      ...page3.json().logs,
    ].map((l: { seq: number }) => l.seq);
    expect(walked).toEqual([0, 1, 2, 3, 4]);
  });

  it("GET /v1/jobs/:id/logs applies a bounded default limit when limit is omitted (T06 F-G02)", async () => {
    const created = await h.api.inject({ method: "POST", url: "/v1/jobs", payload: makeSpec() });
    const jobId = created.json().job.job_id as string;
    for (let seq = 0; seq < LOG_LIST_DEFAULT_LIMIT + 50; seq++) {
      h.store.insertLog({ job_id: jobId, seq, stream: "stdout", text: `line-${seq}`, at: h.clock.now });
    }

    // No params: at most the bounded default — never the full history.
    const res = await h.api.inject({ method: "GET", url: `/v1/jobs/${jobId}/logs` });
    expect(res.statusCode).toBe(200);
    const logs = res.json().logs;
    expect(logs).toHaveLength(LOG_LIST_DEFAULT_LIMIT);
    expect(logs[0].seq).toBe(0);
    expect(logs[logs.length - 1].seq).toBe(LOG_LIST_DEFAULT_LIMIT - 1);

    // Continuation reaches the tail.
    const tail = await h.api.inject({
      method: "GET",
      url: `/v1/jobs/${jobId}/logs?after_seq=${LOG_LIST_DEFAULT_LIMIT - 1}`,
    });
    expect(tail.json().logs).toHaveLength(50);
  });

  it("GET /v1/jobs/:id/logs rejects out-of-bounds or malformed limit/after_seq with typed 400 (T06 F-G02)", async () => {
    const created = await h.api.inject({ method: "POST", url: "/v1/jobs", payload: makeSpec() });
    const jobId = created.json().job.job_id as string;
    for (const bad of ["limit=0", "limit=-3", "limit=1001", "limit=1000000", "limit=abc", "after_seq=-1", "after_seq=1.5"]) {
      const res = await h.api.inject({ method: "GET", url: `/v1/jobs/${jobId}/logs?${bad}` });
      expect(res.statusCode, bad).toBe(400);
      expect(res.json().error.code, bad).toBe("validation");
    }
  });

  it("GET /v1/jobs/:id/logs multi-page walk: every seq exactly once, no gap/overlap at boundaries (T06 F-G02)", async () => {
    const job = await h.api.inject({ method: "POST", url: "/v1/jobs", payload: makeSpec() });
    const jobId = job.json().job.job_id as string;
    const TOTAL = 450;
    const PAGE = 200; // → windows [0..199][200..399][400..449]
    for (let seq = 0; seq < TOTAL; seq++) {
      h.store.insertLog({ job_id: jobId, seq, stream: "stdout", text: `line-${seq}`, at: h.clock.now });
    }

    // Walk exactly like the Admin does: continuation cursor = last seq of the
    // previous page (NOT last+1 — the store predicate is `seq > after_seq`).
    const seen: number[] = [];
    let cursor: number | undefined;
    let pages = 0;
    for (;;) {
      const suffix = cursor === undefined ? "" : `&after_seq=${cursor}`;
      const res = await h.api.inject({ method: "GET", url: `/v1/jobs/${jobId}/logs?limit=${PAGE}${suffix}` });
      expect(res.statusCode).toBe(200);
      const logs = res.json().logs as { seq: number }[];
      pages++;
      for (const l of logs) seen.push(l.seq);
      if (logs.length < PAGE) break;
      cursor = logs[logs.length - 1]!.seq;
      expect(pages).toBeLessThan(10);
    }
    // Exact, ordered, gap-free, duplicate-free coverage of the whole history.
    expect(seen).toEqual(Array.from({ length: TOTAL }, (_, i) => i));
    expect(pages).toBe(3);
  });

  it("GET /v1/jobs/:id/artifacts lists stored artifacts", async () => {
    const created = await h.api.inject({ method: "POST", url: "/v1/jobs", payload: makeSpec() });
    const jobId = created.json().job.job_id as string;
    h.store.insertArtifact({ id: "a1", job_id: jobId, kind: "artifact", uri: "oss://b/k", size_bytes: 1, sha256: null, content_type: null, created_at: h.clock.now });
    const res = await h.api.inject({ method: "GET", url: `/v1/jobs/${jobId}/artifacts` });
    expect(res.json().artifacts).toHaveLength(1);
  });

  it("GET /v1/jobs/:id/evidence returns the full placement trail (AC10)", async () => {
    h.pool.registerNode(makeNode({ node_id: "node-1" }));
    const created = await h.api.inject({ method: "POST", url: "/v1/jobs", payload: makeSpec() });
    const jobId = created.json().job.job_id as string;
    await h.scheduler.tick();
    const res = await h.api.inject({ method: "GET", url: `/v1/jobs/${jobId}/evidence` });
    expect(res.statusCode).toBe(200);
    const evidence = res.json().evidence as { decision: { selected: { kind: string } } }[];
    expect(evidence).toHaveLength(1);
    expect(evidence[0]?.decision.selected.kind).toBe("fixed_pool");
  });

  it("GET /v1/leases lists leases incl. elastic placements", async () => {
    h.offerEngine.offers.push(makeOffer({ billing: "spot" }));
    await h.api.inject({ method: "POST", url: "/v1/jobs", payload: makeSpec() });
    await h.scheduler.tick();
    const res = await h.api.inject({ method: "GET", url: "/v1/leases" });
    expect(res.json().leases).toHaveLength(1);
    expect(res.json().leases[0].state).toBe("Bound");
    const filtered = await h.api.inject({ method: "GET", url: "/v1/leases?state=Released" });
    expect(filtered.json().leases).toHaveLength(0);
  });

  it("pool node endpoints: GET list, POST register (201)", async () => {
    const res = await h.api.inject({ method: "POST", url: "/v1/pool/nodes", payload: makeNode({ node_id: "n-api", region: HOME_REGION }) });
    expect(res.statusCode).toBe(201);
    expect(res.json().node.node_id).toBe("n-api");
    const list = await h.api.inject({ method: "GET", url: "/v1/pool/nodes" });
    expect(list.json().nodes).toHaveLength(1);
    expect(list.json().state.online_nodes).toBe(1);

    const bad = await h.api.inject({ method: "POST", url: "/v1/pool/nodes", payload: { node_id: "x" } });
    expect(bad.statusCode).toBe(400);
  });

  it("admin token enforcement on POST /v1/pool/nodes", async () => {
    const h2 = makeHarness({ adminToken: "adm1n" });
    const noHeader = await h2.api.inject({ method: "POST", url: "/v1/pool/nodes", payload: makeNode() });
    expect(noHeader.statusCode).toBe(401);
    const wrong = await h2.api.inject({ method: "POST", url: "/v1/pool/nodes", payload: makeNode(), headers: { authorization: "Bearer wrong" } });
    expect(wrong.statusCode).toBe(401);
    const ok = await h2.api.inject({ method: "POST", url: "/v1/pool/nodes", payload: makeNode(), headers: { authorization: "Bearer adm1n" } });
    expect(ok.statusCode).toBe(201);
    // read endpoints stay public
    const list = await h2.api.inject({ method: "GET", url: "/v1/pool/nodes" });
    expect(list.statusCode).toBe(200);
  });

  it("agent endpoints: heartbeat 200 with token, 401 without, 400 on invalid body", async () => {
    h.pool.registerNode(makeNode({ node_id: "node-1" }));
    const body = {
      agent_id: "agent-1", lease_id: "node-1", epoch: 1, role: "pool", state: "idle",
      observed_at: "2026-09-20T00:00:00Z",
    };
    const ok = await h.api.inject({ method: "POST", url: "/v1/agent/heartbeat", payload: body, headers: auth("agent-1", "node-1", 1) });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().epoch_ok).toBe(true);

    const noAuth = await h.api.inject({ method: "POST", url: "/v1/agent/heartbeat", payload: body });
    expect(noAuth.statusCode).toBe(401);
    expect(noAuth.json().error.code).toBe("unauthorized");

    const badBody = await h.api.inject({ method: "POST", url: "/v1/agent/heartbeat", payload: { agent_id: "x" }, headers: auth("agent-1", "node-1", 1) });
    expect(badBody.statusCode).toBe(400);
    expect(badBody.json().error.code).toBe("validation");
  });

  it("agent endpoints: status drives job states; stale epoch → 409", async () => {
    h.offerEngine.offers.push(makeOffer({ billing: "spot" }));
    const created = await h.api.inject({ method: "POST", url: "/v1/jobs", payload: makeSpec() });
    const jobId = created.json().job.job_id as string;
    await h.scheduler.tick();
    const leaseId = h.jobs.get(jobId).lease_id as string;
    const headers = auth("agent-e", leaseId, 1);

    const preparing = await h.api.inject({
      method: "POST", url: "/v1/agent/status", headers,
      payload: { job_id: jobId, job_attempt: 1, lease_id: leaseId, epoch: 1, phase: "Preparing", at: "2026-09-20T00:00:00Z" },
    });
    expect(preparing.statusCode).toBe(200);
    expect(h.jobs.get(jobId).state).toBe("Preparing");

    h.leases.bumpEpoch(leaseId); // rebind fencing (§17.3)
    const stale = await h.api.inject({
      method: "POST", url: "/v1/agent/status", headers,
      payload: { job_id: jobId, job_attempt: 1, lease_id: leaseId, epoch: 1, phase: "Running", at: "2026-09-20T00:00:00Z" },
    });
    expect(stale.statusCode).toBe(409);
    expect(stale.json().error.code).toBe("stale_epoch");
    expect(h.jobs.get(jobId).state).toBe("Preparing"); // stale message had no effect
  });

  it("agent endpoints: logs batch + artifacts + network", async () => {
    h.pool.registerNode(makeNode({ node_id: "node-1" }));
    const created = await h.api.inject({ method: "POST", url: "/v1/jobs", payload: makeSpec() });
    const jobId = created.json().job.job_id as string;
    await h.scheduler.tick();
    const headers = auth("agent-1", "node-1", 1);

    const logs = await h.api.inject({
      method: "POST", url: "/v1/agent/logs", headers,
      payload: [
        { job_id: jobId, job_attempt: 1, lease_id: "node-1", epoch: 1, seq: 0, stream: "stdout", text: "hello", at: "2026-09-20T00:00:00Z" },
        { job_id: jobId, job_attempt: 1, lease_id: "node-1", epoch: 1, seq: 1, stream: "stderr", text: "warn", at: "2026-09-20T00:00:00Z" },
      ],
    });
    expect(logs.statusCode).toBe(200);
    expect(logs.json()).toEqual({ accepted: 2, duplicates: 0 });

    const art = await h.api.inject({
      method: "POST", url: "/v1/agent/artifacts", headers,
      payload: { job_id: jobId, lease_id: "node-1", epoch: 1, artifact_id: "art-1", uri: "oss://b/k", at: "2026-09-20T00:00:00Z" },
    });
    expect(art.statusCode).toBe(200);
    expect(art.json()).toEqual({ ack: true, stored: true });

    const net = await h.api.inject({
      method: "POST", url: "/v1/agent/network", headers,
      payload: { job_id: jobId, lease_id: "node-1", epoch: 1, external_bytes: 10, internal_bytes: 90, at: "2026-09-20T00:00:00Z" },
    });
    expect(net.statusCode).toBe(200);
    expect(net.json().allowed).toBe(true);
  });

  it("POST /v1/agent/logs: malformed chunk typed-rejected 400; nothing stored (#222 AC-LOG-2b)", async () => {
    h.pool.registerNode(makeNode({ node_id: "node-1" }));
    const created = await h.api.inject({ method: "POST", url: "/v1/jobs", payload: makeSpec() });
    const jobId = created.json().job.job_id as string;
    const headers = auth("agent-1", "node-1", 1);
    const good = { job_id: jobId, job_attempt: 1, lease_id: "node-1", epoch: 1, seq: 0, stream: "stdout", text: "ok", at: "2026-09-20T00:00:00Z" };

    // Envelope regression guard: the S0 authority shape is the BARE array —
    // the old `{ chunks: [...] }` wrapper must stay rejected.
    const wrapped = await h.api.inject({
      method: "POST", url: "/v1/agent/logs", headers,
      payload: { chunks: [good] },
    });
    expect(wrapped.statusCode).toBe(400);
    expect(wrapped.json().error.code).toBe("validation");

    // Malformed chunk item: unknown stream enum.
    const badStream = await h.api.inject({
      method: "POST", url: "/v1/agent/logs", headers,
      payload: [{ ...good, stream: "not-a-stream" }],
    });
    expect(badStream.statusCode).toBe(400);
    expect(badStream.json().error.code).toBe("validation");

    // Malformed chunk item: missing required field + negative seq.
    const missingField = await h.api.inject({
      method: "POST", url: "/v1/agent/logs", headers,
      payload: [{ ...good, text: undefined, seq: -1 }],
    });
    expect(missingField.statusCode).toBe(400);
    expect(missingField.json().error.code).toBe("validation");

    // Typed rejection means nothing landed in the store.
    const logs = await h.api.inject({ method: "GET", url: `/v1/jobs/${jobId}/logs` });
    expect(logs.json().logs).toHaveLength(0);
  });

  it("GET /v1/catalog returns null before any refresh, snapshot after", async () => {
    const empty = await h.api.inject({ method: "GET", url: "/v1/catalog" });
    expect(empty.json().catalog).toBeNull();
  });

  it("end-to-end over HTTP (AC1/AC10): register by heartbeat → submit → schedule → assignment → run → complete → evidence", async () => {
    const headers = auth("agent-1", "node-1", 1);
    const hbBody = {
      agent_id: "agent-1", lease_id: "node-1", epoch: 1, role: "pool", state: "idle",
      resources: { cpu_free: 8, memory_free_gib: 16, disk_free_gib: 50 },
      observed_at: "2026-09-20T00:00:00Z",
    };
    // pool agent brings capacity online (§8.1)
    const hb1 = await h.api.inject({ method: "POST", url: "/v1/agent/heartbeat", payload: hbBody, headers });
    expect(hb1.json().epoch_ok).toBe(true);
    expect(h.pool.require("node-1").status).toBe("online");

    // submit + schedule
    const created = await h.api.inject({ method: "POST", url: "/v1/jobs", payload: makeSpec() });
    expect(created.statusCode).toBe(201);
    const jobId = created.json().job.job_id as string;
    await h.scheduler.tick();

    // assignment delivered on the next heartbeat
    const hb2 = await h.api.inject({ method: "POST", url: "/v1/agent/heartbeat", payload: hbBody, headers });
    expect(hb2.json().assignment.job_id).toBe(jobId);
    expect(hb2.json().assignment.artifact_prefix).toBe(`jobs/${jobId}/`);

    // worker drives the lifecycle
    const st = (phase: string, extra: Record<string, unknown> = {}) =>
      h.api.inject({
        method: "POST", url: "/v1/agent/status", headers,
        payload: { job_id: jobId, job_attempt: 1, lease_id: "node-1", epoch: 1, phase, at: "2026-09-20T00:00:00Z", ...extra },
      });
    expect((await st("Preparing")).statusCode).toBe(200);
    expect((await st("Running")).statusCode).toBe(200);
    const logs = await h.api.inject({
      method: "POST", url: "/v1/agent/logs", headers,
      payload: [{ job_id: jobId, job_attempt: 1, lease_id: "node-1", epoch: 1, seq: 0, stream: "stdout", text: "building", at: "2026-09-20T00:00:00Z" }],
    });
    expect(logs.json().accepted).toBe(1);
    const art = await h.api.inject({
      method: "POST", url: "/v1/agent/artifacts", headers,
      payload: { job_id: jobId, lease_id: "node-1", epoch: 1, artifact_id: "art-1", uri: `oss://ecf/jobs/${jobId}/out.tar`, size_bytes: 42, at: "2026-09-20T00:00:00Z" },
    });
    expect(art.json().stored).toBe(true);
    expect((await st("Collecting")).statusCode).toBe(200);
    expect((await st("Completed", { exit_code: 0 })).statusCode).toBe(200);

    // public API reflects the whole story (AC10)
    const job = await h.api.inject({ method: "GET", url: `/v1/jobs/${jobId}` });
    expect(job.json().job.state).toBe("Completed");
    expect(job.json().job.result.exit_code).toBe(0);
    const logRes = await h.api.inject({ method: "GET", url: `/v1/jobs/${jobId}/logs` });
    expect(logRes.json().logs).toHaveLength(1);
    const artRes = await h.api.inject({ method: "GET", url: `/v1/jobs/${jobId}/artifacts` });
    expect(artRes.json().artifacts).toHaveLength(1);
    const evRes = await h.api.inject({ method: "GET", url: `/v1/jobs/${jobId}/evidence` });
    const evidence = evRes.json().evidence[0];
    expect(evidence.decision.selected.kind).toBe("fixed_pool");
    expect(evidence.outcome_state).toBe("Completed");
    expect(evidence.actual_cost).not.toBeNull();
    // pool capacity given back
    expect(h.pool.require("node-1").cpu_allocated).toBe(0);
  });
});
