import { describe, expect, it, vi } from "vitest";
import { makeHarness, TEST_DEPLOYMENT } from "./fakes.ts";

const SECRET = "server-owned-operator-secret-not-from-API-01";
const deployment = { tenant: "default", deployment_id: TEST_DEPLOYMENT };
const resolver = vi.fn(async (_ref: string) => null);

describe("CJ7 production CP operator ingress explicit lifecycle", () => {
  it("does not surface any listener on legacy/unqualified deployments", async () => {
    const h = makeHarness({ effectiveTenant: "default" }, {
      v06OperatorLoopback: {
        operator_bearer_secret: SECRET,
        resolveApprovedPrivateTarget: resolver,
      },
      v06CellIngressIdentity: "guard-one",
    });
    try {
      expect(h.cp.v06OperatorIngress).toBeNull();
    } finally { await h.cp.close(); }
  });
  it("requires explicit listen, binds only localhost, rejects second bind and drains on CP close", async () => {
    const h = makeHarness({ effectiveTenant: "default" }, {
      v06DeploymentDomain: deployment,
      v06OperatorLoopback: {
        operator_bearer_secret: SECRET,
        resolveApprovedPrivateTarget: resolver,
      },
      v06CellIngressIdentity: "guard-one",
    });
    const ingress = h.cp.v06OperatorIngress;
    if (ingress == null) throw new Error("trusted operator loopback missing");
    expect(ingress.address()).toBeNull();
    let closed = false;
    try {
      const port = await ingress.listenLoopback(0);
      expect(ingress.address()).toMatchObject({ address: "127.0.0.1", port });
      await expect(ingress.listenLoopback(0)).rejects.toThrow("already bound");
      const response = await fetch("http://127.0.0.1:" + port + "/e/unpublished/", {
        headers: { authorization: "Bearer " + SECRET },
      });
      expect(response.status).toBe(503);
      expect(resolver).not.toHaveBeenCalled();
      await h.cp.close();
      closed = true;
      await expect(fetch("http://127.0.0.1:" + port + "/e/unpublished/", {
        headers: { authorization: "Bearer " + SECRET },
      })).rejects.toThrow();
    } finally {
      if (!closed) await h.cp.close();
    }
  });
  it("closes safely if CP shutdown races an asynchronous operator bind", async () => {
    const h = makeHarness({ effectiveTenant: "default" }, {
      v06DeploymentDomain: deployment,
      v06OperatorLoopback: {
        operator_bearer_secret: SECRET,
        resolveApprovedPrivateTarget: resolver,
      },
      v06CellIngressIdentity: "guard-one",
    });
    const ingress = h.cp.v06OperatorIngress;
    if (ingress == null) throw new Error("missing operator ingress");
    const bind = ingress.listenLoopback(0);
    const shutdown = h.cp.close();
    await expect(bind).rejects.toThrow("shutting down");
    await shutdown;
    expect(ingress.address()).toBeNull();
    await expect(ingress.listenLoopback(0)).rejects.toThrow("shutting down");
  });

  it("never binds without an approved Cell identity or real ENV003 registry", async () => {
    const h = makeHarness({ effectiveTenant: "default" }, {
      v06DeploymentDomain: deployment,
      v06OperatorLoopback: {
        operator_bearer_secret: SECRET,
        resolveApprovedPrivateTarget: resolver,
      },
    });
    try { expect(h.cp.v06OperatorIngress).toBeNull(); }
    finally { await h.cp.close(); }
  });
});
