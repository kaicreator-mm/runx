import { afterEach, describe, expect, it, vi } from "vitest";
import { BuildRequestSchema, RuntimeRefSchema, sha256Hex, stableStringify } from "@ecf/contracts";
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

  it("rejects a direct CP v0.6 domain that is missing or mismatched from configured effective tenant", () => {
    expect(() => makeHarness({}, { v06DeploymentDomain: DOMAIN }))
      .toThrow(/must exactly match configured effective tenant/);
    expect(() => makeHarness(
      { effectiveTenant: "other-tenant" },
      { v06DeploymentDomain: DOMAIN },
    )).toThrow(/must exactly match configured effective tenant/);
    expect(() => makeHarness(
      { deployment: "other-deployment", effectiveTenant: DOMAIN.tenant },
      { v06DeploymentDomain: DOMAIN },
    )).toThrow(/must exactly match configured effective tenant/);
  });

  it("fails closed when v0.6 is enabled without the shared assertion channel", async () => {
    h = makeHarness({ effectiveTenant: DOMAIN.tenant }, { v06DeploymentDomain: DOMAIN });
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
      { effectiveTenant: DOMAIN.tenant, principalChannel: { secret: SECRET } },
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
    expect(http.json()).toMatchObject({ status: "OK", outcome: { phase: "ADMITTED" } });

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
    expect(mcp.json().outcome.resource_ref).toBe(http.json().outcome.resource_ref);
    expect(h.jobs.list()).toHaveLength(1);

    const query = {
      kind: "job.status" as const,
      resource_ref: http.json().outcome.resource_ref as string,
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
    expect(queried.json().result.job.job_id).toBe(http.json().outcome.resource_ref);
  });

  it("CJ1 build.status uses one tenant-scoped Store owner across HTTP/MCP without leaking private build authority", async () => {
    h = makeHarness(
      { effectiveTenant: DOMAIN.tenant, principalChannel: { secret: SECRET } },
      { v06DeploymentDomain: DOMAIN },
    );
    const createOperation = (id: string, tenant: string) => {
      const request = BuildRequestSchema.parse({
        request_id: `req-${id}`,
        source: {
          source_id: `src-${id}`,
          tenant,
          context_ref: `private/contexts/${id}.tar`,
          context_hash: "context-hash-a",
          dockerfile_path: "Dockerfile",
          uploaded_by: "operator",
          source_revision: "git-abc",
        },
        target: null,
        args: { NODE_ENV: "production" },
        platform: "linux/amd64",
        secrets: [],
      });
      h!.store.claimBuildOperation({
        operationId: id,
        tenant,
        requestKey: `key-${id}`,
        inputHash: `hash-${id}`,
        operationToken: `SECRET-OPERATION-TOKEN-${id}`,
        source: request.source,
        request,
        createdAt: "2026-10-13T00:00:00.000Z",
      });
    };
    createOperation("build-owned", DOMAIN.tenant);
    createOperation("build-foreign", "other-tenant");

    const query = { kind: "build.status", resource_ref: "build-owned", limit: 50 };
    const http = await h.api.inject({
      method: "POST",
      url: V06_ROUTE_PATHS.httpQuery,
      payload: envelope({
        path: V06_ROUTE_PATHS.httpQuery,
        operationKey: "v06:http:query",
        request: query,
        field: "query",
        nonce: "cj1-http-build-read",
      }),
    });
    const mcp = await h.api.inject({
      method: "POST",
      url: V06_ROUTE_PATHS.mcpQuery,
      payload: envelope({
        path: V06_ROUTE_PATHS.mcpQuery,
        operationKey: "v06:mcp:query",
        request: query,
        field: "query",
        nonce: "cj1-mcp-build-read",
      }),
    });
    expect(http.statusCode).toBe(200);
    expect(mcp.statusCode).toBe(200);
    const visible = {
      operation_id: "build-owned",
      phase: "REQUESTED",
      created_at: "2026-10-13T00:00:00.000Z",
      updated_at: "2026-10-13T00:00:00.000Z",
    };
    expect(http.json()).toEqual({ status: "OK", result: visible });
    expect(mcp.json()).toEqual({ status: "OK", result: visible });
    const json = JSON.stringify(http.json()) + JSON.stringify(mcp.json());
    for (const forbidden of ["SECRET-OPERATION-TOKEN", "private/contexts/", "context_hash", "request_key", "backend_result", "private_evidence_ref"]) {
      expect(json).not.toContain(forbidden);
    }

    const foreign = await h.api.inject({
      method: "POST",
      url: V06_ROUTE_PATHS.mcpQuery,
      payload: envelope({
        path: V06_ROUTE_PATHS.mcpQuery,
        operationKey: "v06:mcp:query",
        request: { ...query, resource_ref: "build-foreign" },
        field: "query",
        nonce: "cj1-mcp-foreign-read",
      }),
    });
    expect(foreign.statusCode).toBe(200);
    expect(foreign.json()).toEqual({ status: "OK", result: null });
    // A read projection must not enqueue privileged Job, runtime or provider work.
    expect(h.jobs.list()).toHaveLength(0);
  });

  it("CJ1 READY projection exposes only verified same-tenant JobSpec.runtime digest", async () => {
    h = makeHarness(
      { effectiveTenant: DOMAIN.tenant, principalChannel: { secret: SECRET } },
      { v06DeploymentDomain: DOMAIN },
    );
    const request = BuildRequestSchema.parse({
      request_id: "req-ready",
      source: {
        source_id: "src-ready", tenant: DOMAIN.tenant,
        context_ref: "private/context-ready.tar",
        context_hash: "sha256:" + "b".repeat(64),
        dockerfile_path: "Dockerfile", uploaded_by: "operator",
      },
      target: null, args: {}, platform: "linux/amd64", secrets: [],
    });
    h.store.claimBuildOperation({
      operationId: "build-ready", tenant: DOMAIN.tenant,
      requestKey: "key-ready", inputHash: "fingerprint-ready",
      operationToken: "PRIVATE_BUILD_TOKEN",
      source: request.source, request, createdAt: "2026-10-13T00:00:00.000Z",
    });
    const originalRead = h.store.getBuildOperation.bind(h.store);
    vi.spyOn(h.store, "getBuildOperation").mockImplementation((id) => {
      const found = originalRead(id);
      return id === "build-ready" && found != null
        ? { ...found, state: "READY" as const } : found;
    });
    const revision = {
      tenant: DOMAIN.tenant, build_id: "build-ready",
      state: "READY", revision_id: "ready-revision-1",
      publication: { complete: true, platform_verified: true, verified_at: "2026-10-13T00:00:00.000Z" },
      repository: "registry.example/tenant/runtime",
      manifest_digest: "sha256:" + "a".repeat(64),
      build_token: "SECRET_REVISION_BUILD_TOKEN",
      provenance_ref: "private/provenance/source",
      evidence_ref: "private/evidence/receipt",
    } as unknown as ReturnType<typeof h.store.listRevisions>[number];
    const list = vi.spyOn(h.store, "listRevisions").mockReturnValue([revision]);
    const query = async (resource_ref: string, nonce: string) => {
      const q = { kind: "build.status", resource_ref, limit: 50 };
      const response = await h!.api.inject({
        method: "POST", url: V06_ROUTE_PATHS.mcpQuery,
        payload: envelope({
          path: V06_ROUTE_PATHS.mcpQuery,
          operationKey: "v06:mcp:query",
          request: q, field: "query", nonce,
        }),
      });
      expect(response.statusCode).toBe(200);
      return response.json();
    };
    const ready = await query("build-ready", "ready-digest-good");
    const ref = ready.result.runtime_ref;
    expect(RuntimeRefSchema.parse(ref)).toEqual({
      image: "registry.example/tenant/runtime", digest: "sha256:" + "a".repeat(64),
    });
    expect(ready.result.revision_id).toBe("ready-revision-1");
    for (const forbidden of [
      "PRIVATE_BUILD_TOKEN", "SECRET_REVISION_BUILD_TOKEN",
      "private/context", "private/provenance", "private/evidence",
      "backend_result", "operation_token",
    ]) expect(JSON.stringify(ready)).not.toContain(forbidden);
    list.mockReturnValue([{
      ...revision, publication: { complete: false, platform_verified: false },
    }]);
    const unverified = await query("build-ready", "ready-digest-unverified");
    expect(unverified.result).not.toHaveProperty("runtime_ref");
    list.mockReturnValue([{
      ...revision, tenant: "foreign-tenant",
    }]);
    const foreign = await query("build-ready", "ready-digest-foreign");
    expect(foreign.result).not.toHaveProperty("runtime_ref");
    list.mockReturnValue([revision, revision]);
    const ambiguous = await query("build-ready", "ready-digest-duplicate");
    expect(ambiguous.result).not.toHaveProperty("runtime_ref");
    expect(h.jobs.list()).toHaveLength(0);
  });

  it("rejects signed foreign tenant, tampered body and replay before a second effect", async () => {
    h = makeHarness(
      { effectiveTenant: DOMAIN.tenant, principalChannel: { secret: SECRET } },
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
    const tampered = { ...signed, command: { ...command, request_id: "req-tampered" } };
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
      { effectiveTenant: DOMAIN.tenant, principalChannel: { secret: SECRET } },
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
    expect(res.json()).toEqual({ status: "UNSUPPORTED" });
  });
});
