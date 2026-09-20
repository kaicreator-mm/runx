/**
 * HttpEcfLeaseClient against a stubbed fetch — pins the documented
 * control-plane REST contract (src/ecf-http.ts) so the integrator can see
 * exactly what the control plane must expose.
 */
import { describe, expect, it } from "vitest";
import { EcfError } from "@ecf/contracts";
import { buildBootstrap } from "../src/bootstrap.ts";
import { ECF_LEASE_ENDPOINTS, HttpEcfLeaseClient } from "../src/ecf-http.ts";
import type { AcquireAgentLeaseRequest } from "../src/types.ts";
import type { FetchInitLike, FetchLike, FetchResponseLike } from "../src/http.ts";

const BASE = "https://cp.example.com";

function res(status: number, body?: unknown): FetchResponseLike {
  const text = body === undefined ? "" : typeof body === "string" ? body : JSON.stringify(body);
  return { status, ok: status >= 200 && status < 300, text: async () => text };
}

interface RecordedCall {
  url: string;
  init?: FetchInitLike;
}

function stubFetch(
  handler: (call: RecordedCall) => Promise<FetchResponseLike> | FetchResponseLike,
): { fetchImpl: FetchLike; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const fetchImpl: FetchLike = async (url, init) => {
    const call: RecordedCall = { url, init };
    calls.push(call);
    return handler(call);
  };
  return { fetchImpl, calls };
}

const LEASE_WIRE = {
  lease_id: "l1",
  state: "Active",
  idle_since: "2026-09-20T11:50:00Z",
  created_at: "2026-09-20T11:00:00Z",
  agent_name: "ecf-wp-abcd1234",
  resource_class: "elastic",
};

function acquireReq(): AcquireAgentLeaseRequest {
  return {
    idempotency_key: "wp:2026092012:abc",
    agent_name: "ecf-wp-abcd1234",
    cpu: 2,
    memory_gib: 4,
    max_seconds: 3600,
    interruptible: true,
    isolation: "vm_or_trusted_pool",
    purpose: "woodpecker",
    bootstrap: buildBootstrap({
      woodpeckerServer: "https://wp.example.com",
      agentImage: `woodpeckerci/woodpecker-agent:v2.11.0@sha256:${"a".repeat(64)}`,
      agentName: "ecf-wp-abcd1234",
      token: "tok",
    }),
  };
}

describe("HttpEcfLeaseClient", () => {
  it("GETs {base}/v1/woodpecker/leases?purpose=woodpecker with Bearer auth (bare array)", async () => {
    const { fetchImpl, calls } = stubFetch(() => res(200, [LEASE_WIRE]));
    const client = new HttpEcfLeaseClient(BASE, "cp-admin-tok", fetchImpl);

    const leases = await client.listAgentLeases("woodpecker");

    expect(calls[0]?.url).toBe(`${BASE}/v1/woodpecker/leases?purpose=woodpecker`);
    expect(calls[0]?.init?.headers?.Authorization).toBe("Bearer cp-admin-tok");
    expect(leases).toEqual([
      {
        lease_id: "l1",
        state: "Active",
        idle_since: "2026-09-20T11:50:00Z",
        created_at: "2026-09-20T11:00:00Z",
        agent_name: "ecf-wp-abcd1234",
        resource_class: "elastic",
      },
    ]);
  });

  it("also accepts a {leases: [...]} envelope", async () => {
    const { fetchImpl } = stubFetch(() => res(200, { leases: [LEASE_WIRE] }));
    const client = new HttpEcfLeaseClient(BASE, "t", fetchImpl);
    const leases = await client.listAgentLeases("woodpecker");
    expect(leases).toHaveLength(1);
    expect(leases[0]?.lease_id).toBe("l1");
  });

  it("rejects malformed lease entries with EcfError(provider_error)", async () => {
    const { fetchImpl } = stubFetch(() => res(200, [{ lease_id: "x" }]));
    const client = new HttpEcfLeaseClient(BASE, "t", fetchImpl);
    await expect(client.listAgentLeases("woodpecker")).rejects.toMatchObject({ code: "provider_error" });
  });

  it("POSTs the acquire request to /v1/woodpecker/leases and returns {lease_id}", async () => {
    const { fetchImpl, calls } = stubFetch(() => res(200, { lease_id: "lease-9" }));
    const client = new HttpEcfLeaseClient(BASE, "t", fetchImpl);
    const req = acquireReq();

    const result = await client.acquireAgentLease(req);

    expect(result).toEqual({ lease_id: "lease-9" });
    expect(calls[0]?.url).toBe(`${BASE}${ECF_LEASE_ENDPOINTS.acquireAgentLease}`);
    expect(calls[0]?.init?.method).toBe("POST");
    const body = JSON.parse(calls[0]?.init?.body ?? "{}") as Record<string, unknown>;
    expect(body.idempotency_key).toBe(req.idempotency_key);
    expect(body.purpose).toBe("woodpecker");
    expect(body.max_seconds).toBe(3600);
    const bootstrap = body.bootstrap as Record<string, unknown>;
    expect(bootstrap.agent_token).toBe("tok");
    expect(bootstrap.agent_image_digest).toBe(`sha256:${"a".repeat(64)}`);
  });

  it("validates outbound acquire requests (EcfError validation)", async () => {
    const { fetchImpl } = stubFetch(() => res(200, { lease_id: "x" }));
    const client = new HttpEcfLeaseClient(BASE, "t", fetchImpl);
    const bad = { ...acquireReq(), idempotency_key: "" };
    await expect(client.acquireAgentLease(bad)).rejects.toMatchObject({ code: "validation" });
  });

  it("POSTs {reason} to /v1/leases/:id/release and accepts 204 with empty body", async () => {
    const { fetchImpl, calls } = stubFetch(() => res(204));
    const client = new HttpEcfLeaseClient(BASE, "t", fetchImpl);

    await client.releaseLease("lease-9", "idle_timeout");

    expect(calls[0]?.url).toBe(`${BASE}/v1/leases/lease-9/release`);
    expect(calls[0]?.init?.method).toBe("POST");
    expect(JSON.parse(calls[0]?.init?.body ?? "{}")).toEqual({ reason: "idle_timeout" });
  });

  it("treats 404 on release as success (§17.6 release idempotency)", async () => {
    const { fetchImpl } = stubFetch(() => res(404, "gone"));
    const client = new HttpEcfLeaseClient(BASE, "t", fetchImpl);
    await expect(client.releaseLease("lease-x", "idle_timeout")).resolves.toBeUndefined();
  });

  it("maps 401 to EcfError(unauthorized)", async () => {
    const { fetchImpl } = stubFetch(() => res(401, "nope"));
    const client = new HttpEcfLeaseClient(BASE, "bad", fetchImpl);
    try {
      await client.listAgentLeases("woodpecker");
      expect.unreachable("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(EcfError);
      expect((err as EcfError).code).toBe("unauthorized");
    }
  });

  it("retries 5xx on acquire (safe: idempotency_key dedupes, §17.1)", async () => {
    let n = 0;
    const { fetchImpl } = stubFetch(() => {
      n++;
      return n === 1 ? res(502, "bad gateway") : res(200, { lease_id: "lease-1" });
    });
    const client = new HttpEcfLeaseClient(BASE, "t", fetchImpl, { maxRetries: 2, retryBaseMs: 1, sleeper: async () => {} });

    const result = await client.acquireAgentLease(acquireReq());

    expect(result).toEqual({ lease_id: "lease-1" });
    expect(n).toBe(2);
  });

  it("requires a control-plane URL", () => {
    expect(() => new HttpEcfLeaseClient("", "t")).toThrowError(EcfError);
  });
});
