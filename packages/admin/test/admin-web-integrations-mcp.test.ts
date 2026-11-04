/** SEP04-D (#731): MCP capability/status JSON — read only from the
 * authoritative injected source; absent/foreign/CSRF/malformed negatives
 * produce zero fabricated healthy/zero state. */
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import Fastify from "fastify";
import { describe, it, expect, vi } from "vitest";
import { AdminStore } from "../src/users.ts";
import { createAdminAuthPolicy } from "../src/auth-policy.ts";
import { AdminServerConfigSchema } from "../src/server.ts";
import { registerIntegrationsRoutes } from "../src/api-v2/integrations/index.ts";
import type { IntegrationsDomainContext } from "../src/api-v2/integrations/index.ts";
import type { McpStatusSource } from "../src/api-v2/integrations/mcp-status.ts";

function build(opts: { effectiveTenant?: string | null; mcpStatus?: McpStatusSource } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "runx-sep04d-mcp-"));
  const store = new AdminStore(join(dir, "a.sqlite"));
  store.ensureBootstrapAdmin("test-password");
  const admin = store.findUser("admin")!;
  const session = store.createSession(admin.id);
  const policy = createAdminAuthPolicy(store);
  const config = AdminServerConfigSchema.parse({
    dbPath: join(dir, "a.sqlite"),
    bootstrapPassword: "test-password",
    effectiveTenant: opts.effectiveTenant ?? "default",
  });
  const ctx: IntegrationsDomainContext = {
    config, store, runtime: {}, cp: {} as never,
    requireRole: policy.requireRole,
    requireJsonRole: policy.requireJsonRole,
    tenantFilter: policy.tenantFilter,
    canOperate: () => true,
    page: () => "", page403: policy.page403,
    csrfField: policy.csrfField, audit: policy.audit,
    integrations: opts.mcpStatus ? { mcpStatus: opts.mcpStatus } : undefined,
  };
  const app = Fastify();
  registerIntegrationsRoutes(app, ctx);
  return { app, store, session, dir };
}

describe("SEP04-D integrations domain — MCP authoritative status", () => {
  it("returns UNKNOWN (nulls) when no authoritative MCP source is registered", async () => {
    const { app, store, session, dir } = build();
    try {
      await app.ready();
      const res = await app.inject({
        method: "GET", url: "/api/v2/admin/integrations/mcp",
        headers: { cookie: `ecf_session=${session.token}` },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({
        ok: true, state: "unknown", source: null, healthy: null, tools: null,
        reason: "no_authoritative_mcp_source",
      });
      expect(res.body).not.toContain('"healthy":true');
    } finally { store.close(); await app.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it("projects a valid authoritative snapshot verbatim (ready passthrough)", async () => {
    const snapshot = {
      source: "control-plane-mcp-registry", observedAt: "2026-11-03T00:00:00.000Z",
      healthy: true, tools: [{ name: "image_register", description: "register image" }],
    };
    const { app, store, session, dir } = build({ mcpStatus: { snapshot: () => snapshot } });
    try {
      await app.ready();
      const res = await app.inject({
        method: "GET", url: "/api/v2/admin/integrations/mcp",
        headers: { cookie: `ecf_session=${session.token}` },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({
        ok: true, state: "ready", source: "control-plane-mcp-registry",
        healthy: true, tools: [{ name: "image_register" }],
      });
    } finally { store.close(); await app.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it("keeps source-owned nulls: healthy=null/tools=null render as unknown, not zero", async () => {
    const { app, store, session, dir } = build({
      mcpStatus: {
        snapshot: () => ({
          source: "cp-mcp", observedAt: "2026-11-03T00:00:00.000Z",
          healthy: null, tools: null,
        }),
      },
    });
    try {
      await app.ready();
      const res = await app.inject({
        method: "GET", url: "/api/v2/admin/integrations/mcp",
        headers: { cookie: `ecf_session=${session.token}` },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ ok: true, state: "ready", healthy: null, tools: null });
      expect(res.body).not.toContain('"healthy":false');
    } finally { store.close(); await app.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it("fails closed with typed 503 and nulls when the source throws", async () => {
    const { app, store, session, dir } = build({
      mcpStatus: { snapshot: () => { throw new Error("registry down"); } },
    });
    try {
      await app.ready();
      const res = await app.inject({
        method: "GET", url: "/api/v2/admin/integrations/mcp",
        headers: { cookie: `ecf_session=${session.token}` },
      });
      expect(res.statusCode).toBe(503);
      expect(res.json()).toMatchObject({
        ok: false, error: { code: "mcp_status_unavailable" },
        state: "unavailable", healthy: null, tools: null,
      });
    } finally { store.close(); await app.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it("rejects a malformed snapshot as unavailable — never a fabricated healthy/zero", async () => {
    const { app, store, session, dir } = build({
      mcpStatus: { snapshot: () => ({ source: 42, healthy: "yes", tools: "many" }) as never },
    });
    try {
      await app.ready();
      const res = await app.inject({
        method: "GET", url: "/api/v2/admin/integrations/mcp",
        headers: { cookie: `ecf_session=${session.token}` },
      });
      expect(res.statusCode).toBe(503);
      expect(res.json()).toMatchObject({
        ok: false, error: { code: "mcp_status_malformed" },
        healthy: null, tools: null,
      });
    } finally { store.close(); await app.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it("enforces auth, tenant pin and clean query on the MCP read", async () => {
    const snapshot = vi.fn(() => ({
      source: "cp-mcp", observedAt: "2026-11-03T00:00:00.000Z", healthy: true, tools: [],
    }));
    const { app, store, session, dir } = build({ mcpStatus: { snapshot } });
    try {
      await app.ready();
      expect((await app.inject({ method: "GET", url: "/api/v2/admin/integrations/mcp" })).statusCode).toBe(401);
      const cookie = `ecf_session=${session.token}`;
      const withQuery = await app.inject({
        method: "GET", url: "/api/v2/admin/integrations/mcp?force=1", headers: { cookie },
      });
      expect(withQuery.statusCode).toBe(400);
      expect(snapshot).not.toHaveBeenCalled();
      // Bearer viewer token from the same tenant may read.
      const viewer = store.createApiToken("mcp-viewer", "viewer", "default").token;
      const bearer = await app.inject({
        method: "GET", url: "/api/v2/admin/integrations/mcp",
        headers: { authorization: "Bearer " + viewer },
      });
      expect(bearer.statusCode).toBe(200);
    } finally { store.close(); await app.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it("denies the MCP read outside the effective tenant without consulting the source", async () => {
    const snapshot = vi.fn(() => ({
      source: "cp-mcp", observedAt: "2026-11-03T00:00:00.000Z", healthy: true, tools: [],
    }));
    const { app, store, session, dir } = build({ effectiveTenant: "other-tenant", mcpStatus: { snapshot } });
    try {
      await app.ready();
      const res = await app.inject({
        method: "GET", url: "/api/v2/admin/integrations/mcp",
        headers: { cookie: `ecf_session=${session.token}` },
      });
      expect(res.statusCode).toBe(503);
      expect(res.json().error.code).toBe("deployment_tenant_unverified");
      expect(snapshot).not.toHaveBeenCalled();
    } finally { store.close(); await app.close(); rmSync(dir, { recursive: true, force: true }); }
  });
});
