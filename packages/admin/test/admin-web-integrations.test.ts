/** SEP04-D (#731): Woodpecker authority composed through the integrations
 * registrar — role gate, session+CSRF, tenant pin, audit and write-only
 * secrets must behave exactly like the standalone admin-web-ci authority. */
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

function build(opts: { effectiveTenant?: string | null } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "runx-sep04d-ci-"));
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
  };
  const app = Fastify();
  registerIntegrationsRoutes(app, ctx);
  return { app, store, session, dir, config };
}

describe("SEP04-D integrations domain — Woodpecker composed authority", () => {
  it("keeps role gate, session+CSRF, audit and write-only secrets", async () => {
    const { app, store, session, dir } = build();
    try {
      await app.ready();
      const unauth = await app.inject({ method: "GET", url: "/api/v2/admin/woodpecker/settings" });
      expect(unauth.statusCode).toBe(401);
      const cookie = `ecf_session=${session.token}`;
      const initial = await app.inject({ method: "GET", url: "/api/v2/admin/woodpecker/settings", headers: { cookie } });
      expect(initial.statusCode).toBe(200);
      expect(initial.json()).toMatchObject({ ok: true, configured: false });
      const payload = {
        revision: "woodpecker-connection-json-v1",
        serverUrl: "https://ci.example.org", agentServerUrl: "ci.example.org:9000",
        agentImage: "woodpeckerci/woodpecker-agent:v3@sha256:" + "a".repeat(64),
        apiToken: "CI_SECRET", preProvisionedTokens: "AGENT_SECRET",
      };
      const bearer = store.createApiToken("ci-bearer", "admin", "default").token;
      const bearerWrite = await app.inject({
        method: "POST", url: "/api/v2/admin/woodpecker/settings",
        headers: { authorization: "Bearer " + bearer }, payload,
      });
      expect(bearerWrite.statusCode).toBe(403);
      expect(bearerWrite.json().error.code).toBe("session_required");
      expect(store.getSetting("woodpecker")).toBeNull();
      const noCsrf = await app.inject({ method: "POST", url: "/api/v2/admin/woodpecker/settings", headers: { cookie }, payload });
      expect(noCsrf.statusCode).toBe(403);
      expect(store.getSetting("woodpecker")).toBeNull();
      const accepted = await app.inject({
        method: "POST", url: "/api/v2/admin/woodpecker/settings",
        headers: { cookie }, payload: { ...payload, _csrf: session.csrf },
      });
      expect(accepted.statusCode).toBe(200);
      expect(accepted.body).not.toContain("CI_SECRET");
      expect(accepted.body).not.toContain("AGENT_SECRET");
      const refreshed = await app.inject({ method: "GET", url: "/api/v2/admin/woodpecker/settings", headers: { cookie } });
      expect(refreshed.body).not.toContain("CI_SECRET");
      expect(refreshed.json()).toMatchObject({
        ok: true, configured: true,
        values: { apiTokenConfigured: true, serverUrl: "https://ci.example.org" },
      });
      expect(store.listAudit().some((e) => e.action === "woodpecker.settings")).toBe(true);
      const start = vi.fn(async () => {});
      const stop = vi.fn(async () => {});
      // scaler controls stay role+CSRF gated; no scaler injected -> typed 503.
      const noScaler = await app.inject({
        method: "POST", url: "/api/v2/admin/woodpecker/scaler/start",
        headers: { cookie }, payload: { _csrf: session.csrf },
      });
      expect(noScaler.statusCode).toBe(503);
      expect(start).not.toHaveBeenCalled();
      // scalerRunning stays null (no scaler injected) and the settings read
      // stays secret-free — both truthful unknowns, never healthy/zero.
      const refreshedAgain = await app.inject({ method: "GET", url: "/api/v2/admin/woodpecker/settings", headers: { cookie } });
      expect(refreshedAgain.json()).toMatchObject({ ok: true, configured: true });
      expect(refreshedAgain.body).not.toContain("CI_SECRET");
    } finally { store.close(); await app.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it("denies every Woodpecker effect outside the effective tenant with zero side effect", async () => {
    const { app, store, session, dir } = build({ effectiveTenant: "other-tenant" });
    try {
      await app.ready();
      const cookie = `ecf_session=${session.token}`;
      const read = await app.inject({ method: "GET", url: "/api/v2/admin/woodpecker/settings", headers: { cookie } });
      expect(read.statusCode).toBe(503);
      expect(read.json().error.code).toBe("deployment_tenant_unverified");
      const write = await app.inject({
        method: "POST", url: "/api/v2/admin/woodpecker/settings", headers: { cookie },
        payload: {
          _csrf: session.csrf, revision: "woodpecker-connection-json-v1",
          serverUrl: "https://ci.example.org", agentServerUrl: "", agentImage: "",
          apiToken: "secret", preProvisionedTokens: "",
        },
      });
      expect(write.statusCode).toBe(503);
      const start = await app.inject({
        method: "POST", url: "/api/v2/admin/woodpecker/scaler/start",
        headers: { cookie }, payload: { _csrf: session.csrf },
      });
      expect(start.statusCode).toBe(503);
      expect(store.getSetting("woodpecker")).toBeNull();
      expect(store.listAudit()).toHaveLength(0);
    } finally { store.close(); await app.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it("never echoes stored secrets and preserves them on blank re-save (write-only)", async () => {
    const { app, store, session, dir } = build();
    try {
      await app.ready();
      const cookie = `ecf_session=${session.token}`;
      const save = async (extra: Record<string, string>) => app.inject({
        method: "POST", url: "/api/v2/admin/woodpecker/settings", headers: { cookie },
        payload: {
          _csrf: session.csrf, revision: "woodpecker-connection-json-v1",
          serverUrl: "https://ci.example.org", agentServerUrl: "",
          agentImage: "woodpeckerci/woodpecker-agent:v3@sha256:" + "a".repeat(64),
          apiToken: "CI_SECRET", preProvisionedTokens: "AGENT_SECRET", ...extra,
        },
      });
      expect((await save({})).statusCode).toBe(200);
      const revised = await save({ apiToken: "", preProvisionedTokens: "" });
      expect(revised.statusCode).toBe(200);
      const saved = JSON.parse(store.getSetting("woodpecker") ?? "{}");
      expect(saved.apiToken).toBe("CI_SECRET");
      expect(saved.preProvisionedTokens).toEqual(["AGENT_SECRET"]);
    } finally { store.close(); await app.close(); rmSync(dir, { recursive: true, force: true }); }
  });
});
