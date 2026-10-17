import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { observeV06ApprovedPublicEndpoint } from "../src/v06-public-endpoint-proof.ts";

const now = "2026-10-18T00:00:00Z";
const route = {
  exposure_id: "exp-a", service_id: "service-a",
  effective_tenant: "tenant-a", deployment_id: "deploy-a",
  visibility: "authenticated", protocol: "https",
  public_visibility_approved: false, policy_revision: "policy-a",
  generation: 2, lease_id: "lease-a", epoch: 3,
  owner_id: "owner-a", agent_incarnation_id: "inc-a",
  execution_id: "exec-a", route_target: "cell_ingress_guard",
  approved_cell_ingress_identity: "gateway-guard-a",
  private_target_ref: "cell-private:service-a",
  route_generation: 1, expires_at: "2030-10-18T00:00:00Z",
  receipt_nonce: "nonce-a",
};
const body = "healthy private app 123";
const expected_body_sha256 = createHash("sha256").update(body).digest("hex");
const endpoint = "https://gateway.example.com/e/exp-a/health";
const good = {
  route, endpoint, expected_body_sha256, now: () => now,
};

describe("CJ6 F04 truth of externally observed operator-approved HTTPS", () => {
  it("marks observed only after positive trusted HTTPS status and pinned bytes", async () => {
    const fetcher = vi.fn(async () => new Response(body, { status: 200 }));
    expect(await observeV06ApprovedPublicEndpoint({ ...good, fetcher }))
      .toEqual({ state: "OBSERVED", endpoint, route_generation: 1 });
    expect(fetcher).toHaveBeenCalledOnce();
    expect(fetcher).toHaveBeenCalledWith(endpoint, expect.objectContaining({ method: "GET", redirect: "manual", credentials: "omit" }));
  });
  it("rejects private/internal/plaintext endpoint before any fetch", async () => {
    const fetcher = vi.fn(async () => new Response(body));
    for (const bad of [
      "http://gateway.example.com/e/exp-a/health",
      "https://127.0.0.1/e/exp-a/health",
      "https://localhost/e/exp-a/health",
      "https://gateway.example.com/e/exp-b/health",
      "https://gateway.example.com:8443/e/exp-a/health",
      "https://gateway.example.com/e/exp-a/health?redirect=http://internal",
      "https://admin:secret@gateway.example.com/e/exp-a/health",
    ]) {
      expect((await observeV06ApprovedPublicEndpoint({ ...good, endpoint: bad, fetcher })).state)
        .toBe("UNAVAILABLE");
    }
    expect(fetcher).not.toHaveBeenCalled();
  });
  it("rejects 302, 403, 503, wrong body, expired route and transport outage", async () => {
    for (const response of [
      new Response(null, { status: 302, headers: { Location: "/login" } }),
      new Response("denied", { status: 403 }),
      new Response("offline", { status: 503 }),
      new Response("unexpected content", { status: 200 }),
    ]) {
      const result = await observeV06ApprovedPublicEndpoint({
        ...good, fetcher: async () => response,
      });
      expect(result.state).toBe("UNAVAILABLE");
    }
    expect((await observeV06ApprovedPublicEndpoint({
      ...good, route: { ...route, expires_at: "2026-10-17T00:00:00Z" },
      fetcher: async () => new Response(body),
    })).state).toBe("UNAVAILABLE");
    expect((await observeV06ApprovedPublicEndpoint({
      ...good, fetcher: async () => { throw new Error("dns failure"); },
    })).state).toBe("UNAVAILABLE");
  });
});
