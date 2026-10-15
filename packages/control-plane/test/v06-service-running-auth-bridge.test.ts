import { describe, expect, it } from "vitest";
import { makeHarness, TEST_DEPLOYMENT } from "./fakes.ts";

const VALID_SHAPE = {
  service_id: "svc-one", env_id: "env-one", execution_id: "execution-one",
  owner_id: "owner-one", generation: 2, lease_id: "lease-one", epoch: 3,
  agent_incarnation_id: "inc-one", workload_container_id: "container-one",
  enforcer_id: "nft-one", checked_at: "2026-09-20T00:00:00Z",
  live_container_and_gate_verified: true,
};
function harness(withV06: boolean) {
  return makeHarness({ effectiveTenant: withV06 ? "default" : null }, {
    ...(withV06 ? {
      v06DeploymentDomain: { tenant: "default", deployment_id: TEST_DEPLOYMENT },
    } : {}),
  });
}
const ENDPOINT = "/v1/agent/environment/service-running";
describe("CJ6 ENV003 authenticated RUNNING evidence ingress source composition", () => {
  it("does not expose the evidence route in unqualified legacy deployments", async () => {
    const h = harness(false);
    try {
      const token = h.gateway.issueToken("agent-one", "lease-one", 3);
      const result = await h.api.inject({
        method: "POST", url: ENDPOINT, headers: { authorization: "Bearer " + token },
        payload: VALID_SHAPE,
      });
      expect(result.statusCode).toBe(404);
    } finally { await h.cp.close(); }
  });
  it("requires a genuine ENV003 Agent token; signed but not polled agent cannot promote Service", async () => {
    const h = harness(true);
    try {
      const token = h.gateway.issueToken("agent-one", "lease-one", 3);
      const unsigned = await h.api.inject({
        method: "POST", url: ENDPOINT, payload: VALID_SHAPE,
      });
      expect(unsigned.statusCode).not.toBe(200);
      const signed = await h.api.inject({
        method: "POST", url: ENDPOINT,
        headers: { authorization: "Bearer " + token }, payload: VALID_SHAPE,
      });
      expect(signed.statusCode).toBe(200);
      expect(signed.json()).toEqual({ state: "DENIED" });
    } finally { await h.cp.close(); }
  });
  it("strictly rejects false/missing workload inspection, extra caller authority and malformed epoch", async () => {
    const h = harness(true);
    try {
      const token = h.gateway.issueToken("agent-one", "lease-one", 3);
      for (const proof of [
        { ...VALID_SHAPE, live_container_and_gate_verified: false },
        { ...VALID_SHAPE, provider_secret: "attacker" },
        { ...VALID_SHAPE, epoch: -3 },
      ]) {
        const r = await h.api.inject({
          method: "POST", url: ENDPOINT,
          headers: { authorization: "Bearer " + token }, payload: proof,
        });
        expect(r.statusCode).toBe(200);
        expect(r.json()).toEqual({ state: "DENIED" });
      }
    } finally { await h.cp.close(); }
  });
});
