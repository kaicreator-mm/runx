import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createAdminServer } from "../src/server.ts";

describe("Admin-Web production shell composition", () => {
  it("serves the SPA for browser routes and leaves JSON/API authority with existing registrars", async () => {
    const dir = mkdtempSync(join(tmpdir(), "runx-admin-web-shell-"));
    const dist = join(dir, "dist");
    mkdirSync(dist, { recursive: true });
    writeFileSync(join(dist, "index.html"), "<!doctype html><main id=\"admin-web-shell\"></main>");
    writeFileSync(join(dist, "main.js"), "export const adminWebShell = true;");
    const { app, store } = createAdminServer({
      dbPath: join(dir, "admin.sqlite"),
      bootstrapPassword: "test-password",
      effectiveTenant: "default",
      enableAdminWebJsonRoutes: true,
      enableAdminWebShell: true,
      adminWebDistDir: dist,
    });
    await app.ready();
    try {
      const login = await app.inject({
        method: "POST", url: "/api/v2/admin/login",
        headers: { origin: "http://localhost:80" },
        payload: { username: "admin", password: "test-password" },
      });
      const cookie = String(login.headers["set-cookie"]).split(";")[0]!;

      const browserRoute = await app.inject({
        method: "GET", url: "/jobs",
        headers: { cookie, accept: "text/html" },
      });
      expect(browserRoute.statusCode).toBe(200);
      expect(browserRoute.headers["content-type"]).toContain("text/html");
      expect(browserRoute.body).toContain('id="admin-web-shell"');
      expect(browserRoute.body).not.toContain("任务管理</h1>");
      expect(browserRoute.headers["cache-control"]).toBe("no-store");
      expect(browserRoute.headers["x-content-type-options"]).toBe("nosniff");
      expect(browserRoute.headers["content-security-policy"]).toContain("default-src 'self'");

      const asset = await app.inject({
        method: "GET", url: "/main.js",
        headers: { cookie, accept: "text/javascript" },
      });
      expect(asset.statusCode).toBe(200);
      expect(asset.headers["content-type"]).toContain("text/javascript");
      expect(asset.body).toContain("adminWebShell");

      const bootstrap = await app.inject({
        method: "GET", url: "/api/v2/admin/bootstrap",
        headers: { cookie, accept: "text/html" },
      });
      expect(bootstrap.statusCode).toBe(200);
      expect(bootstrap.json()).toMatchObject({ ok: true, session: true });

      const apiRoot = await app.inject({
        method: "GET", url: "/api", headers: { cookie, accept: "text/html" },
      });
      expect(apiRoot.headers["content-type"]).toContain("application/json");
      expect(apiRoot.body).not.toContain('id="admin-web-shell"');

      const unknownApi = await app.inject({
        method: "GET", url: "/api/v2/admin/not-a-real-endpoint",
        headers: { cookie, accept: "text/html" },
      });
      expect(unknownApi.statusCode).toBe(404);
      expect(unknownApi.headers["content-type"]).toContain("application/json");
      expect(unknownApi.body).not.toContain('id="admin-web-shell"');

      for (const path of [
        "/", "/login", "/jobs/job-1", "/environments/env-1",
        "/environments/env-1/executions/exec-1", "/environments/builds/build-1",
        "/images/rev-1", "/instances/i-1", "/reports/report.json",
      ]) {
        const deepLink = await app.inject({
          method: "GET", url: path, headers: { cookie, accept: "text/html" },
        });
        expect(deepLink.statusCode, path).toBe(200);
        expect(deepLink.body, path).toContain('id="admin-web-shell"');
      }

      const marketHtml = await app.inject({
        method: "GET", url: "/market",
        headers: { cookie, accept: "text/html" },
      });
      expect(marketHtml.statusCode).toBe(200);
      expect(marketHtml.body).toContain('id="admin-web-shell"');

      const marketJson = await app.inject({
        method: "GET", url: "/market",
        headers: { cookie, accept: "application/json" },
      });
      expect(marketJson.statusCode).toBe(200);
      expect(marketJson.json()).toMatchObject({ ok: true, available: false, status: null });

      const nodesJson = await app.inject({
        method: "GET", url: "/nodes",
        headers: { cookie, accept: "application/json" },
      });
      expect(nodesJson.statusCode).toBe(200);
      expect(nodesJson.json()).toMatchObject({ ok: true, available: false, nodes: null });

      const selftestJson = await app.inject({
        method: "GET", url: "/selftest",
        headers: { cookie, accept: "application/json" },
      });
      expect(selftestJson.statusCode).toBe(200);
      expect(selftestJson.json()).toEqual({ ok: true, available: false });

      const unknownRoute = await app.inject({
        method: "GET", url: "/not-a-real-page",
        headers: { cookie, accept: "text/html" },
      });
      expect(unknownRoute.statusCode).toBe(200);
      expect(unknownRoute.body).toContain('id="admin-web-shell"');
    } finally {
      store.close();
      await app.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("fails closed when the configured Admin-Web build is missing", async () => {
    const dir = mkdtempSync(join(tmpdir(), "runx-admin-web-missing-"));
    const { app, store } = createAdminServer({
      dbPath: join(dir, "admin.sqlite"),
      bootstrapPassword: "test-password",
      effectiveTenant: "default",
      enableAdminWebJsonRoutes: true,
      enableAdminWebShell: true,
      adminWebDistDir: join(dir, "missing-dist"),
    });
    await app.ready();
    try {
      const response = await app.inject({ method: "GET", url: "/jobs", headers: { accept: "text/html" } });
      expect(response.statusCode).toBe(503);
      expect(response.json()).toMatchObject({ ok: false, error: { code: "admin_web_build_missing" } });
    } finally {
      store.close();
      await app.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
