/** C04 frozen scoped Woodpecker queue and agent creation contract. */
import { describe, expect, it } from "vitest";
import { EcfError } from "@ecf/contracts";
import { FakeWoodpeckerClient, HttpWoodpeckerClient, parseQueueInfo, scopeQueueInfo } from "../src/client.ts";
import type { FetchLike, FetchResponseLike } from "../src/http.ts";

const selector = { backend: "local", cell: "cell-a", "managed-by": "runx" };
const own = { ...selector, arch: "amd64" };
const foreign = { backend: "local", cell: "cell-b", "managed-by": "runx" };

describe("C04 per-Cell queue selector", () => {
  it("preserves legacy global counter-only projections until explicitly scoped", () => {
    const raw = { pending: [{ labels: own }], running: [], waiting_on_deps: [], paused: false };
    expect(parseQueueInfo(raw)).toEqual({ pending: 1, running: 0, waitingOnDeps: 0 });
    expect(parseQueueInfo(raw, { includeTasks: true }).pendingTasks).toHaveLength(1);
  });

  it("counts only matching Cell/backend/managed-by jobs and maps real running agents", () => {
    const queue = parseQueueInfo({
      pending: [{ labels: own }, { labels: foreign }, { labels: { ...own, "managed-by": "other" } }],
      running: [{ labels: own, agent_id: 12 }, { labels: foreign, agent_id: 13 }],
      waiting_on_deps: [],
    }, { includeTasks: true });
    const scoped = scopeQueueInfo(queue, selector, [
      { id: 12, name: "ours" }, { id: 13, name: "foreign" },
    ]);
    expect([scoped.pending, scoped.running, scoped.waitingOnDeps]).toEqual([1, 1, 0]);
    expect(scoped.runningAgentNames).toEqual(["ours"]);
  });

  it("rejects numeric-only, incomplete and unproven task metadata, never falling back to global demand", () => {
    const numeric = parseQueueInfo({ pending: 3, running: 1, waiting_on_deps: 0 }, { includeTasks: true });
    expect(() => scopeQueueInfo(numeric, selector, [])).toThrow(EcfError);
    for (const raw of [
      { pending: [{ labels: own }, {}], running: [], waiting_on_deps: [] },
      { pending: [], running: [{ labels: own }], waiting_on_deps: [] },
      { pending: [], running: [], waiting_on_deps: [], paused: true },
    ]) {
      const parsed = parseQueueInfo(raw, { includeTasks: true });
      expect(() => scopeQueueInfo(parsed, selector, [])).toThrow(EcfError);
    }
  });

  it("does not allow a wildcard or empty Cell selector", () => {
    const q = parseQueueInfo({ pending: [], running: [], waiting_on_deps: [] }, { includeTasks: true });
    expect(() => scopeQueueInfo(q, { backend: "*" }, [])).toThrow(EcfError);
    expect(() => scopeQueueInfo(q, {}, [])).toThrow(EcfError);
  });

  it("passes server-side filters through the client, instead of trusting worker-advertised labels alone", async () => {
    const fake = new FakeWoodpeckerClient();
    const filters = { "!backend": "local", "!cell": "cell-a", "!managed-by": "runx" };
    await fake.createAgent("worker-a", filters);
    expect(fake.calls.at(-1)).toEqual({ method: "createAgent", args: ["worker-a", filters] });
  });
  it("requires the API to echo exact stored server filters before releasing an agent token", async () => {
    const filters = { "!backend": "local", "!cell": "cell-a", "!managed-by": "runx" };
    for (const echo of [filters, { "!backend": "local" }]) {
      const requests: Record<string, unknown>[] = [];
      const fetchImpl: FetchLike = async (url, init): Promise<FetchResponseLike> => {
        const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {};
        if (init?.method === "POST") requests.push(body);
        const value = init?.method === "POST"
          ? { id: 1, token: "one-time", filters: echo }
          : [];
        return { status: 200, ok: true, text: async () => JSON.stringify(value) };
      };
      const client = new HttpWoodpeckerClient("https://woodpecker.example", "admin", fetchImpl);
      if (echo === filters) {
        expect(await client.createAgent("worker-a", filters)).toEqual({ id: 1, token: "one-time" });
      } else {
        await expect(client.createAgent("worker-a", filters)).rejects.toBeInstanceOf(EcfError);
      }
      expect(requests[0]?.filters).toEqual(filters);
    }
  });

});
