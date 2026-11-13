/**
 * HttpWoodpeckerClient against stubbed Woodpecker wire shapes: Bearer auth,
 * v3.18.1 queue/agent normalization, API-drift fail-closed behavior, retry,
 * timeout/error mapping and agent lifecycle endpoints.
 */
import { describe, expect, it } from "vitest";
import { EcfError } from "@ecf/contracts";
import { HttpWoodpeckerClient } from "../src/client.ts";
import { HttpEcfLeaseClient } from "../src/ecf-http.ts";
import { requestJson } from "../src/http.ts";
import type { FetchInitLike, FetchLike, FetchResponseLike } from "../src/http.ts";

function res(status: number, body?: unknown): FetchResponseLike {
  const text = body === undefined ? "" : typeof body === "string" ? body : JSON.stringify(body);
  return { status, ok: status >= 200 && status < 300, text: async () => text };
}

interface RecordedCall {
  url: string;
  init?: FetchInitLike;
}

function stubFetch(
  handler: (call: RecordedCall, attempt: number) => Promise<FetchResponseLike> | FetchResponseLike,
): { fetchImpl: FetchLike; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const fetchImpl: FetchLike = async (url, init) => {
    const call: RecordedCall = { url, init };
    calls.push(call);
    return handler(call, calls.length - 1);
  };
  return { fetchImpl, calls };
}

async function expectEcfError(promise: Promise<unknown>, code: string, messageRe?: RegExp): Promise<EcfError> {
  try {
    await promise;
  } catch (err) {
    expect(err).toBeInstanceOf(EcfError);
    const ecfErr = err as EcfError;
    expect(ecfErr.code).toBe(code);
    if (messageRe) expect(ecfErr.message).toMatch(messageRe);
    return ecfErr;
  }
  throw new Error("expected promise to reject with EcfError");
}

describe("HttpWoodpeckerClient", () => {
  it("sends Bearer auth and normalizes explicit numeric queue info", async () => {
    const { fetchImpl, calls } = stubFetch(() => res(200, { pending: 2, running: 1, waiting_on_deps: 3 }));
    const client = new HttpWoodpeckerClient("https://wp.example.com/", "admin-tok", fetchImpl);

    const info = await client.getQueueInfo();

    expect(info).toEqual({ pending: 2, running: 1, waitingOnDeps: 3 });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe("https://wp.example.com/api/queue/info");
    expect(calls[0]?.init?.headers?.Authorization).toBe("Bearer admin-tok");
    expect(calls[0]?.init?.method).toBe("GET");
  });

  it("normalizes the pinned Woodpecker 3.18.1 queue shape (nullable task lists + stats counters)", async () => {
    const { fetchImpl } = stubFetch(() =>
      res(200, {
        pending: null,
        waiting_on_deps: null,
        running: null,
        stats: { worker_count: 0, pending_count: 4, waiting_on_deps_count: 1, running_count: 2 },
        paused: false,
      }),
    );
    const client = new HttpWoodpeckerClient("https://wp.example.com", "tok", fetchImpl);
    const info = await client.getQueueInfo();
    expect(info).toEqual({ pending: 4, running: 2, waitingOnDeps: 1 });
  });

  it("counts task arrays from the Woodpecker 3.18.1 queue response", async () => {
    const { fetchImpl } = stubFetch(() =>
      res(200, {
        pending: [{ id: "1", labels: {} }, { id: "2", labels: {} }],
        running: [],
        waiting_on_deps: [],
        stats: { worker_count: 0, pending_count: 2, waiting_on_deps_count: 0, running_count: 0 },
        paused: false,
      }),
    );
    const client = new HttpWoodpeckerClient("https://wp.example.com", "tok", fetchImpl);
    const info = await client.getQueueInfo();
    expect(info).toEqual({ pending: 2, running: 0, waitingOnDeps: 0 });
  });

  it("fails closed when a queue payload omits required demand counters instead of treating them as zero", async () => {
    const { fetchImpl } = stubFetch(() => res(200, {}));
    const client = new HttpWoodpeckerClient("https://wp.example.com", "tok", fetchImpl);
    await expectEcfError(client.getQueueInfo(), "provider_error", /queue info/);
  });

  it("fails closed when only part of the queue demand shape is present", async () => {
    const { fetchImpl } = stubFetch(() => res(200, { pending: 0, running: 0 }));
    const client = new HttpWoodpeckerClient("https://wp.example.com", "tok", fetchImpl);
    await expectEcfError(client.getQueueInfo(), "provider_error", /queue info/);
  });

  it("treats a null agents list as the explicitly supported empty 3.x representation", async () => {
    const { fetchImpl } = stubFetch(() => res(200, null));
    const client = new HttpWoodpeckerClient("https://wp.example.com", "tok", fetchImpl);
    expect(await client.listAgents()).toEqual([]);
  });

  it("accepts a lazy admin token source", async () => {
    const { fetchImpl, calls } = stubFetch(() => res(200, { pending: 0, running: 0, waiting_on_deps: 0 }));
    const client = new HttpWoodpeckerClient("https://wp.example.com", () => "lazy-tok", fetchImpl);

    await client.getQueueInfo();

    expect(calls[0]?.init?.headers?.Authorization).toBe("Bearer lazy-tok");
  });

  it("retries 5xx with exponential backoff via the injectable sleeper, then succeeds", async () => {
    const { fetchImpl, calls } = stubFetch((_call, attempt) =>
      attempt < 2 ? res(attempt === 0 ? 500 : 503, "boom") : res(200, { pending: 1, running: 0, waiting_on_deps: 0 }),
    );
    const sleeps: number[] = [];
    const client = new HttpWoodpeckerClient("https://wp.example.com", "t", fetchImpl, {
      maxRetries: 3,
      retryBaseMs: 100,
      sleeper: async (ms) => {
        sleeps.push(ms);
      },
    });

    const info = await client.getQueueInfo();

    expect(info.pending).toBe(1);
    expect(calls).toHaveLength(3);
    expect(sleeps).toEqual([100, 200]);
  });

  it("gives up after maxRetries with EcfError(provider_error)", async () => {
    const { fetchImpl, calls } = stubFetch(() => res(503, "unavailable"));
    const client = new HttpWoodpeckerClient("https://wp.example.com", "t", fetchImpl, {
      maxRetries: 2,
      retryBaseMs: 1,
      sleeper: async () => {},
    });

    await expectEcfError(client.getQueueInfo(), "provider_error", /server error 503/);
    expect(calls).toHaveLength(3);
  });

  it("aborts on timeout and maps it to EcfError without retrying", async () => {
    let attempts = 0;
    const fetchImpl: FetchLike = () => {
      attempts++;
      return new Promise<FetchResponseLike>(() => {});
    };
    const client = new HttpWoodpeckerClient("https://wp.example.com", "t", fetchImpl, {
      timeoutMs: 20,
      maxRetries: 3,
      sleeper: async () => {},
    });

    await expectEcfError(client.getQueueInfo(), "provider_error", /timed out after 20ms/);
    expect(attempts).toBe(1);
  });

  it("maps 401 to EcfError(unauthorized) with no retry", async () => {
    const { fetchImpl, calls } = stubFetch(() => res(401, "denied"));
    const client = new HttpWoodpeckerClient("https://wp.example.com", "bad-tok", fetchImpl, {
      maxRetries: 3,
      sleeper: async () => {},
    });

    await expectEcfError(client.getQueueInfo(), "unauthorized");
    expect(calls).toHaveLength(1);
  });

  it("maps 400 to EcfError(validation) with no retry", async () => {
    const { fetchImpl, calls } = stubFetch(() => res(400, "bad"));
    const client = new HttpWoodpeckerClient("https://wp.example.com", "t", fetchImpl);

    await expectEcfError(client.getQueueInfo(), "validation");
    expect(calls).toHaveLength(1);
  });

  it("normalizes the agents list (hostname/last_contact → name/lastContactUnix)", async () => {
    const { fetchImpl } = stubFetch(() =>
      res(200, [
        { id: 1, hostname: "h1", last_contact: 1_700_000_000, platform: "linux/amd64", backend: "docker", capacity: 2 },
        { id: 2, name: "n2" },
      ]),
    );
    const client = new HttpWoodpeckerClient("https://wp.example.com", "t", fetchImpl);

    const agents = await client.listAgents();

    expect(agents).toEqual([
      { id: 1, name: "h1", lastContactUnix: 1_700_000_000, platform: "linux/amd64", backend: "docker", capacity: 2 },
      { id: 2, name: "n2", lastContactUnix: undefined, platform: undefined, backend: undefined, capacity: undefined },
    ]);
  });

  it("POSTs {name} to /api/agents and returns the created agent token", async () => {
    const { fetchImpl, calls } = stubFetch((call) =>
      call.init?.method === "POST" ? res(200, { id: 9, token: "tok-new", name: "ecf-wp-abc123" }) : res(200, []),
    );
    const client = new HttpWoodpeckerClient("https://wp.example.com", "t", fetchImpl);

    const created = await client.createAgent("ecf-wp-abc123");

    expect(created).toEqual({ id: 9, token: "tok-new" });
    const post = calls.find((c) => c.init?.method === "POST");
    expect(post?.init?.headers?.["Content-Type"]).toBe("application/json");
    expect(JSON.parse(post?.init?.body ?? "{}")).toEqual({ name: "ecf-wp-abc123" });
  });

  it("signals unsupported agent creation as not_found (404/405) for the fallback", async () => {
    const notFound = stubFetch((call) =>
      call.init?.method === "POST" ? res(404, "no route") : res(200, []),
    );
    await expectEcfError(
      new HttpWoodpeckerClient("https://wp.example.com", "t", notFound.fetchImpl).createAgent("a"),
      "not_found",
    );

    const notAllowed = stubFetch((call) =>
      call.init?.method === "POST" ? res(405, "method not allowed") : res(200, []),
    );
    await expectEcfError(
      new HttpWoodpeckerClient("https://wp.example.com", "t", notAllowed.fetchImpl).createAgent("a"),
      "not_found",
      /not supported/,
    );
  });

  it("maps invalid JSON bodies to EcfError(provider_error)", async () => {
    const { fetchImpl } = stubFetch(() => res(200, "not-json{{"));
    const client = new HttpWoodpeckerClient("https://wp.example.com", "t", fetchImpl);

    await expectEcfError(client.getQueueInfo(), "provider_error", /invalid JSON/);
  });

  it("maps schema-invalid payloads to EcfError(provider_error)", async () => {
    const { fetchImpl } = stubFetch(() => res(200, { pending: "many", running: 0, waiting_on_deps: 0 }));
    const client = new HttpWoodpeckerClient("https://wp.example.com", "t", fetchImpl);

    await expectEcfError(client.getQueueInfo(), "provider_error", /queue info/);
  });

  // -------------------------------------------------------------------------
  // F-E01: the whole-request deadline covers response headers AND body.
  // -------------------------------------------------------------------------

  it("applies the whole-request deadline to a stalled response body (F-E01)", async () => {
    let attempts = 0;
    const fetchImpl: FetchLike = () => {
      attempts++;
      return Promise.resolve({ status: 200, ok: true, text: () => new Promise<string>(() => {}) });
    };
    const client = new HttpWoodpeckerClient("https://wp.example.com", "t", fetchImpl, {
      timeoutMs: 30,
      maxRetries: 3,
      sleeper: async () => {},
    });

    await expectEcfError(client.getQueueInfo(), "provider_error", /timed out after 30ms reading response body/);
    expect(attempts).toBe(1); // body-phase timeouts are not retried either
  });

  it("a body arriving after the deadline is never served (late chunks)", async () => {
    let resolveText: (text: string) => void = () => {};
    const fetchImpl: FetchLike = async () => ({
      status: 200,
      ok: true,
      text: () =>
        new Promise<string>((resolve) => {
          resolveText = resolve;
        }),
    });
    const client = new HttpWoodpeckerClient("https://wp.example.com", "t", fetchImpl, { timeoutMs: 30 });

    const pending = client.getQueueInfo();
    await expectEcfError(pending, "provider_error", /timed out after 30ms/);
    // Chunks that arrive after the deadline must not retroactively satisfy the
    // request — and must not surface an unhandled rejection/fulfilment.
    resolveText(JSON.stringify({ pending: 9, running: 9, waiting_on_deps: 9 }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    await expect(pending).rejects.toThrowError(/timed out after 30ms/);
  });

  it("keeps deadline ownership through the parse stage: a parse finishing after the deadline is discarded (F-E01)", async () => {
    const fetchImpl: FetchLike = async () => ({
      status: 200,
      ok: true,
      // Headers + body arrive quickly, but well inside the deadline.
      text: async () => JSON.stringify({ pending: 1, running: 0, waiting_on_deps: 0 }),
    });
    // Synchronous schema parse that blocks PAST the deadline: the timer cannot
    // preempt it, but deadline ownership means the late result is discarded.
    const spinParse = (raw: unknown): unknown => {
      const start = Date.now();
      while (Date.now() - start < 120) {
        /* busy-wait past the 40ms deadline */
      }
      return raw;
    };
    const pending = requestJson(fetchImpl, "https://wp.example.com", "/api/queue/info", "t", spinParse, {
      timeoutMs: 40,
      api: "woodpecker",
    });
    await expectEcfError(pending, "provider_error", /timed out after 40ms parsing response/);
  });

  it("clears the attempt timer on every path — a fast parse inside the deadline still succeeds (F-E01)", async () => {
    const fetchImpl: FetchLike = async () => ({
      status: 200,
      ok: true,
      text: async () => JSON.stringify({ pending: 1, running: 0, waiting_on_deps: 0 }),
    });
    const parsed = await requestJson(fetchImpl, "https://wp.example.com", "/api/queue/info", "t", (raw) => raw, {
      timeoutMs: 5_000,
      api: "woodpecker",
    });
    expect(parsed).toEqual({ pending: 1, running: 0, waiting_on_deps: 0 });
  });

  it("bounds the parse input: an oversized successful response is a typed error and never parsed (F-E01)", async () => {
    let parseCalls = 0;
    const bigBody = "x".repeat(1000);
    const fetchImpl: FetchLike = async () => ({ status: 200, ok: true, text: async () => bigBody });
    await expectEcfError(
      requestJson(fetchImpl, "https://wp.example.com", "/api/queue/info", "t", () => {
        parseCalls++;
        return null;
      }, { timeoutMs: 1_000, maxResponseBytes: 64, api: "woodpecker" }),
      "provider_error",
      /response too large \(1000 chars > 64 limit\)/,
    );
    expect(parseCalls).toBe(0);
  });

  // -------------------------------------------------------------------------
  // F-E02: createAgent is a non-idempotent mutation — no blind POST retries,
  // deterministic-name reconciliation, truthful token-unavailable outcome.
  // -------------------------------------------------------------------------

  it("never blind-retries the createAgent POST on a 5xx (F-E02)", async () => {
    const { fetchImpl, calls } = stubFetch((call) =>
      call.init?.method === "POST" ? res(503, "proxy blip") : res(200, []),
    );
    const client = new HttpWoodpeckerClient("https://wp.example.com", "t", fetchImpl, {
      maxRetries: 3,
      retryBaseMs: 1,
      sleeper: async () => {},
    });

    // The POST may have committed server-side even on 5xx — a retry could mint
    // a twin, so the mutation fails immediately instead.
    await expectEcfError(client.createAgent("ecf-wp-a"), "provider_error", /server error 503/);
    expect(calls.filter((c) => c.init?.method === "POST")).toHaveLength(1);
    expect(calls.filter((c) => c.init?.method === "POST").length).toBe(1);
  });

  it("reconciles a committed-but-lost createAgent outcome by deterministic name instead of minting a twin (F-E02)", async () => {
    const agents: { id: number; name: string }[] = [];
    let nextId = 1;
    let posts = 0;
    const fetchImpl: FetchLike = async (_url, init) => {
      const method = init?.method ?? "GET";
      if (method === "POST") {
        posts++;
        // Server commits the create, then the proxy loses the response (502).
        agents.push({ id: nextId++, name: (JSON.parse(init?.body ?? "{}") as { name: string }).name });
        return res(502, "bad gateway");
      }
      return res(200, agents.map((a) => ({ id: a.id, name: a.name })));
    };
    const client = new HttpWoodpeckerClient("https://wp.example.com", "t", fetchImpl, {
      maxRetries: 3,
      sleeper: async () => {},
    });

    const err = await expectEcfError(client.createAgent("ecf-wp-dup"), "conflict", /token is unavailable/);
    expect(posts).toBe(1); // duplicate agents are impossible through blind retries
    expect(agents).toHaveLength(1);
    expect(err.details).toMatchObject({ agent_id: agents[0]?.id, agent_name: "ecf-wp-dup", reconciliation: "token_unavailable" });
  });

  it("list-before-create: an existing same-named record is a conflict without any POST (F-E02)", async () => {
    const { fetchImpl, calls } = stubFetch((call) => {
      if (call.init?.method === "POST") return res(200, { id: 99, token: "should-not-happen" });
      return res(200, [{ id: 7, name: "ecf-wp-pre" }]);
    });
    const client = new HttpWoodpeckerClient("https://wp.example.com", "t", fetchImpl);

    const err = await expectEcfError(client.createAgent("ecf-wp-pre"), "conflict", /reconciliation required/);
    expect(calls.some((c) => c.init?.method === "POST")).toBe(false);
    expect(err.details).toMatchObject({ agent_id: 7, reconciliation: "token_unavailable" });
  });

  it("reconciliation listing failure after an ambiguous create surfaces the original error truthfully (F-E02)", async () => {
    let posts = 0;
    let gets = 0;
    const fetchImpl: FetchLike = async (_url, init) => {
      if ((init?.method ?? "GET") === "POST") {
        posts++;
        return res(502, "bad gateway");
      }
      gets++;
      // First GET = list-before-create (empty); the reconciliation GET fails.
      return gets === 1 ? res(200, []) : res(503, "listing also failing");
    };
    const client = new HttpWoodpeckerClient("https://wp.example.com", "t", fetchImpl, {
      maxRetries: 0,
      sleeper: async () => {},
    });

    // Outcome is ambiguous AND reconciliation cannot list: fail closed on the
    // ambiguous outcome instead of assuming the create did not happen.
    await expectEcfError(client.createAgent("ecf-wp-x"), "provider_error", /outcome ambiguous/);
    expect(posts).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// B02 #647 — HttpEcfLeaseClient: paged terminal-lease audit history and the
// fail-closed refusal of incomplete hot listings (this package's write-set
// pins client additions here; the wire contract lives in src/ecf-http.ts).
// ---------------------------------------------------------------------------

const ECP_BASE = "https://cp.example.com";
const B02_LEASE_WIRE = {
  lease_id: "l1",
  state: "Active",
  idle_since: "2026-09-20T11:50:00Z",
  created_at: "2026-09-20T11:00:00Z",
  agent_name: "ecf-wp-abcd1234",
  resource_class: "elastic",
};

describe("HttpEcfLeaseClient B02 #647", () => {
  it("listLeaseHistory pages terminal leases with cursor/limit params and Bearer auth", async () => {
    const page1 = {
      leases: [
        { lease_id: "wl-1", state: "Released", created_at: "2026-08-01T00:00:00Z", updated_at: "2026-08-01T00:05:00Z", agent_name: "agent-1", archived_at: null },
        { lease_id: "wl-2", state: "Lost", created_at: "2026-08-01T00:01:00Z", updated_at: "2026-08-01T00:06:00Z", agent_name: null, archived_at: "2026-09-01T00:00:00Z" },
      ],
      next_cursor: "cur-2",
      has_more: true,
    };
    const page2 = { leases: [], next_cursor: null, has_more: false };
    const { fetchImpl, calls } = stubFetch((call) => {
      if ((call.url as string).includes("cursor=cur-2")) return res(200, page2);
      return res(200, page1);
    });
    const client = new HttpEcfLeaseClient(ECP_BASE, "cp-tok", fetchImpl);

    const first = await client.listLeaseHistory("woodpecker", { limit: 500 });
    expect(first.leases).toHaveLength(2);
    expect(first.leases[0]).toMatchObject({ lease_id: "wl-1", state: "Released", agent_name: "agent-1", archived_at: null });
    expect(first.leases[1]?.archived_at).toBe("2026-09-01T00:00:00Z");
    expect(first.next_cursor).toBe("cur-2");
    expect(calls[0]?.url).toBe(`${ECP_BASE}/v1/woodpecker/leases/history?purpose=woodpecker&limit=500`);
    expect(calls[0]?.init?.headers?.Authorization).toBe("Bearer cp-tok");

    const second = await client.listLeaseHistory("woodpecker", { cursor: first.next_cursor });
    expect(second.leases).toHaveLength(0);
    expect(second.next_cursor).toBeNull();
    expect(calls[1]?.url).toBe(`${ECP_BASE}/v1/woodpecker/leases/history?purpose=woodpecker&cursor=cur-2`);
  });

  it("refuses a hot listing envelope that declares itself truncated (incomplete page → no acquire/release)", async () => {
    const { fetchImpl } = stubFetch(() => res(200, { leases: [B02_LEASE_WIRE], truncated: true }));
    const client = new HttpEcfLeaseClient(ECP_BASE, "t", fetchImpl);
    try {
      await client.listAgentLeases("woodpecker");
      expect.unreachable("truncated listing must throw");
    } catch (err) {
      expect(err).toBeInstanceOf(EcfError);
      expect((err as EcfError).code).toBe("internal");
      expect((err as EcfError).message).toContain("declared truncated");
    }
  });

  it("refuses a hot listing envelope carrying next_cursor (partial live page)", async () => {
    const { fetchImpl } = stubFetch(() => res(200, { leases: [B02_LEASE_WIRE], next_cursor: "more" }));
    const client = new HttpEcfLeaseClient(ECP_BASE, "t", fetchImpl);
    await expect(client.listAgentLeases("woodpecker")).rejects.toMatchObject({
      code: "internal",
      message: expect.stringContaining("incomplete page"),
    });
  });
});
