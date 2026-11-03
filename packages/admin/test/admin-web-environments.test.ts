import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAdminServer } from "../src/server.ts";
import { createAdminAuthPolicy } from "../src/auth-policy.ts";
import { registerEnvironmentsV2Routes } from "../src/api-v2/environments/registrar.ts";

const API_VERSION = "0.4.0-api001-r1";
const FIXED_EXCLUSIONS = [
  "uid", "gid", "acl", "xattr", "timestamps", "hard_link_identity",
  "outside_root", "rootfs", "memory", "process", "foreign_mounts",
];

function makeEnvView(envId: string, tenant = "default", overrides: Record<string, unknown> = {}) {
  return {
    environment: {
      env_id: envId, tenant, revision_id: "rev-1",
      workspace_contract: { root: "/workspace", contract_version: "v1" },
      compute: { cpu: 2, memory_gib: 4, max_seconds: 3600 },
      state: "READY", generation: 1, state_version: 2,
      current_owner_id: null, current_checkpoint_id: null,
      next_checkpoint_revision: 1, active_operation_id: null, deleted_at: null,
    },
    owner: null,
    allocation: { allocated: false, allocation: null },
    checkpoint: { status: "absent", current_checkpoint: null },
    purge_pending: false,
    workspace: { root: "/workspace", excluded_metadata: FIXED_EXCLUSIONS },
    allocation_release_ambiguous: null,
    ...overrides,
  };
}

interface Harness {
  app: Awaited<ReturnType<typeof createAdminServer>>["app"];
  store: Awaited<ReturnType<typeof createAdminServer>>["store"];
  invoke: ReturnType<typeof vi.fn>;
  cookie: string;
  csrf: string;
  dir: string;
}

async function startHarness(
  script: (request: { operationKey: string; method: string; path: string; body?: string }) =>
    | { status: number; body: unknown }
    | Promise<{ status: number; body: unknown }>,
): Promise<Harness> {
  const dir = mkdtempSync(join(tmpdir(), "runx-env-v2-"));
  const { app, store } = createAdminServer({
    dbPath: join(dir, "admin.sqlite"),
    bootstrapPassword: "env-v2-password",
    enableAdminWebJsonRoutes: true,
    effectiveTenant: "default",
  });
  const invoke = vi.fn(async (request: { operationKey: string; method: string; path: string; body?: string }) => {
    const scripted = await script(request);
    return scripted;
  });
  registerEnvironmentsV2Routes(app, createAdminAuthPolicy(store), { authority: { invoke } });
  await app.ready();
  const login = await app.inject({
    method: "POST", url: "/api/v2/admin/login",
    headers: { origin: "http://localhost:80" },
    payload: { username: "admin", password: "env-v2-password" },
  });
  expect(login.statusCode).toBe(200);
  const cookie = String(login.headers["set-cookie"]).split(";")[0]!;
  const boot = await app.inject({ method: "GET", url: "/api/v2/admin/bootstrap", headers: { cookie } });
  const csrf = boot.json().csrfToken as string;
  return { app, store, invoke, cookie, csrf, dir };
}

async function stopHarness(h: Harness): Promise<void> {
  h.store.close();
  await h.app.close();
  rmSync(h.dir, { recursive: true, force: true });
}

afterEach(() => vi.restoreAllMocks());

describe("SEP04-B environments v2: schema, list/detail reads and route uniqueness", () => {
  it("serves form schemas to viewers and rejects unknown query params (no cross-tenant selection)", async () => {
    const h = await startHarness(async () => ({
      status: 200, body: { ok: true, result: { api_version: API_VERSION, environments: [] } },
    }));
    const { app, invoke, cookie } = h;
    try {
      const anon = await app.inject({ method: "GET", url: "/api/v2/admin/environments/schema" });
      expect(anon.statusCode).toBe(401);
      const schema = await app.inject({ method: "GET", url: "/api/v2/admin/environments/schema", headers: { cookie } });
      expect(schema.statusCode).toBe(200);
      const body = schema.json();
      expect(body).toMatchObject({
        ok: true, revision: "environments-json-v1",
        forms: {
          create: { revision: "environment-create-json-v1", action: "create", destructive: false },
          execute: { revision: "environment-execute-json-v1" },
          lifecycle: {
            save: { destructive: false },
            save_then_release: { destructive: true },
            resume_current: { destructive: false },
            delete: { destructive: true },
          },
        },
      });
      expect(body.forms.lifecycle.save_then_release.fields.some(
        (f: { name: string }) => f.name === "confirm")).toBe(true);
      expect(body.forms.lifecycle.save.fields.some(
        (f: { name: string }) => f.name === "confirm")).toBe(false);
      const withQuery = await app.inject({
        method: "GET", url: "/api/v2/admin/environments/schema?tenant=other", headers: { cookie },
      });
      expect(withQuery.statusCode).toBe(400);
      expect(withQuery.json().error.code).toBe("invalid_query");
      expect(invoke).not.toHaveBeenCalled();
    } finally { await stopHarness(h); }
  });

  it("projects only tenant-owned environments; foreign, malformed and partial authority data fails closed", async () => {
    let listPayload: unknown = { api_version: API_VERSION, environments: [makeEnvView("env-1")] };
    const h = await startHarness(async ({ path }) => {
      if (path === "/api/v1/environments") return { status: 200, body: { ok: true, result: listPayload } };
      if (path === "/api/v1/environments/env-1") return { status: 200, body: { ok: true, result: { api_version: API_VERSION, environment: (listPayload as { environments: unknown[] }).environments[0] } } };
      return { status: 503, body: { ok: false, error: { code: "unavailable", message: "unexpected", operation_id: null, retryable: true } } };
    });
    const { app, invoke, cookie } = h;
    try {
      const list = await app.inject({ method: "GET", url: "/api/v2/admin/environments", headers: { cookie } });
      expect(list.statusCode).toBe(200);
      expect(list.json()).toMatchObject({ ok: true });
      expect(list.json().environments).toHaveLength(1);
      expect(list.headers["cache-control"]).toBe("no-store");

      const detail = await app.inject({ method: "GET", url: "/api/v2/admin/environments/env-1", headers: { cookie } });
      expect(detail.statusCode, JSON.stringify(detail.json())).toBe(200);
      expect(detail.json().environment.environment.env_id).toBe("env-1");

      // Foreign-owned row: the whole list is refused, never partially projected.
      listPayload = { api_version: API_VERSION, environments: [makeEnvView("env-1"), makeEnvView("env-2", "foreign")] };
      const foreign = await app.inject({ method: "GET", url: "/api/v2/admin/environments", headers: { cookie } });
      expect(foreign.statusCode).toBe(503);
      expect(foreign.json().error.code).toBe("tenant_mismatch");

      // Malformed authority payload: no fake-empty success.
      listPayload = { api_version: API_VERSION, environments: [{ environment: { env_id: "x" } }] };
      const malformed = await app.inject({ method: "GET", url: "/api/v2/admin/environments", headers: { cookie } });
      expect(malformed.statusCode).toBe(503);
      expect(malformed.json().error.code).toBe("invalid_authority_response");

      // Authority outage: typed 503, never an invented empty list.
      listPayload = null;
      const unavailable = await app.inject({ method: "GET", url: "/api/v2/admin/environments", headers: { cookie } });
      expect(unavailable.statusCode).toBe(503);
      expect(unavailable.json().error.code).toBe("invalid_authority_response");

      // Detail with mismatched env id is not projected.
      const detailPayload: unknown = { api_version: API_VERSION, environment: makeEnvView("env-other") };
      const origInvoke = invoke.getMockImplementation()!;
      invoke.mockImplementation(async (request: { path: string }) => {
        if (request.path === "/api/v1/environments/env-1") return { status: 200, body: { ok: true, result: detailPayload } };
        return origInvoke(request);
      });
      const mismatched = await app.inject({ method: "GET", url: "/api/v2/admin/environments/env-1", headers: { cookie } });
      expect(mismatched.statusCode).toBe(503);
      expect(mismatched.json().error.code).toBe("object_mismatch");
    } finally { await stopHarness(h); }
  });

  it("registers each route exactly once (duplicate registration fails closed)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "runx-env-v2-dup-"));
    const { app, store } = createAdminServer({
      dbPath: join(dir, "admin.sqlite"), bootstrapPassword: "env-v2-password",
    });
    try {
      const noop = { invoke: async () => ({ status: 503, body: { ok: false as const, error: { code: "unavailable", message: "x", operation_id: null, retryable: false } } }) };
      registerEnvironmentsV2Routes(app, createAdminAuthPolicy(store), noop);
      expect(() => registerEnvironmentsV2Routes(app, createAdminAuthPolicy(store), noop)).toThrow();
    } finally { store.close(); await app.close(); rmSync(dir, { recursive: true, force: true }); }
  });
});
