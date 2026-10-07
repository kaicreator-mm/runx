/**
 * HttpControlPlaneClient tests — stubbed fetch only (no real network).
 * Covers: Bearer auth header, retry-with-backoff on 5xx/network, no retry on
 * 401 / 409-stale-epoch, per-call timeout abort, consecutive failure counter.
 */
import { describe, expect, it, vi } from "vitest";
import { EcfError } from "@ecf/contracts";
import { HttpControlPlaneClient } from "../src/client.ts";
import type { FetchInitLike, FetchLike, FetchResponseLike } from "../src/client.ts";

const CP_URL = "https://cp.example";
const TOKEN = "agent-1:lease-1:1:" + "f".repeat(64);

const HB_JSON = {
  ack: true,
  epoch_ok: true,
  server_time: "2026-01-01T00:00:00Z",
  lease_expires_at: null,
  assignment: null,
  directives: [],
};

function jsonResponse(status: number, body: unknown): FetchResponseLike {
  return {
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
}

function makeClient(fetchImpl: FetchLike, opts: Partial<ConstructorParameters<typeof HttpControlPlaneClient>[2] & object> = {}) {
  return new HttpControlPlaneClient(CP_URL, TOKEN, {
    fetchImpl,
    sleep: async () => {}, // instant backoff in tests
    rng: () => 0,
    baseDelayMs: 1,
    ...opts,
  });
}

const HB_REQ = {
  agent_id: "agent-1",
  lease_id: "lease-1",
  epoch: 1,
  role: "elastic" as const,
  state: "idle" as const,
  running_job_id: null,
  idle_since: null,
  node_image_revision: null,
  resources: null,
  observed_at: "2026-01-01T00:00:00Z",
  agent_version: "0.1.0",
};

describe("HttpControlPlaneClient", () => {
  it("sets Bearer auth + JSON headers and posts to the right path", async () => {
    const seen: { url: string; init: FetchInitLike | null } = { url: "", init: null };
    const fetchImpl: FetchLike = async (url, init) => {
      seen.url = url;
      seen.init = init;
      return jsonResponse(200, HB_JSON);
    };
    const client = makeClient(fetchImpl);
    const res = await client.heartbeat(HB_REQ);
    expect(seen.url).toBe(`${CP_URL}/v1/agent/heartbeat`);
    expect(seen.init?.headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(seen.init?.headers["content-type"]).toBe("application/json");
    expect(JSON.parse(seen.init?.body ?? "{}")).toMatchObject({ agent_id: "agent-1", epoch: 1 });
    expect(res.epoch_ok).toBe(true);
    expect(client.getConsecutiveFailures()).toBe(0);
  });

  it("retries 5xx with backoff then succeeds", async () => {
    let n = 0;
    const fetchImpl = vi.fn(async () => {
      n++;
      return n <= 2 ? jsonResponse(500, { error: "boom" }) : jsonResponse(200, {});
    });
    const client = makeClient(fetchImpl, { maxRetries: 2 });
    await expect(client.sendNetwork({
      job_id: null, lease_id: "lease-1", epoch: 1, external_bytes: 0, internal_bytes: 0, at: "2026-01-01T00:00:00Z",
    })).resolves.toBeUndefined();
    expect(fetchImpl).toHaveBeenCalledTimes(3); // fail, fail, succeed
  });

  it("surfaces after exhausting retries and counts consecutive failures", async () => {
    const fetchImpl = vi.fn(async () => jsonResponse(503, {}));
    const client = makeClient(fetchImpl, { maxRetries: 1 });
    await expect(client.sendStatus({
      job_id: "j", job_attempt: 1, lease_id: "l", epoch: 1, phase: "Running",
      exit_code: null, message: null, runtime_cache_hit: null, at: "2026-01-01T00:00:00Z",
    })).rejects.toThrow(EcfError);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(client.getConsecutiveFailures()).toBe(1); // one failed CALL
    // A later success resets the counter (heartbeat retries feed the missed limit).
    fetchImpl.mockImplementation(async () => jsonResponse(200, HB_JSON));
    await client.heartbeat(HB_REQ);
    expect(client.getConsecutiveFailures()).toBe(0);
  });

  it("does NOT retry 401 — surfaces unauthorized", async () => {
    const fetchImpl = vi.fn(async () => jsonResponse(401, { error: { code: "unauthorized" } }));
    const client = makeClient(fetchImpl, { maxRetries: 5 });
    await expect(client.heartbeat(HB_REQ)).rejects.toMatchObject({ code: "unauthorized" });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(client.getConsecutiveFailures()).toBe(1);
  });

  it("does NOT retry 409 stale_epoch — surfaces fencing (§17.3)", async () => {
    const fetchImpl = vi.fn(async () => jsonResponse(409, { error: { code: "stale_epoch", message: "epoch fenced" } }));
    const client = makeClient(fetchImpl, { maxRetries: 5 });
    await expect(client.heartbeat(HB_REQ)).rejects.toMatchObject({ code: "stale_epoch", message: "epoch fenced" });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("retries network errors (fetch rejects)", async () => {
    let calls = 0;
    const fetchImpl: FetchLike = async () => {
      calls++;
      if (calls === 1) throw new TypeError("fetch failed");
      return jsonResponse(200, HB_JSON);
    };
    const client = makeClient(fetchImpl, { maxRetries: 3 });
    await expect(client.heartbeat(HB_REQ)).resolves.toBeDefined();
    expect(calls).toBe(2);
  });

  it("aborts on per-call timeout", async () => {
    const fetchImpl: FetchLike = (_url, init) =>
      new Promise<FetchResponseLike>((_resolve, reject) => {
        init.signal.addEventListener("abort", () => reject(init.signal.reason));
      });
    const client = makeClient(fetchImpl, { timeoutMs: 30, maxRetries: 0 });
    await expect(client.heartbeat(HB_REQ)).rejects.toThrow(/timeout/i);
  });

  it("sendLogs with an empty batch does not hit the network", async () => {
    const fetchImpl = vi.fn(async () => jsonResponse(200, {}));
    const client = makeClient(fetchImpl);
    await client.sendLogs([]);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("sendLogs posts a BARE array of LogChunk — the S0 wire shape (#222)", async () => {
    // Authority adjudication (v0.4-LOGS-1): the route parses
    // z.array(LogChunkSchema) composed verbatim from @ecf/contracts; the old
    // `{ chunks: [...] }` envelope existed nowhere in S0 and 400'd every batch.
    const seen: { url: string; body: unknown } = { url: "", body: null };
    const fetchImpl: FetchLike = async (url, init) => {
      seen.url = url;
      seen.body = JSON.parse(init.body);
      return jsonResponse(200, { accepted: 1, duplicates: 0 });
    };
    const client = makeClient(fetchImpl);
    const chunk = {
      job_id: "job-1", job_attempt: 1, lease_id: "lease-1", epoch: 1,
      seq: 0, stream: "stdout" as const, text: "hello", at: "2026-01-01T00:00:00Z",
    };
    await client.sendLogs([chunk]);
    expect(seen.url).toBe(`${CP_URL}/v1/agent/logs`);
    expect(Array.isArray(seen.body)).toBe(true); // NOT { chunks: [...] }
    expect(seen.body).toEqual([chunk]);
  });

  it("validates heartbeat responses against the contract schema", async () => {
    const fetchImpl: FetchLike = async () => jsonResponse(200, { ack: true }); // missing server_time
    const client = makeClient(fetchImpl);
    await expect(client.heartbeat(HB_REQ)).rejects.toThrow();
  });
});
