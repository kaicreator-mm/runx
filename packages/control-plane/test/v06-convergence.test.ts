import { afterEach, describe, expect, it } from "vitest";
import { sha256Hex, stableStringify } from "@ecf/contracts";
import type { ApplicationPrincipalSubject } from "@ecf/contracts";
import { applicationAssertionProof } from "../src/application-gateway.ts";
import { V06_ROUTE_PATHS } from "../src/api.ts";
import { makeHarness, makeSpec } from "./fakes.ts";
import type { Harness } from "./fakes.ts";

const SECRET = "x01-v06-shared-assertion-secret-0123456789";
const DOMAIN = { tenant: "test-deploy", deployment_id: "test-deploy" } as const;
const subject: ApplicationPrincipalSubject = {
  kind: "user", subject_id: "user-x01", username: "operator",
};

function envelope(input: {
  path: string;
  operationKey: string;
  request: unknown;
  field: "command" | "query";
  nonce: string;
  tenant?: string;
}) {
  const now = Date.now();
  const payload = {
    method: "POST",
    path: input.path,
    body_sha256: sha256Hex(stableStringify(input.request)),
    tenant: input.tenant ?? DOMAIN.tenant,
    role: "operator" as const,
    issued_at: new Date(now - 1_000).toISOString(),
    expires_at: new Date(now + 60_000).toISOString(),
    nonce: input.nonce,
    operation_key: input.operationKey,
  };
  return {
    assertion: {
      key_id: "application-assertion-v1",
      payload,
      proof: applicationAssertionProof(SECRET, payload, subject),
    },
    subject,
    [input.field]: input.request,
  };
}

describe("X01 v0.6 central convergence", () => {
  let h: Harness | null = null;
  afterEach(async () => {
    if (h != null) await h.cp.close();
    h = null;
  });

  it("keeps v0.6 disabled on legacy config and registers no v0.6 command route", async () => {
    h = makeHarness();
    expect(h.cp.v06CommandService).toBeNull();
    expect(h.cp.v06IngressCurrentness).toBeNull();
    const res = await h.api.inject({
      method: "POST", url: V06_ROUTE_PATHS.httpCommand, payload: {},
    });
    expect(res.statusCode).toBe(404);
  });

  it("fails closed when v0.6 is enabled without the shared assertion channel", async () => {
    h = makeHarness({}, { v06DeploymentDomain: DOMAIN });
    expect(h.cp.v06CommandService).not.toBeNull();
    const command = {
      kind: "job.submit" as const,
      request_id: "req-no-channel",
      idempotency_key: "cmd-no-channel",
      input: makeSpec({ job: { tenant: DOMAIN.tenant, idempotency_key: "job-no-channel" } }),
    };
    const res = await h.api.inject({
      method: "POST",
      url: V06_ROUTE_PATHS.httpCommand,
      payload: envelope({
        path: V06_ROUTE_PATHS.httpCommand,
        operationKey: "v06:http:command",
        request: command,
        field: "command",
        nonce: "nonce-no-channel",
      }),
    });
    expect(res.statusCode).toBe(503);
    expect(h.jobs.list()).toHaveLength(0);
  });

  it("HTTP and MCP share one command owner and preserve Job idempotency", async () => {
    h = makeHarness(
      { principalChannel: { secret: SECRET } },
      { v06DeploymentDomain: DOMAIN },
    );
    const command = {
      kind: "job.submit" as const,
      request_id: "req-parity",
      idempotency_key: "cmd-parity",
      input: makeSpec({ job: { tenant: DOMAIN.tenant, idempotency_key: "job-parity" } }),
    };
    const http = await h.api.inject({
      method: "POST",
      url: V06_ROUTE_PATHS.httpCommand,
      payload: envelope({
        path: V06_ROUTE_PATHS.httpCommand,
        operationKey: "v06:http:command",
        request: command,
        field: "command",
        nonce: "nonce-http-parity",
      }),
    });
    expect(http.statusCode).toBe(200);
    expect(http.json().phase).toBe("ADMITTED");

    const mcp = await h.api.inject({
      method: "POST",
      url: V06_ROUTE_PATHS.mcpCommand,
      payload: envelope({
        path: V06_ROUTE_PATHS.mcpCommand,
        operationKey: "v06:mcp:command",
        request: command,
        field: "command",
        nonce: "nonce-mcp-parity",
      }),
    });
    expect(mcp.statusCode).toBe(200);
    expect(mcp.json().resource_ref).toBe(http.json().resource_ref);
    expect(h.jobs.list()).toHaveLength(1);

    const query = {
      kind: "job.status" as const,
      resource_ref: http.json().resource_ref as string,
      limit: 50,
    };
    const queried = await h.api.inject({
      method: "POST",
      url: V06_ROUTE_PATHS.mcpQuery,
      payload: envelope({
        path: V06_ROUTE_PATHS.mcpQuery,
        operationKey: "v06:mcp:query",
        request: query,
        field: "query",
        nonce: "nonce-mcp-query",
      }),
    });
    expect(queried.statusCode).toBe(200);
    expect(queried.json().job.job_id).toBe(http.json().resource_ref);
  });

  it("rejects signed foreign tenant, tampered body and replay before a second effect", async () => {
    h = makeHarness(
      { principalChannel: { secret: SECRET } },
      { v06DeploymentDomain: DOMAIN },
    );
    const command = {
      kind: "job.submit" as const,
      request_id: "req-fence",
      idempotency_key: "cmd-fence",
      input: makeSpec({ job: { tenant: DOMAIN.tenant, idempotency_key: "job-fence" } }),
    };
    const foreign = await h.api.inject({
      method: "POST",
      url: V06_ROUTE_PATHS.httpCommand,
      payload: envelope({
        path: V06_ROUTE_PATHS.httpCommand,
        operationKey: "v06:http:command",
        request: command,
        field: "command",
        nonce: "nonce-foreign",
        tenant: "foreign-tenant",
      }),
    });
    expect(foreign.statusCode).toBe(403);
    expect(h.jobs.list()).toHaveLength(0);

    const signed = envelope({
      path: V06_ROUTE_PATHS.httpCommand,
      operationKey: "v06:http:command",
      request: command,
      field: "command",
      nonce: "nonce-tamper",
    });
    const tampered = structuredClone(signed);
    (tampered.command as typeof command).request_id = "req-tampered";
    const tamperRes = await h.api.inject({
      method: "POST", url: V06_ROUTE_PATHS.httpCommand, payload: tampered,
    });
    expect(tamperRes.statusCode).toBe(403);
    expect(h.jobs.list()).toHaveLength(0);

    const replayPayload = envelope({
      path: V06_ROUTE_PATHS.httpCommand,
      operationKey: "v06:http:command",
      request: command,
      field: "command",
      nonce: "nonce-replay",
    });
    const first = await h.api.inject({
      method: "POST", url: V06_ROUTE_PATHS.httpCommand, payload: replayPayload,
    });
    expect(first.statusCode).toBe(200);
    expect(h.jobs.list()).toHaveLength(1);
    const replay = await h.api.inject({
      method: "POST", url: V06_ROUTE_PATHS.httpCommand, payload: replayPayload,
    });
    expect(replay.statusCode).toBe(401);
    expect(h.jobs.list()).toHaveLength(1);
  });

  it("returns explicit UNSUPPORTED for an unwired high-level command instead of inventing authority", async () => {
    h = makeHarness(
      { principalChannel: { secret: SECRET } },
      { v06DeploymentDomain: DOMAIN },
    );
    const command = {
      kind: "exposure.publish" as const,
      request_id: "req-unsupported",
      idempotency_key: "cmd-unsupported",
      input: { exposure_id: "exp-01" },
    };
    const res = await h.api.inject({
      method: "POST",
      url: V06_ROUTE_PATHS.httpCommand,
      payload: envelope({
        path: V06_ROUTE_PATHS.httpCommand,
        operationKey: "v06:http:command",
        request: command,
        field: "command",
        nonce: "nonce-unsupported",
      }),
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      phase: "FAILED",
      error: { code: "UNSUPPORTED", safe_message: "unsupported operation" },
    });
  });
});
