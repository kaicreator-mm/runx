import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { loadConfig } from "../src/config.ts";
import { buildSystem } from "../src/compose.ts";

const SECRET = "trusted-operator-bearer-secret-with-32-plus-characters";
const guard = "approved-cell-guard";
const binding = {
  operator_bearer_secret: SECRET,
  resolveApprovedPrivateTarget: async (ref: string) =>
    ref === "cell-private:approved-app" ? { address: "127.0.0.1", port: 18080 } : null,
};

function rig(ingress: Record<string, unknown> = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), "ecf-operator-publish-"));
  const config = loadConfig("", {}, {
    tenant: "default",
    dbPath: path.join(dir, "ecf.sqlite"),
    v06: {
      ingress: {
        enabled: true, provider: "operator_proxy", providerProfileRef: "operator-one",
        approvedCellIngressIdentityRef: guard, publicExposureEnabled: false,
        ...ingress,
      },
    },
  }).config;
  const provider = vi.fn(async () => null);
  const exposure = {
    approval: {
      exposure_id: "exposure-approved", service_id: "service-approved",
      deployment_id: config.deployment, effective_tenant: "default",
      visibility: "authenticated" as const, protocol: "https" as const,
      public_visibility_approved: false, policy_revision: "policy-approved",
      approved_cell_ingress_identity: guard,
      private_target_ref: "cell-private:approved-app",
      route_generation: 1, expires_at: "2035-01-01T00:00:00Z",
      receipt_nonce: "nonce-operator-one",
    },
    ensureVerifiedOperatorIngress: provider,
  };
  return { config, binding, exposure, provider, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

describe("CJ7 trusted CLI-to-CP Exposure publication", () => {
  it("is disabled without any trusted runtime callback; never publishes from regular buildSystem", async () => {
    const x = rig();
    const system = buildSystem(x.config, { env: {} });
    try {
      expect(system.cp.v06OperatorExposure).toBeNull();
      expect(system.cp.v06OperatorIngress).toBeNull();
      expect(() => system.publishApprovedV06Exposure()).toThrow("requires a live approved loopback");
    } finally { await system.dispose(); x.cleanup(); }
  });

  it("rejects a callback without a qualified operator loopback and rejects public config downgrade", () => {
    const x = rig();
    try {
      expect(() => buildSystem(x.config, { env: {}, v06OperatorExposure: x.exposure }))
        .toThrow("requires an approved live-loopback deployment");
      expect(() => buildSystem(x.config, {
        env: {}, v06OperatorLoopback: x.binding,
        v06OperatorExposure: {
          ...x.exposure,
          approval: { ...x.exposure.approval, visibility: "public" as const, public_visibility_approved: true },
        },
      })).toThrow("requires an approved live-loopback deployment");
    } finally { x.cleanup(); }
  });

  it("does not call provider without explicit listen and blocks missing READY Service after listen", async () => {
    const x = rig();
    const system = buildSystem(x.config, {
      env: {}, v06OperatorLoopback: x.binding, v06OperatorExposure: x.exposure,
    });
    try {
      expect(system.cp.v06OperatorExposure).not.toBeNull();
      expect(x.provider).not.toHaveBeenCalled();
      expect(() => system.publishApprovedV06Exposure()).toThrow("requires a live approved loopback");
      expect(x.provider).not.toHaveBeenCalled();
      const ingress = system.cp.v06OperatorIngress;
      if (ingress == null) throw new Error("qualified loopback must be exposed");
      const port = await ingress.listenLoopback(0);
      expect(ingress.address()).toMatchObject({ address: "127.0.0.1", port });
      const result = await system.publishApprovedV06Exposure();
      expect(result.state).toBe("BLOCKED");
      expect(x.provider).not.toHaveBeenCalled();
    } finally { await system.dispose(); x.cleanup(); }
  });
});
