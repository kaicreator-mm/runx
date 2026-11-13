import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CHK001_CONTRACT_VERSION, WORKSPACE_CONTRACT_VERSION } from "@ecf/contracts";
import { createAdminServer } from "../src/server.ts";
import { createAdminAuthPolicy } from "../src/auth-policy.ts";
import type { ApplicationInvokeRequest, ApplicationInvokeResponse } from "../src/application-api.ts";

const API_VERSION = "0.4.0-api001-r1";

function checkpoint(envId = "env-1", tenant = "default") {
  return {
    contract_version: CHK001_CONTRACT_VERSION,
    checkpoint_id: "cp-1",
    tenant,
    env_id: envId,
    checkpoint_revision: 1,
    workspace_contract_version: WORKSPACE_CONTRACT_VERSION,
    runtime: { revision_id: "rev-1", platform: "linux/amd64", manifest_digest: `sha256:${"a".repeat(64)}` },
    archive: {
      sha256: "b".repeat(64), size_bytes: 128,
      object_ref: { storage_key: "checkpoint/archive", version_id: null }
    },
    manifest: {
      sha256: "c".repeat(64), size_bytes: 64, entry_count: 1,
      object_ref: { storage_key: "checkpoint/manifest", version_id: null }
    },
    produced_by: { op_id: "op-save-1", owner_id: "owner-1", generation: 1, state_version: 2 },
    committed_at: "2026-11-04T00:00:00.000Z"
  };
}

function summary(envId = "env-1", tenant = "default") {
  return {
    api_version: API_VERSION,
    env_id: "env-1",
    checkpoint: { status: "current", current_checkpoint: checkpoint(envId, tenant) }
  };
}

function artifact(durableRef = "checkpoint:cp-1", signedUrl = "https://storage.invalid/archive?signature=SHORT_LIVED") {
  return {
    api_version: API_VERSION,
    durable_ref: durableRef,
    signed_url: signedUrl,
    expires_at: new Date(Date.now() + 60_000).toISOString()
  };
}

interface Harness {
  app: Awaited<ReturnType<typeof createAdminServer>>["app"];
  store: Awaited<ReturnType<typeof createAdminServer>>["store"];
  invoke: ReturnType<typeof vi.fn>;
  cookie: string;
  dir: string;
}

async function startHarness(
  script: (request: ApplicationInvokeRequest) => ApplicationInvokeResponse | Promise<ApplicationInvokeResponse>
): Promise<Harness> {
  const dir = mkdtempSync(join(tmpdir(), "runx-env-v2-evidence-"));
  const { app, store } = createAdminServer({
    dbPath: join(dir, "admin.sqlite"),
    bootstrapPassword: "env-v2-password",
    applicationAssertionSecret: "env-v2-assertion-channel-secret",

    effectiveTenant: "default"
  });
  const invoke = vi.fn(async (request: ApplicationInvokeRequest): Promise<ApplicationInvokeResponse> => script(request));
  vi.stubGlobal("fetch", vi.fn(async (_input: unknown, init?: RequestInit) => {
    const envelope = JSON.parse(String(init?.body)) as {
      assertion: { payload: { operation_key: string } };
      principal: { tenant: string; role: string; subject?: unknown };
      request: { method: string; path: string; body?: string };
      query?: string;
    };
    const result = await invoke({
      method: envelope.request.method as "GET" | "POST",
      path: envelope.request.path,
      body: envelope.request.body,
      query: envelope.query,
      operationKey: envelope.assertion.payload.operation_key,
      effectiveTenant: envelope.principal.tenant,
      principal: {
        role: envelope.principal.role as "viewer" | "operator" | "admin",
        tenant: envelope.principal.tenant,
        subject: envelope.principal.subject as { kind: "user"; subject_id: string; username?: string | null },
      },
    });
    return new Response(JSON.stringify(result.body), { status: result.status, headers: { "content-type": "application/json" } });
  }));
  await app.ready();
  const login = await app.inject({
    method: "POST", url: "/api/v2/admin/login", headers: { origin: "http://localhost:80" },
    payload: { username: "admin", password: "env-v2-password" }
  });
  const cookie = String(login.headers["set-cookie"]).split(";")[0]!;
  return { app, store, invoke, cookie, dir };
}

async function stopHarness(h: Harness): Promise<void> {
  h.store.close();
  await h.app.close();
  rmSync(h.dir, { recursive: true, force: true });
}

afterEach(() => vi.restoreAllMocks());

describe("SEP04-B checkpoint artifact provenance and bounded access", () => {
  it("binds transient access to the current tenant/env/checkpoint and preserves no-store", async () => {
    const h = await startHarness(async ({ path }) => {
      if (path === "/api/v1/environments/env-1/checkpoint") {
        return { status: 200, body: { ok: true, result: summary() } };
      }
      if (path === "/api/v1/environments/env-1/checkpoint/artifact") {
        return { status: 200, body: { ok: true, result: artifact() } };
      }
      return {
        status: 503,
        body: { ok: false, error: { code: "unavailable", message: "unexpected", operation_id: null, retryable: true } }
      };
    });
    try {
      const anonymous = await h.app.inject({ method: "GET", url: "/api/v2/admin/environments/env-1/checkpoint/artifact" });
      expect(anonymous.statusCode).toBe(401);
      expect(h.invoke).not.toHaveBeenCalled();
      const response = await h.app.inject({
        method: "GET", url: "/api/v2/admin/environments/env-1/checkpoint/artifact", headers: { cookie: h.cookie }
      });
      expect(response.statusCode).toBe(200);
      expect(response.headers["cache-control"]).toBe("no-store");
      expect(response.json()).toMatchObject({
        ok: true,
        checkpoint_id: "cp-1",
        artifact: { durable_ref: "checkpoint:cp-1", signed_url: "https://storage.invalid/archive?signature=SHORT_LIVED" }
      });
      expect(h.invoke.mock.calls.map((call) => (call[0] as ApplicationInvokeRequest).operationKey)).toEqual([
        "checkpoint:read", "transient-evidence:read",
      ]);
      expect(h.store.listAudit().filter((entry) => JSON.stringify(entry).includes("SHORT_LIVED"))).toHaveLength(0);
    } finally {
      await stopHarness(h);
    }
  });

  it("refuses foreign/mismatched/expired artifact access without leaking signed credentials", async () => {
    let summaryResult: unknown = summary();
    let artifactResult: unknown = artifact();
    const h = await startHarness(async ({ path }) => {
      if (path === "/api/v1/environments/env-1/checkpoint") {
        return { status: 200, body: { ok: true, result: summaryResult } };
      }
      if (path === "/api/v1/environments/env-1/checkpoint/artifact") {
        return { status: 200, body: { ok: true, result: artifactResult } };
      }
      return {
        status: 503,
        body: { ok: false, error: { code: "unavailable", message: "unexpected", operation_id: null, retryable: true } }
      };
    });
    const get = () => h.app.inject({
      method: "GET", url: "/api/v2/admin/environments/env-1/checkpoint/artifact", headers: { cookie: h.cookie }
    });
    try {
      summaryResult = summary("env-other");
      const foreign = await get();
      expect(foreign.statusCode).toBe(503);
      expect(foreign.json().error.code).toBe("object_mismatch");
      expect(h.invoke).toHaveBeenCalledTimes(1);

      summaryResult = summary("env-1", "foreign");
      const foreignTenant = await get();
      expect(foreignTenant.statusCode).toBe(503);
      expect(foreignTenant.json().error.code).toBe("tenant_mismatch");
      expect(h.invoke).toHaveBeenCalledTimes(2);

      summaryResult = summary();
      artifactResult = artifact("checkpoint:cp-other", "https://storage.invalid/archive?signature=DO_NOT_LEAK");
      const mismatch = await get();
      expect(mismatch.statusCode).toBe(503);
      expect(mismatch.json().error.code).toBe("object_mismatch");
      expect(JSON.stringify(mismatch.json())).not.toContain("DO_NOT_LEAK");

      artifactResult = {
        ...artifact(),
        signed_url: "https://user:password@storage.invalid/archive?signature=DO_NOT_LEAK"
      };
      const userinfo = await get();
      expect(userinfo.statusCode).toBe(503);
      expect(userinfo.json().error.code).toBe("invalid_authority_response");
      expect(JSON.stringify(userinfo.json())).not.toContain("DO_NOT_LEAK");

      artifactResult = artifact("checkpoint:cp-1", "http://storage.invalid/archive?signature=REMOTE_HTTP");
      const remoteHttp = await get();
      expect(remoteHttp.statusCode).toBe(503);
      expect(remoteHttp.json().error.code).toBe("invalid_authority_response");
      expect(JSON.stringify(remoteHttp.json())).not.toContain("REMOTE_HTTP");

      artifactResult = artifact("checkpoint:cp-1", "http://127.0.0.1:8333/archive?signature=LOCAL");
      const loopbackHttp = await get();
      expect(loopbackHttp.statusCode).toBe(200);
      expect(loopbackHttp.json().artifact.signed_url).toContain("127.0.0.1");

      artifactResult = { ...artifact(), expires_at: new Date(Date.now() - 1000).toISOString() };
      const expired = await get();
      expect(expired.statusCode).toBe(503);
      expect(expired.json().error.code).toBe("invalid_authority_response");
    } finally {
      await stopHarness(h);
    }
  });
});

describe("SEP04-B execution evidence safety", () => {
  it("rejects signed output references and oversized logs instead of projecting unsafe evidence", async () => {
    let stdoutRef: string | null = "ref://stdout";
    let logText = "safe";
    const execution = {
      execution_id: "exec-1", env_id: "env-1", owner_id: "owner-1", generation: 1,
      agent_incarnation_id: "agent-1", op_id: "op-exec-1",
      spec: { command: ["echo", "safe"], timeout_seconds: 60, side_effects: "none", env: {}, workdir: null },
      status: "TERMINAL", gate_id: null, stderr_ref: null, result: { exitCode: 0 }
    };
    const h = await startHarness(async ({ path }) => {
      if (path === "/api/v1/environments/env-1/executions/exec-1") {
        return {
          status: 200,
          body: {
            ok: true,
            result: {
              api_version: API_VERSION,
              execution: { ...execution, stdout_ref: stdoutRef },
              outcome: { operation_id: "op-exec-1", state: "succeeded", terminal: true, error: null }
            }
          }
        };
      }
      if (path === "/api/v1/environments/env-1/executions/exec-1/logs") {
        return {
          status: 200,
          body: {
            ok: true,
            result: {
              api_version: API_VERSION, env_id: "env-1", execution_id: "exec-1",
              entries: [{ at: "2026-11-04T00:00:00.000Z", stream: "stdout", text: logText }]
            }
          }
        };
      }
      return {
        status: 503,
        body: { ok: false, error: { code: "unavailable", message: "unexpected", operation_id: null, retryable: true } }
      };
    });
    try {
      stdoutRef = "https://storage.invalid/stdout?signature=DO_NOT_LEAK";
      const signedRef = await h.app.inject({
        method: "GET", url: "/api/v2/admin/environments/env-1/executions/exec-1", headers: { cookie: h.cookie }
      });
      expect(signedRef.statusCode).toBe(503);
      expect(signedRef.json().error.code).toBe("invalid_authority_response");
      expect(JSON.stringify(signedRef.json())).not.toContain("DO_NOT_LEAK");

      logText = "x".repeat(65_537);
      const oversized = await h.app.inject({
        method: "GET", url: "/api/v2/admin/environments/env-1/executions/exec-1/logs", headers: { cookie: h.cookie }
      });
      expect(oversized.statusCode).toBe(503);
      expect(oversized.json().error.code).toBe("invalid_authority_response");
    } finally {
      await stopHarness(h);
    }
  });
});
