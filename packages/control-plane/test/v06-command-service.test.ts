import { describe, expect, it, vi } from "vitest";
import { createV06CommandService } from "../src/v06-command-service.ts";

const principal = {
  principal_id: "principal-01", role: "admin" as const,
  authenticated_principal_tenant: "tenant-a",
  signed_assertion_tenant: "tenant-a",
  deployment_id: "cell-01", request_id: "req-01",
};
const envelope = {
  kind: "job.submit", request_id: "req-01", idempotency_key: "idempo-01",
  input: { job_ref: "existing-job-01" },
};
function rig() {
  const calls: unknown[] = [];
  const handler = vi.fn(async (input: unknown) => {
    calls.push(input);
    return { operation_id: "op-01", phase: "ADMITTED" as const, observed_at: "2026-10-12T08:00:00Z" };
  });
  const service = createV06CommandService({
    deployment: { tenant: "tenant-a", deployment_id: "cell-01" },
    ports: { commands: { "job.submit": handler }, queries: {} },
  });
  return { service, handler, calls };
}
describe("A01 bounded CP-owned command/query facade", () => {
  it("HTTP and MCP dispatch the same handler/context/fingerprint", async () => {
    const { service, calls } = rig();
    const a = await service.command("http", principal, envelope);
    const b = await service.command("mcp", principal, envelope);
    expect(a.status).toBe("OK");
    expect(b.status).toBe("OK");
    expect(calls).toHaveLength(2);
    expect(calls[0]).toEqual(calls[1]);
    expect(calls[0]).toMatchObject({
      context: { effective_tenant: "tenant-a", tenant_source: "deployment", deployment_id: "cell-01" },
      input_fingerprint: expect.any(String),
    });
  });
  it("verified foreign tenant never reaches any effect handler", async () => {
    const { service, handler } = rig();
    await expect(service.command("mcp", {
      ...principal, signed_assertion_tenant: "foreign",
    }, envelope)).rejects.toThrow();
    expect(handler).not.toHaveBeenCalled();
  });
  it("forbids viewer mutations and unapproved commands", async () => {
    const { service, handler } = rig();
    const denied = await service.command("http", { ...principal, role: "viewer" }, envelope);
    expect(denied.status).toBe("DENIED");
    await expect(service.command("http", principal, {
      ...envelope, kind: "host.rawShell",
    })).rejects.toThrow();
    await expect(service.command("http", principal, {
      ...envelope, tenant: "foreign",
    })).rejects.toThrow();
    expect(handler).not.toHaveBeenCalled();
  });
  it("rejects foreign tenant nested in request, raw socket/secret, and unsigned assertion", async () => {
    const { service, handler } = rig();
    for (const input of [
      { build: { source: { tenant: "tenant-foreign" } } },
      { source: { tenant_id: "tenant-foreign" } },
      { socket: "/var/run/docker.sock" },
      { provider_secret: "inline-value" },
      { credentials: { apiKey: "inline-provider-secret" } },
    ]) {
      await expect(service.command("mcp", principal, {
        ...envelope, input,
      })).rejects.toThrow();
    }
    await expect(service.command("http", {
      ...principal, signed_assertion_tenant: null,
    }, envelope)).rejects.toThrow();
    expect(handler).not.toHaveBeenCalled();
  });

  it("permits an exactly matching nested tenant and an opaque credential reference", async () => {
    const { service, handler } = rig();
    const result = await service.command("http", principal, {
      ...envelope, input: { source: { tenant: "tenant-a" }, credential_ref: "secret-ref:opaque" },
    });
    expect(result.status).toBe("OK");
    expect(handler).toHaveBeenCalledOnce();
  });

  it("Docker-style facade exposes only bounded supported Job commands", async () => {
    const { service, handler } = rig();
    const unsupported = await service.command("docker", principal, {
      ...envelope, kind: "service.stop",
    });
    expect(unsupported.status).toBe("UNSUPPORTED");
    expect(handler).not.toHaveBeenCalled();
  });
  it("missing handler is unavailable as unsupported, not silently executed", async () => {
    const { service, handler } = rig();
    const r = await service.command("http", principal, {
      ...envelope, kind: "exposure.publish",
    });
    expect(r.status).toBe("UNSUPPORTED");
    expect(handler).not.toHaveBeenCalled();
  });
});
