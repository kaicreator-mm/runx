import { describe, expect, it, vi } from "vitest";
import { makeHarness, TEST_DEPLOYMENT } from "./fakes.ts";
import type { SqliteStore } from "../src/store/sqlite.ts";

const principal = {
  principal_id: "cj6-operator", role: "operator" as const,
  authenticated_principal_tenant: "default",
  signed_assertion_tenant: "default",
  deployment_id: TEST_DEPLOYMENT, request_id: "request-cj6",
};
const intent = {
  kind: "service.setDesired" as const,
  request_id: "request-cj6", idempotency_key: "cj6-key",
  expected_revision: "1",
  input: {
    service_id: "svc-operator", environment_id: "env-missing",
    revision_id: "revision-missing", profile_ref: "server-approved-only",
  },
};
function rig(approved = false) {
  const resolve = vi.fn(async () => null);
  const h = makeHarness(
    { effectiveTenant: "default" },
    {
      v06DeploymentDomain: { tenant: "default", deployment_id: TEST_DEPLOYMENT },
      ...(approved ? { v06ApprovedServiceProfile: resolve } : {}),
    },
  );
  return { h, resolve };
}
describe("CJ6 source-composed Service START admission (no unqualified effects)", () => {
  it("keeps Service writes unsupported without a trusted operator execution profile registry", async () => {
    const { h } = rig(false);
    try {
      const a = await h.cp.v06CommandService!.command("http", principal, intent);
      const b = await h.cp.v06CommandService!.command("mcp", principal, intent);
      expect(a).toEqual({ status: "UNSUPPORTED" });
      expect(b).toEqual({ status: "UNSUPPORTED" });
      expect((h.store as SqliteStore).getV06ProductRecord({
        effective_tenant: "default", record_kind: "service", record_id: "svc-operator",
      })).toBeUndefined();
    } finally { await h.cp.close(); }
  });
  it("wires an operator-pinned profile but rejects nonexistent Environment before profile or queue effects", async () => {
    const { h, resolve } = rig(true);
    try {
      const result = await h.cp.v06CommandService!.command("http", principal, intent);
      expect(result.status).toBe("OK");
      if (result.status === "OK") expect(result.outcome.phase).toBe("FAILED");
      expect(resolve).not.toHaveBeenCalled();
      expect((h.store as SqliteStore).getV06ProductRecord({
        effective_tenant: "default", record_kind: "service", record_id: "svc-operator",
      })).toBeUndefined();
    } finally { await h.cp.close(); }
  });
  it("keeps unsigned and foreign principals out before even resolving an approved profile", async () => {
    const { h, resolve } = rig(true);
    try {
      await expect(h.cp.v06CommandService!.command("mcp", {
        ...principal, signed_assertion_tenant: "foreign",
      }, intent)).rejects.toThrow();
      await expect(h.cp.v06CommandService!.command("http", {
        ...principal, signed_assertion_tenant: null,
      }, intent)).rejects.toThrow();
      expect(resolve).not.toHaveBeenCalled();
    } finally { await h.cp.close(); }
  });
});
