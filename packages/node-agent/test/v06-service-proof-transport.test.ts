import { describe, expect, it, vi } from "vitest";
import { EnvironmentHttpTransport } from "../src/environment-runner.ts";
import type { V06AgentRunningProof } from "../src/v06-service-running-evidence.ts";

const evidence: V06AgentRunningProof = {
  service_id: "svc-exact", env_id: "env-exact",
  execution_id: "exec-exact", owner_id: "owner-exact",
  generation: 1, lease_id: "lease-exact", epoch: 2,
  agent_incarnation_id: "inc-exact", workload_container_id: "container-exact",
  enforcer_id: "enforcer-exact",
  checked_at: "2026-10-15T12:00:00Z",
  live_container_and_gate_verified: true,
};
describe("CJ6 transport sends inspected OCI evidence over same ENV003 Agent token", () => {
  it("posts immutable proof on the signed Agent transport and accepts only typed READY", async () => {
    const send = vi.fn(async (_url: Parameters<typeof fetch>[0], _init?: RequestInit) =>
      new Response(JSON.stringify({ state: "READY", revision: 2 }), { status: 200 }));
    const transport = new EnvironmentHttpTransport({
      controlPlaneUrl: "http://127.0.0.1:8787/",
      agentToken: "local-test-signed-agent-token",
      fetchFn: send as unknown as typeof fetch,
    });
    await transport.publishV06ServiceRunning(evidence);
    expect(send).toHaveBeenCalledOnce();
    const [url, init] = send.mock.calls[0]!;
    expect(url).toBe("http://127.0.0.1:8787/v1/agent/environment/service-running");
    expect(init?.method).toBe("POST");
    expect(init?.headers).toMatchObject({
      authorization: "Bearer local-test-signed-agent-token",
      "content-type": "application/json",
    });
    expect(JSON.parse(String(init?.body))).toEqual(evidence);
  });
  it("never accepts DENIED, invalid READY JSON or an unauthorized transport response", async () => {
    for (const response of [
      new Response(JSON.stringify({ state: "DENIED" }), { status: 200 }),
      new Response(JSON.stringify({ state: "READY", revision: "incorrect" }), { status: 200 }),
      new Response(JSON.stringify({ state: "READY" }), { status: 401 }),
    ]) {
      const transport = new EnvironmentHttpTransport({
        controlPlaneUrl: "http://127.0.0.1:8787",
        agentToken: "local-test-signed-agent-token",
        fetchFn: (async () => response) as unknown as typeof fetch,
      });
      await expect(transport.publishV06ServiceRunning(evidence)).rejects.toThrow();
    }
  });
});
