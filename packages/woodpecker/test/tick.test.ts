/**
 * AutoScaler.tick integration with FakeWoodpeckerClient + FakeEcfLeaseClient
 * (no network): agent creation → token in bootstrap, deterministic
 * idempotency keys, release reasons, complete audit entries (AC9/E6), and
 * snake_case queue normalization.
 */
import { describe, expect, it } from "vitest";
import { EcfError } from "@ecf/contracts";
import { FakeWoodpeckerClient, HttpWoodpeckerClient } from "../src/client.ts";
import { FakeEcfLeaseClient } from "../src/ecf-fake.ts";
import { acquireIdempotencyKey, agentShortId, AutoScaler } from "../src/scaler.ts";
import type { ScaleAuditEntry } from "../src/scaler.ts";
import type { AgentLeaseInfo } from "../src/types.ts";
import type { FetchLike, FetchResponseLike } from "../src/http.ts";

function res(status: number, body?: unknown): FetchResponseLike {
  const text = body === undefined ? "" : typeof body === "string" ? body : JSON.stringify(body);
  return { status, ok: status >= 200 && status < 300, text: async () => text };
}

const NOW = Date.parse("2026-09-20T12:00:00Z");
const DIGEST = "a".repeat(64);
const IMAGE = `woodpeckerci/woodpecker-agent:v2.11.0@sha256:${DIGEST}`;
const SERVER = "https://wp.example.com";
const iso = (msAgo: number): string => new Date(NOW - msAgo).toISOString();

function setup(
  configOver: Record<string, unknown> = {},
  parts: { wp?: FakeWoodpeckerClient; ecf?: FakeEcfLeaseClient } = {},
) {
  const wp = parts.wp ?? new FakeWoodpeckerClient();
  const ecf = parts.ecf ?? new FakeEcfLeaseClient();
  const sink: ScaleAuditEntry[] = [];
  const scaler = new AutoScaler({
    woodpecker: wp,
    leases: ecf,
    config: { serverUrl: SERVER, agentImage: IMAGE, scaleIntervalMs: 10_000, ...configOver },
    nowMs: () => NOW,
    auditSink: (e) => sink.push(e),
  });
  return { wp, ecf, sink, scaler };
}

const seeded = (id: string, over: Partial<AgentLeaseInfo> = {}): AgentLeaseInfo => ({
  lease_id: id,
  state: "Active",
  created_at: iso(3_600_000),
  resource_class: "elastic",
  ...over,
});

describe("AutoScaler.tick — acquire path", () => {
  it("creates agents, embeds tokens in bootstrap, and sends deterministic woodpecker-purpose acquire requests", async () => {
    const { wp, ecf, scaler } = setup();
    wp.setQueue({ pending: 2, running: 1, waiting_on_deps: 4 });

    const entry = await scaler.tick();

    expect(ecf.listCalls).toEqual(["woodpecker"]);
    expect(wp.calls.filter((c) => c.method === "createAgent")).toHaveLength(3);
    expect(ecf.acquireCalls).toHaveLength(3);
    for (let i = 0; i < 3; i++) {
      const req = ecf.acquireCalls[i];
      expect(req).toBeDefined();
      if (!req) continue;
      const key = acquireIdempotencyKey(NOW, i, 10_000);
      expect(req.idempotency_key).toBe(key);
      expect(req.agent_name).toBe(`ecf-wp-${agentShortId(key)}`);
      expect(req.purpose).toBe("woodpecker");
      expect(req.cpu).toBe(2);
      expect(req.memory_gib).toBe(4);
      expect(req.max_seconds).toBe(3600);
      expect(req.interruptible).toBe(true);
      // token from WoodpeckerClient.createAgent embedded in the bootstrap spec
      expect(req.bootstrap.agent_token).toBe(`fake-token-${req.agent_name}`);
      expect(req.bootstrap.woodpecker_server).toBe(SERVER);
      expect(req.bootstrap.agent_name).toBe(req.agent_name);
      expect(req.bootstrap.agent_image).toBe("woodpeckerci/woodpecker-agent:v2.11.0");
      expect(req.bootstrap.agent_image_digest).toBe(`sha256:${DIGEST}`);
      expect(req.bootstrap.egress_class).toBe("registries");
    }
    // created agents are registered in the woodpecker fake
    const names = ecf.acquireCalls.map((r) => r.agent_name);
    expect((await wp.listAgents()).map((a) => a.name)).toEqual(names);
  });

  it("writes a complete audit entry with snake_case queue normalized (AC9/E6 evidence)", async () => {
    const { wp, ecf, sink, scaler } = setup();
    wp.setQueue({ pending: 2, running: 1, waiting_on_deps: 4 });

    const entry = await scaler.tick();

    expect(sink).toHaveLength(1);
    expect(entry.at).toBe("2026-09-20T12:00:00Z");
    expect(entry.queue).toEqual({ pending: 2, running: 1, waitingOnDeps: 4 });
    expect(entry.desired).toBe(3); // pending + running; waiting_on_deps NOT counted
    expect(entry.current).toBe(0);
    expect(entry.deficit).toBe(3);
    expect(entry.acquired).toHaveLength(3);
    entry.acquired.forEach((a, i) => {
      expect(a.idempotency_key).toBe(ecf.acquireCalls[i]?.idempotency_key);
      expect(a.agent_name).toBe(ecf.acquireCalls[i]?.agent_name);
      expect(a.lease_id).toMatch(/^lease-\d+$/);
    });
    expect(entry.released).toEqual([]);
    expect(entry.skipped).toEqual([]);
    expect(entry.error).toBeNull();
    expect(entry.reasons.length).toBeGreaterThan(0);
    expect(scaler.getAuditLog()).toEqual([entry]);
  });

  it("does not double-acquire while leases are in flight or listed", async () => {
    const { wp, ecf, scaler } = setup();
    wp.setQueue({ pending: 2, running: 0 });

    await scaler.tick();
    await scaler.tick(); // leases now listed as Acquiring -> counted, deficit 0
    expect(ecf.acquireCalls).toHaveLength(2);

    // control-plane lag: leases NOT listed; in-flight accounting must hold
    const ecfLag = new FakeEcfLeaseClient();
    ecfLag.immediate = false;
    const s2 = setup({}, { wp, ecf: ecfLag }).scaler;
    await s2.tick();
    await s2.tick();
    expect(ecfLag.acquireCalls).toHaveLength(2);
  });

  it("same window + same deficit across scaler restarts yields identical idempotency keys → control plane dedupes", async () => {
    const wp = new FakeWoodpeckerClient();
    const ecf = new FakeEcfLeaseClient();
    ecf.immediate = false;
    wp.setQueue({ pending: 1, running: 0 });

    const s1 = setup({}, { wp, ecf }).scaler;
    await s1.tick();
    // Simulate a scaler restart: fresh instance, same clock/window, same
    // deficit. The WP agent record exists but its one-time token is gone —
    // the truthful contract reconciles (no invented token, no twin) instead
    // of re-acquiring with a fabricated credential.
    const s2 = setup({}, { wp, ecf }).scaler;
    const entry2 = await s2.tick();
    expect(ecf.acquireCalls).toHaveLength(1); // no second acquire while unconfirmed
    expect(entry2.skipped[0]?.reason).toMatch(/reconciled: deleted stale same-named agent record/);
    expect((await wp.listAgents())).toHaveLength(0);

    // Next tick: the deterministic name is free again → fresh create → the
    // SAME idempotency key (same window + slot) → the control plane dedupes
    // onto the same lease.
    const s3 = setup({}, { wp, ecf }).scaler;
    const entry3 = await s3.tick();

    expect(ecf.acquireCalls).toHaveLength(2);
    expect(ecf.acquireCalls[0]?.idempotency_key).toBe(ecf.acquireCalls[1]?.idempotency_key);
    expect(ecf.dedupCount).toBe(1);
    // the deduped acquire returned the SAME lease
    expect(entry3.acquired[0]?.lease_id).toBe("lease-1");
  });

  it("falls back to preProvisionedTokens when agent creation is unsupported (§14 fallback)", async () => {
    const wp = new FakeWoodpeckerClient();
    wp.createAgentUnsupported = true;
    const { ecf, scaler } = setup({ preProvisionedTokens: ["tok-1", "tok-2"] }, { wp });
    wp.setQueue({ pending: 3, running: 0 });

    const entry = await scaler.tick();

    expect(ecf.acquireCalls).toHaveLength(2);
    expect(ecf.acquireCalls[0]?.bootstrap.agent_token).toBe("tok-1");
    expect(ecf.acquireCalls[1]?.bootstrap.agent_token).toBe("tok-2");
    expect(entry.skipped).toHaveLength(1);
    expect(entry.skipped[0]?.reason).toMatch(/preProvisionedTokens pool exhausted/);
    expect(entry.reasons.join("\n")).toMatch(/pre-provisioned token #0/);
  });

  it("skips (with reason) when serverUrl is missing", async () => {
    const { wp, ecf, scaler } = setup({ serverUrl: undefined });
    wp.setQueue({ pending: 1, running: 0 });

    const entry = await scaler.tick();

    expect(ecf.acquireCalls).toHaveLength(0);
    expect(entry.skipped[0]?.reason).toMatch(/serverUrl/);
  });

  it("skips (with reason) when the configured agent image is not digest-pinned (G3)", async () => {
    const { wp, ecf, scaler } = setup({ agentImage: "woodpeckerci/woodpecker-agent:v2.11.0" });
    wp.setQueue({ pending: 1, running: 0 });

    const entry = await scaler.tick();

    expect(ecf.acquireCalls).toHaveLength(0);
    expect(entry.skipped[0]?.reason).toMatch(/pinned by digest/);
  });

  it("rejects an invalid config with EcfError(validation)", () => {
    const wp = new FakeWoodpeckerClient();
    const ecf = new FakeEcfLeaseClient();
    try {
      new AutoScaler({ woodpecker: wp, leases: ecf, config: { maxAgents: 1, minAgents: 4, agentImage: IMAGE } });
      expect.unreachable("constructor should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(EcfError);
      expect((err as EcfError).code).toBe("validation");
    }
  });
});

describe("AutoScaler.tick — release path", () => {
  it("releases idle-expired leases with recorded reasons and keeps fresh ones", async () => {
    const { wp, ecf, scaler } = setup();
    ecf.seedLease(seeded("l-old", { idle_since: iso(600_000), agent_name: "a-old" }));
    ecf.seedLease(seeded("l-new", { idle_since: iso(60_000), agent_name: "a-new" }));
    wp.setQueue({ pending: 0, running: 0 });

    const entry = await scaler.tick();

    expect(ecf.releaseCalls).toHaveLength(1);
    expect(ecf.releaseCalls[0]?.leaseId).toBe("l-old");
    expect(ecf.releaseCalls[0]?.reason).toMatch(/idle_timeout: idle 600s >= 300s/);
    expect(entry.released).toEqual([{ lease_id: "l-old", reason: ecf.releaseCalls[0]?.reason ?? "" }]);
    expect(ecf.allLeases().find((l) => l.lease_id === "l-old")?.state).toBe("Released");
    expect(ecf.allLeases().find((l) => l.lease_id === "l-new")?.state).toBe("Active");
  });

  it("deletes the woodpecker agent record together with the released lease", async () => {
    const { wp, ecf, scaler } = setup();
    wp.addAgent({ id: 77, name: "a-old", lastContactUnix: NOW / 1000 - 1 });
    ecf.seedLease(seeded("l-old", { idle_since: iso(600_000), agent_name: "a-old" }));
    wp.setQueue({ pending: 0, running: 0 });

    const entry = await scaler.tick();

    expect(ecf.releaseCalls).toHaveLength(1);
    expect(wp.calls.find((c) => c.method === "deleteAgent")?.args).toEqual([77]);
    expect((await wp.listAgents()).some((a) => a.id === 77)).toBe(false);
    expect(entry.reasons.some((r) => r.includes("deleted woodpecker agent record a-old (#77)"))).toBe(true);
  });

  it("rolls back the created agent record when the acquire fails with no lease", async () => {
    const { wp, ecf, scaler } = setup();
    wp.setQueue({ pending: 1, running: 0 });
    ecf.acquireAgentLease = async (req) => {
      ecf.acquireCalls.push(req); // record the attempt, but create no lease
      throw new EcfError("no_capacity", "no elastic capacity");
    };

    const entry = await scaler.tick();

    expect(wp.calls.filter((c) => c.method === "createAgent")).toHaveLength(1);
    expect(ecf.acquireCalls).toHaveLength(1);
    const del = wp.calls.find((c) => c.method === "deleteAgent");
    expect(del?.args?.[0]).toBe(1); // the id createAgent assigned
    expect(await wp.listAgents()).toHaveLength(0);
    expect(entry.reasons.some((r) => r.includes("rolled back woodpecker agent record"))).toBe(true);
  });

  it("keeps the agent record when the acquire errors but a live lease exists (timeout race)", async () => {
    const { wp, ecf, scaler } = setup();
    wp.setQueue({ pending: 1, running: 0 });
    ecf.acquireAgentLease = async (req) => {
      // Simulate a client timeout: the call throws, but the CP completed the
      // write-ahead lease server-side — it shows up in listAgentLeases.
      const { lease_id } = await FakeEcfLeaseClient.prototype.acquireAgentLease.call(ecf, req);
      void lease_id;
      throw new EcfError("provider_error", "request timed out");
    };

    const entry = await scaler.tick();

    expect(wp.calls.find((c) => c.method === "deleteAgent")).toBeUndefined();
    expect((await wp.listAgents()).length).toBeGreaterThan(0);
    expect(entry.reasons.some((r) => r.includes("live lease exists despite acquire error"))).toBe(true);
  });

  it("never releases busy leases (workflow just ran / server still working), even with surplus", async () => {
    const { wp, ecf, scaler } = setup();
    // connected + worked 5s ago → idle window not elapsed → protected
    wp.addAgent({ name: "busy-1", lastContactUnix: NOW / 1000 - 2, lastWorkUnix: NOW / 1000 - 5 });
    ecf.seedLease(seeded("l-busy", { agent_name: "busy-1" })); // no idle_since -> fallback
    wp.setQueue({ pending: 0, running: 0 });

    const entry = await scaler.tick();

    expect(ecf.releaseCalls).toEqual([]);
    expect(entry.surplus).toBe(1);
    expect(entry.released).toEqual([]);

    // server still running workflows → protected regardless of per-agent signals
    wp.setQueue({ pending: 0, running: 2 });
    wp.setLastWork("busy-1", NOW / 1000 - 9999);
    const entry2 = await scaler.tick();
    expect(ecf.releaseCalls).toEqual([]);
    expect(entry2.released).toEqual([]);
  });

  it("respects the minAgents floor on release", async () => {
    const { wp, ecf, scaler } = setup({ minAgents: 2 });
    ecf.seedLease(seeded("l1", { idle_since: iso(900_000) }));
    ecf.seedLease(seeded("l2", { idle_since: iso(800_000) }));
    ecf.seedLease(seeded("l3", { idle_since: iso(700_000) }));
    ecf.seedLease(seeded("l4", { idle_since: iso(600_000) }));
    wp.setQueue({ pending: 0, running: 0 });

    const entry = await scaler.tick();

    expect(entry.released.map((r) => r.lease_id)).toEqual(["l1", "l2"]);
    expect(ecf.liveLeases().map((l) => l.lease_id).sort()).toEqual(["l3", "l4"]);
  });

  it("propagates tick failures to the caller (the loop audits them) without corrupting state", async () => {
    const wp = new FakeWoodpeckerClient();
    const ecf = new FakeEcfLeaseClient();
    wp.getQueueInfo = async () => {
      throw new Error("wp down");
    };
    const scaler = new AutoScaler({
      woodpecker: wp,
      leases: ecf,
      config: { serverUrl: SERVER, agentImage: IMAGE },
      nowMs: () => NOW,
    });

    await expect(scaler.tick()).rejects.toThrow("wp down");
    expect(scaler.getAuditLog()).toHaveLength(0);

    const errEntry = scaler.auditError(new Error("wp down"));
    expect(errEntry.error).toBe("wp down");
    expect(errEntry.queue).toBeNull();
    expect(errEntry.reasons[0]).toMatch(/tick_error/);
    expect(scaler.getAuditLog()).toHaveLength(1);
  });
});

describe("AutoScaler.tick — createAgent ambiguity reconciliation (F-E02)", () => {
  it("reconciles a tokenless same-named conflict: deletes the orphan when no live lease carries the name, skips truthfully, and never creates a twin", async () => {
    const wp = new FakeWoodpeckerClient();
    const { ecf, scaler, sink } = setup({}, { wp });
    wp.setQueue({ pending: 1, running: 0 });
    // Orphan from an earlier ambiguous create: deterministic name, no lease.
    const key = acquireIdempotencyKey(NOW, 0, 10_000);
    const orphanName = `ecf-wp-${agentShortId(key)}`;
    wp.addAgent({ id: 41, name: orphanName });

    const entry = await scaler.tick();

    expect(ecf.acquireCalls).toHaveLength(0); // no bootstrap without a token
    expect(entry.acquired).toEqual([]);
    expect(wp.calls.find((c) => c.method === "deleteAgent")?.args).toEqual([41]); // exact orphan id
    expect(await wp.listAgents()).toHaveLength(0); // reconciled away
    expect(entry.skipped[0]?.reason).toMatch(/reconciled: deleted stale same-named agent record/);
    expect(sink[0]?.skipped[0]?.reason).toMatch(/reconciled/);

    // Next tick: the deterministic name is free again → fresh create, no twin.
    const next = await scaler.tick();
    expect(next.acquired).toHaveLength(1);
    const sameNamed = (await wp.listAgents()).filter((a) => a.name === orphanName);
    expect(sameNamed).toHaveLength(1);
  });

  it("keeps the same-named record when a live lease carries it (cannot bootstrap the slot, never deletes a live agent)", async () => {
    const wp = new FakeWoodpeckerClient();
    const { ecf, scaler } = setup({}, { wp });
    wp.setQueue({ pending: 2, running: 0 }); // deficit 1 on top of the live lease
    const key = acquireIdempotencyKey(NOW, 0, 10_000);
    const liveName = `ecf-wp-${agentShortId(key)}`;
    // Live lease bound to that exact deterministic name (fresh, not idle-expired).
    wp.addAgent({ id: 42, name: liveName, lastContactUnix: NOW / 1000 });
    ecf.seedLease({
      ...seeded("l-live", { state: "Bound", agent_name: liveName }),
      created_at: new Date(NOW).toISOString(),
    });

    const entry = await scaler.tick();

    expect(wp.calls.find((c) => c.method === "deleteAgent")).toBeUndefined();
    expect(ecf.releaseCalls).toEqual([]);
    expect((await wp.listAgents()).some((a) => a.id === 42)).toBe(true);
    expect(entry.skipped[0]?.reason).toMatch(/live lease carries the name/);
  });

  it("keeps the same-named record when reconciliation listing fails (fail-safe for live VMs)", async () => {
    const wp = new FakeWoodpeckerClient();
    const ecf = new FakeEcfLeaseClient();
    const originalList = ecf.listAgentLeases.bind(ecf);
    ecf.listAgentLeases = async (purpose) => {
      const leases = await originalList(purpose);
      // Second listing (the reconciliation guard) fails like a CP outage.
      if (ecf.listCalls.length > 1) throw new Error("control plane down");
      return leases;
    };
    const scaler = new AutoScaler({
      woodpecker: wp,
      leases: ecf,
      config: { serverUrl: SERVER, agentImage: IMAGE, scaleIntervalMs: 10_000 },
      nowMs: () => NOW,
    });
    wp.setQueue({ pending: 1, running: 0 });
    const key = acquireIdempotencyKey(NOW, 0, 10_000);
    wp.addAgent({ id: 43, name: `ecf-wp-${agentShortId(key)}` });

    const entry = await scaler.tick();

    expect(wp.calls.find((c) => c.method === "deleteAgent")).toBeUndefined();
    expect(entry.skipped[0]?.reason).toMatch(/kept|unavailable|listing failed/);
  });

  it("never accumulates duplicates when the create commits server-side but the response is lost", async () => {
    const agents: { id: number; name: string }[] = [];
    let nextId = 1;
    let posts = 0;
    const fetchImpl: FetchLike = async (url, init) => {
      const method = init?.method ?? "GET";
      if (method === "POST") {
        posts++;
        agents.push({ id: nextId++, name: (JSON.parse(init?.body ?? "{}") as { name: string }).name });
        return res(500, "lost after commit");
      }
      if (method === "DELETE") {
        const id = Number(url.split("/").pop());
        const i = agents.findIndex((a) => a.id === id);
        if (i >= 0) agents.splice(i, 1);
        return res(204);
      }
      if (url.endsWith("/api/queue/info")) {
        return res(200, { pending: 1, running: 0, waiting_on_deps: 0 });
      }
      return res(200, agents.map((a) => ({ id: a.id, name: a.name })));
    };
    const wp = new HttpWoodpeckerClient(SERVER, "t", fetchImpl, { maxRetries: 3, sleeper: async () => {} });
    const ecf = new FakeEcfLeaseClient();
    ecf.acquireAgentLease = async () => {
      throw new EcfError("no_capacity", "no elastic capacity");
    };
    const scaler = new AutoScaler({
      woodpecker: wp,
      leases: ecf,
      config: { serverUrl: SERVER, agentImage: IMAGE, scaleIntervalMs: 10_000 },
      nowMs: () => NOW,
    });

    const entry = await scaler.tick();

    expect(posts).toBe(1); // one provider mutation, never a blind retry
    expect(entry.skipped[0]?.reason).toMatch(/reconciled: deleted stale same-named agent record/);
    expect(agents).toHaveLength(0); // the committed orphan was reconciled away
  });

  it("release does not delete the wrong agent when same-named woodpecker records are ambiguous", async () => {
    const { wp, ecf, scaler } = setup();
    wp.addAgent({ id: 77, name: "a-old", lastContactUnix: NOW / 1000 - 1 });
    wp.addAgent({ id: 88, name: "a-old" }); // legacy duplicate from the defective era
    ecf.seedLease(seeded("l-old", { idle_since: iso(600_000), agent_name: "a-old" }));
    wp.setQueue({ pending: 0, running: 0 });

    const entry = await scaler.tick();

    expect(ecf.releaseCalls.map((r) => r.leaseId)).toEqual(["l-old"]); // the lease release is unaffected
    expect(wp.calls.find((c) => c.method === "deleteAgent")).toBeUndefined(); // ambiguous → none deleted
    expect((await wp.listAgents()).map((a) => a.id).sort()).toEqual([77, 88]);
    expect(entry.reasons.some((r) => r.match(/ambiguous, none deleted/))).toBe(true);
  });
});

describe("AutoScaler.tick — agentServerUrl (container-reachable bootstrap URL)", () => {
  it("uses agentServerUrl for the bootstrap when set, else falls back to serverUrl", async () => {
    const custom = setup({ agentServerUrl: "http://172.17.0.1:8000" });
    custom.wp.setQueue({ pending: 1, running: 0, waiting_on_deps: 0 });
    await custom.scaler.tick();
    expect(custom.ecf.acquireCalls[0]?.bootstrap.woodpecker_server).toBe("http://172.17.0.1:8000");

    const dflt = setup();
    dflt.wp.setQueue({ pending: 1, running: 0, waiting_on_deps: 0 });
    await dflt.scaler.tick();
    expect(dflt.ecf.acquireCalls[0]?.bootstrap.woodpecker_server).toBe(SERVER);
  });
});
