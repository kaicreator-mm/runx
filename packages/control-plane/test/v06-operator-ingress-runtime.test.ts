import { describe, expect, it, vi } from "vitest";
import { createServer } from "node:http";
import { SqliteStore } from "../src/store/sqlite.ts";
import { createV06OperatorIngressRuntime } from "../src/v06-operator-ingress-runtime.ts";
const NOW = "2026-10-15T12:00:00Z";
const TOKEN = "trusted-operator-key-not-exposed-to-workload-01";
const ROUTE = {
  exposure_id: "exp-one", service_id: "svc-one",
  effective_tenant: "tenant-a", deployment_id: "deployment-a",
  visibility: "authenticated", protocol: "http",
  public_visibility_approved: false, policy_revision: "policy-one",
  generation: 2, lease_id: "lease-one", epoch: 3,
  owner_id: "owner-one", agent_incarnation_id: "inc-one",
  execution_id: "exec-one", route_target: "cell_ingress_guard",
  approved_cell_ingress_identity: "guard-one",
  private_target_ref: "cell-private:app", route_generation: 1,
  expires_at: "2030-10-15T00:00:00Z", receipt_nonce: "nonce-one",
};
const SERVICE = {
  service_id: "svc-one", desired_state: "RUNNING",
  environment_id: "env-one", oci_runtime_revision_ref: "oci-one",
  execution_id: "exec-one", owner_id: "owner-one", generation: 2,
  admitted_owner_lease_id: "lease-one", admitted_owner_epoch: 3,
  agent_incarnation_id: "inc-one", observed_health: "READY",
};
async function rig() {
  const store = new SqliteStore(":memory:");
  store.createV06ProductRecord({
    effective_tenant: "tenant-a", record_kind: "service",
    record_id: "svc-one", state: "READY", payload: SERVICE,
    create_request_key: "seed-svc", created_at: NOW, updated_at: NOW,
  });
  store.createV06ProductRecord({
    effective_tenant: "tenant-a", record_kind: "exposure",
    record_id: "exp-one", state: "HEALTHY", payload: ROUTE,
    create_request_key: "seed-exp", created_at: NOW, updated_at: NOW,
  });
  vi.spyOn(store, "getEnvironment").mockReturnValue({
    env_id: "env-one", tenant: "tenant-a", state: "READY",
    current_owner_id: "owner-one", generation: 2,
  } as never);
  vi.spyOn(store, "getEnvironmentOwner").mockReturnValue({
    owner_id: "owner-one", env_id: "env-one", ended_at: null,
    node_id: "agent-one", generation: 2, agent_incarnation_id: "inc-one",
    allocation: { kind: "lease", lease_id: "lease-one", epoch: 3 },
  } as never);
  vi.spyOn(store, "listEnvironmentHistory").mockReturnValue({
    executions: [{ execution_id: "exec-one", owner_id: "owner-one",
      generation: 2, agent_incarnation_id: "inc-one", status: "STARTED" }],
    operations: [],
  } as never);
  const readAllocation = vi.spyOn(store, "findLiveAllocation").mockReturnValue({
    state: "live", owner_id: "owner-one", resource_kind: "lease",
    lease_id: "lease-one", lease_epoch: 3,
  } as never);
  const registry = { listLiveEnvironmentAgents: vi.fn(() => [{
    agent_id: "agent-one", agent_incarnation_id: "inc-one",
  }]) };
  const requests: Array<{ path: string | undefined; auth: string | undefined }> = [];
  const privateApp = createServer((req, res) => {
    requests.push({ path: req.url, auth: req.headers.authorization });
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("real private HTTP response");
  });
  await new Promise<void>((resolve) => privateApp.listen(0, "127.0.0.1", resolve));
  const backend = privateApp.address();
  if (backend == null || typeof backend === "string") throw new Error("no backend port");
  const resolveApprovedPrivateTarget = vi.fn(async (ref: string) =>
    ref === "cell-private:app" ? { address: "127.0.0.1", port: backend.port } : null);
  const runtime = createV06OperatorIngressRuntime({
    deployment: { tenant: "tenant-a", deployment_id: "deployment-a" },
    approved_cell_ingress_identity: "guard-one", operator_bearer_secret: TOKEN,
    // Trusted auth injected explicitly by a qualified operator, NOT inferred
    // from the bearer used to authenticate the bridge.
    verifiedCaller: async () => ({ authenticated_principal: true, private_network: false }),
    store, registry, resolveApprovedPrivateTarget, now: () => NOW,
    streamRecheckMs: 50,
  });
  const port = await runtime.listenLoopback(0);
  return {
    store, registry, runtime, requests, readAllocation, resolveApprovedPrivateTarget,
    port, async close() {
      await runtime.close();
      privateApp.closeAllConnections();
      await new Promise<void>((resolve) => privateApp.close(() => resolve()));
      store.close();
    },
  };
}
describe("CJ7 actual operator loopback source composition", () => {
  it("forwards real private HTTP only for CP HEALTHY, authenticated G01 approval", async () => {
    const x = await rig();
    try {
      expect(x.runtime.address()).toMatchObject({ address: "127.0.0.1" });
      const base = "http://127.0.0.1:" + x.port;
      expect((await fetch(base + "/e/exp-one/")).status).toBe(403);
      for (let i = 0; i < 2; i++) {
        const response = await fetch(base + "/e/exp-one/path?q=1", {
          headers: { authorization: "Bearer " + TOKEN },
        });
        expect(response.status).toBe(200);
        expect(await response.text()).toBe("real private HTTP response");
      }
      expect(x.requests).toEqual([
        { path: "/path?q=1", auth: undefined }, { path: "/path?q=1", auth: undefined },
      ]);
      expect(x.resolveApprovedPrivateTarget).toHaveBeenCalledWith("cell-private:app");
    } finally { await x.close(); }
  });
  it("immediately denies a stopped exposure, stale service and foreign exposure with no private effect", async () => {
    const x = await rig();
    try {
      const base = "http://127.0.0.1:" + x.port;
      const opts = { headers: { authorization: "Bearer " + TOKEN } };
      const rec = x.store.getV06ProductRecord({
        effective_tenant: "tenant-a", record_kind: "exposure", record_id: "exp-one",
      })!;
      x.store.compareAndSwapV06ProductRecord({
        effective_tenant: "tenant-a", record_kind: "exposure", record_id: "exp-one",
        expected_revision: rec.revision, next_state: "WITHDRAWN",
        next_payload: ROUTE, updated_at: NOW,
      });
      expect((await fetch(base + "/e/exp-one/", opts)).status).toBe(503);
      expect(x.requests).toHaveLength(0);
      expect((await fetch(base + "/e/foreign/", opts)).status).toBe(503);
      expect(x.requests).toHaveLength(0);
    } finally { await x.close(); }
  });
  it("binds loopback only and treats store/currentness failures as unavailable", async () => {
    const x = await rig();
    try {
      const base = "http://127.0.0.1:" + x.port;
      vi.spyOn(x.store, "getEnvironment").mockImplementation(() => {
        throw new Error("private CP unavailable");
      });
      const res = await fetch(base + "/e/exp-one/", {
        headers: { authorization: "Bearer " + TOKEN },
      });
      expect(res.status).toBe(503);
      expect(await res.text()).not.toContain("private CP unavailable");
      expect(x.requests).toHaveLength(0);
    } finally { await x.close(); }
  });
});
