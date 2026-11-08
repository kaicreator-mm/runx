import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { createAdminServer } from "../src/server.ts";

function registeredRoutes(app: FastifyInstance): string[] {
  const tree = app.printRoutes({ commonPrefix: false });
  const rows: string[] = [];
  const stack: string[] = [];
  for (const rawLine of tree.split("\n")) {
    const line = rawLine.replace(/\r$/, "");
    if (line.trim() === "") continue;
    const marker = line.search(/[├└]/);
    if (marker < 0) continue;
    const level = marker / 4;
    const rest = line.slice(marker + 4);
    const match = /^(\S+) \(([^)]*)\)$/.exec(rest);
    if (!match) throw new Error("unparsed route tree line: " + JSON.stringify(rawLine));
    stack.length = level;
    stack.push(match[1] as string);
    const joined = stack.join("").replace(/\/{2,}/g, "/");
    const routePath = joined.startsWith("/") ? joined : "/" + joined;
    for (const method of (match[2] as string).split(", ")) {
      if (method !== "HEAD") rows.push(method + " " + routePath);
    }
  }
  return rows.sort();
}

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

      adminWebDistDir: dist
    });
    await app.ready();
    try {
      const routes = registeredRoutes(app);
      const dispositionSource = readFileSync(
        new URL("../../admin-web/src/legacy-route-dispositions.ts", import.meta.url), "utf8"
      );
      const dispositionEntries = [...dispositionSource.matchAll(
        /^\s*"((?:GET|POST) [^"]+)":\s*(ui|preserved|compatibility)\(/gm
      )].map((match) => ({ route: match[1] as string, kind: match[2] as string }));
      expect(dispositionEntries).toHaveLength(98);
      const compatibilityJsonGets = new Set(["GET /market", "GET /nodes", "GET /selftest"]);
      for (const entry of dispositionEntries) {
        if (entry.kind === "ui") {
          if (compatibilityJsonGets.has(entry.route)) expect(routes).toContain(entry.route);
          else expect(routes).not.toContain(entry.route);
        } else {
          expect(routes).toContain(entry.route);
        }
      }
      for (const route of [
        "GET /", "GET /login", "GET /account", "GET /jobs", "GET /jobs/new",
        "GET /jobs/:id", "GET /leases", "GET /images", "GET /images/:id",
        "GET /instances/:id", "GET /network", "GET /storage", "GET /topo",
        "GET /settings", "GET /woodpecker", "GET /users", "GET /tokens",
        "GET /reports", "GET /reports/:file", "GET /audit", "GET /v06",
      ]) expect(routes, route).not.toContain(route);
      for (const route of [
        "GET /market", "GET /nodes", "GET /selftest",
        "GET /api/v1/me", "GET /api/v1/summary",
        "GET /api/v2/admin/bootstrap",
        "POST /images/build", "POST /images/bake-full",
        "POST /market/poller/preview", "POST /market/poller/start",
        "POST /market/poller/stop", "POST /market/poller/now",
        "POST /nodes/start", "POST /nodes/:id/stop", "POST /selftest",
        "POST /jobs", "POST /jobs/:id/cancel",
        "POST /leases/:id/release", "POST /users",
        "POST /tokens/:id/revoke", "POST /account/password",
      ]) expect(routes, route).toContain(route);

      const login = await app.inject({
        method: "POST", url: "/api/v2/admin/login",
        headers: { origin: "http://localhost:80" },
        payload: { username: "admin", password: "test-password" }
      });
      const cookie = String(login.headers["set-cookie"]).split(";")[0]!;

      const browserRoute = await app.inject({
        method: "GET", url: "/jobs",
        headers: { cookie, accept: "text/html" }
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
        headers: { cookie, accept: "text/javascript" }
      });
      expect(asset.statusCode).toBe(200);
      expect(asset.headers["content-type"]).toContain("text/javascript");
      expect(asset.body).toContain("adminWebShell");

      const bootstrap = await app.inject({
        method: "GET", url: "/api/v2/admin/bootstrap",
        headers: { cookie, accept: "text/html" }
      });
      expect(bootstrap.statusCode).toBe(200);
      expect(bootstrap.json()).toMatchObject({ ok: true, session: true });

      const apiRoot = await app.inject({
        method: "GET", url: "/api", headers: { cookie, accept: "text/html" }
      });
      expect(apiRoot.headers["content-type"]).toContain("application/json");
      expect(apiRoot.body).not.toContain('id="admin-web-shell"');

      const unknownApi = await app.inject({
        method: "GET", url: "/api/v2/admin/not-a-real-endpoint",
        headers: { cookie, accept: "text/html" }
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
          method: "GET", url: path, headers: { cookie, accept: "text/html" }
        });
        expect(deepLink.statusCode, path).toBe(200);
        expect(deepLink.body, path).toContain('id="admin-web-shell"');
      }

      for (const path of ["/market", "/nodes", "/selftest"]) {
        const browserCompatibilityRoute = await app.inject({
          method: "GET", url: path,
          headers: { cookie, accept: "text/html" }
        });
        expect(browserCompatibilityRoute.statusCode, path).toBe(200);
        expect(browserCompatibilityRoute.body, path).toContain('id="admin-web-shell"');
      }

      const marketJson = await app.inject({
        method: "GET", url: "/market",
        headers: { cookie, accept: "application/json" }
      });
      expect(marketJson.statusCode).toBe(200);
      expect(marketJson.json()).toMatchObject({ ok: true, available: false, status: null });

      const nodesJson = await app.inject({
        method: "GET", url: "/nodes",
        headers: { cookie, accept: "application/json" }
      });
      expect(nodesJson.statusCode).toBe(200);
      expect(nodesJson.json()).toMatchObject({ ok: true, available: false, nodes: null });

      const selftestJson = await app.inject({
        method: "GET", url: "/selftest",
        headers: { cookie, accept: "application/json" }
      });
      expect(selftestJson.statusCode).toBe(200);
      expect(selftestJson.json()).toEqual({ ok: true, available: false });

      const unknownRoute = await app.inject({
        method: "GET", url: "/not-a-real-page",
        headers: { cookie, accept: "text/html" }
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

      adminWebDistDir: join(dir, "missing-dist")
    });
    await app.ready();
    try {
      const response = await app.inject({ method: "GET", url: "/jobs", headers: { accept: "text/html" } });
      expect(response.statusCode).toBe(503);
      expect(response.json()).toMatchObject({ ok: false, error: { code: "admin_web_build_missing" } });
      const headMissing = await app.inject({ method: "HEAD", url: "/jobs", headers: { accept: "text/html" } });
      expect(headMissing.statusCode).toBe(503);
    } finally {
      store.close();
      await app.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("answers HEAD for shell and static assets with headers and no body (P2)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "runx-admin-web-head-"));
    const dist = join(dir, "dist");
    mkdirSync(dist, { recursive: true });
    writeFileSync(join(dist, "index.html"), "<!doctype html><main id=\"admin-web-shell\"></main>");
    writeFileSync(join(dist, "main.js"), "export const adminWebShell = true;");
    const { app, store } = createAdminServer({
      dbPath: join(dir, "admin.sqlite"),
      bootstrapPassword: "test-password",
      effectiveTenant: "default",
      adminWebDistDir: dist,
    });
    await app.ready();
    try {
      for (const path of ["/", "/jobs", "/environments", "/login", "/not-a-real-page"]) {
        const h = await app.inject({ method: "HEAD", url: path, headers: { accept: "text/html" } });
        expect(h.statusCode, path).toBe(200);
        expect(h.headers["content-type"], path).toContain("text/html");
        expect(h.headers["cache-control"], path).toBe("no-store");
        expect(h.headers["content-security-policy"], path).toContain("default-src 'self'");
        expect(h.body, path).toBe("");
        const get = await app.inject({ method: "GET", url: path, headers: { accept: "text/html" } });
        expect(get.headers["content-length"]).toBe(String(Buffer.byteLength(get.body)));
      }
      const asset = await app.inject({ method: "HEAD", url: "/main.js", headers: { accept: "text/javascript" } });
      expect(asset.statusCode).toBe(200);
      expect(asset.headers["content-type"]).toContain("text/javascript");
      expect(asset.body).toBe("");
      const api = await app.inject({ method: "HEAD", url: "/api/v2/admin/no-such", headers: { accept: "application/json" } });
      expect(api.statusCode).toBe(404);
      expect(api.headers["content-type"]).toContain("application/json");
      expect(api.body).toBe("");
    } finally {
      store.close();
      await app.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

});
