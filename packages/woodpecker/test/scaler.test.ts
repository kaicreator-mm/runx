/** C04 Cell-aware autoscaler regressions: no foreign paid VM, no global running lock. */
import { describe, expect, it } from "vitest";
import { EcfError } from "@ecf/contracts";
import { FakeWoodpeckerClient } from "../src/client.ts";
import { FakeEcfLeaseClient } from "../src/ecf-fake.ts";
import { AutoScaler } from "../src/scaler.ts";

const NOW = Date.parse("2026-11-01T00:00:00.000Z");
const img = `woodpeckerci/woodpecker-agent:v3.18.1@sha256:${"a".repeat(64)}`;
const selector = { backend: "local", cell: "cell-a", "managed-by": "runx", arch: "amd64" };
const foreign = { backend: "local", cell: "cell-b", "managed-by": "runx", arch: "amd64" };
const older = new Date(NOW - 900_000).toISOString();
const agent = (id: number, name: string) => ({
  id, name, lastContactUnix: (NOW - 5_000) / 1000, lastWorkUnix: (NOW - 900_000) / 1000,
});

function harness(extra: Record<string, unknown> = {}) {
  const wp = new FakeWoodpeckerClient();
  const ecf = new FakeEcfLeaseClient();
  const scaler = new AutoScaler({
    woodpecker: wp, leases: ecf, nowMs: () => NOW,
    config: {
      serverUrl: "https://woodpecker.example",
      agentImage: img,
      selector,
      workerLabels: { ...selector, arch: "amd64" },
      minAgents: 0, maxAgents: 3, idleTimeoutSeconds: 300,
      ...extra,
    },
  });
  return { wp, ecf, scaler };
}

describe("C04 scoped acquisition and release", () => {
  it("does not purchase a worker for foreign Cell, local or unlabelled jobs", async () => {
    const { wp, ecf, scaler } = harness();
    wp.setQueueRaw({
      pending: [
        { labels: foreign },
        { labels: { backend: "docker", cell: "cell-a", "managed-by": "runx" } },
        { labels: { backend: "local", cell: "cell-a", "managed-by": "another" } },
      ],
      running: [], waiting_on_deps: [],
    });
    const result = await scaler.tick();
    expect(result.desired).toBe(0);
    expect(result.acquired).toEqual([]);
    expect(ecf.acquireCalls).toHaveLength(0);
    expect(wp.calls.filter((x) => x.method === "createAgent")).toEqual([]);
  });

  it("acquires only from an exact eligible pending job with immutable server filters and matching worker labels", async () => {
    const { wp, ecf, scaler } = harness();
    wp.setQueueRaw({
      pending: [{ labels: selector }, { labels: foreign }],
      running: [], waiting_on_deps: [],
    });
    const result = await scaler.tick();
    expect(result.desired).toBe(1);
    expect(ecf.acquireCalls).toHaveLength(1);
    expect(wp.calls.find((x) => x.method === "createAgent")?.args?.[1]).toEqual({
      "!backend": "local", "!cell": "cell-a", "!managed-by": "runx", "!arch": "amd64",
    });
    expect(ecf.acquireCalls[0]?.bootstrap.env.WOODPECKER_AGENT_LABELS).toContain("cell=cell-a");
    expect(ecf.acquireCalls[0]?.bootstrap.env.WOODPECKER_AGENT_LABELS).toContain("managed-by=runx");
  });

  it("foreign running work does not block releasing an idle expired worker", async () => {
    const { wp, ecf, scaler } = harness();
    wp.setAgents([agent(4, "our-agent"), agent(5, "foreign-agent")]);
    ecf.seedLease({
      lease_id: "our-lease", state: "Active", resource_class: "elastic",
      agent_name: "our-agent", created_at: older, idle_since: older,
    });
    wp.setQueueRaw({ pending: [], running: [{ labels: foreign, agent_id: 5 }], waiting_on_deps: [] });
    const result = await scaler.tick();
    expect(result.released.map((r) => r.lease_id)).toEqual(["our-lease"]);
    expect(ecf.releaseCalls).toHaveLength(1);
  });

  it("protects the exact busy worker even when its idle_since is stale, but releases a second idle worker", async () => {
    const { wp, ecf, scaler } = harness();
    wp.setAgents([agent(4, "busy"), agent(5, "idle")]);
    for (const name of ["busy", "idle"]) {
      ecf.seedLease({
        lease_id: name, state: "Active", resource_class: "elastic",
        agent_name: name, created_at: older, idle_since: older,
      });
    }
    wp.setQueueRaw({ pending: [], running: [{ labels: selector, agent_id: 4 }], waiting_on_deps: [] });
    const result = await scaler.tick();
    expect(result.released.map((r) => r.lease_id)).toEqual(["idle"]);
  });

  it("fails closed before paid acquisition OR release if scoped task metadata is missing", async () => {
    const { wp, ecf, scaler } = harness();
    wp.setQueue({ pending: 1, running: 0 });
    await expect(scaler.tick()).rejects.toBeInstanceOf(EcfError);
    expect(ecf.acquireCalls).toEqual([]);
    expect(ecf.releaseCalls).toEqual([]);
  });

  it("rejects mismatched Cell/agent labels and shared token pools on Cell-scoped mode", () => {
    expect(() => harness({ workerLabels: { backend: "docker", cell: "cell-a", "managed-by": "runx" } })).toThrow(EcfError);
    expect(() => harness({ preProvisionedTokens: ["fallback-token"] })).toThrow(EcfError);
    expect(() => harness({ env: { WOODPECKER_AGENT_LABELS: "cell=foreign" } })).toThrow(EcfError);
  });
});
