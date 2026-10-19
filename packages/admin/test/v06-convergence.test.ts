import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createAdminServer } from "../src/server.ts";

describe("X01 Admin v0.6 convergence", () => {
  it("registers the truthful projection only behind the existing Admin auth boundary", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "ecf-x01-admin-"));
    const password = "x01-admin-bootstrap-secret";
    const { app, store } = createAdminServer({
      dbPath: path.join(dir, "admin.sqlite"),
      controlPlaneUrl: "http://cp.invalid",
      bootstrapPassword: password,
    }, {
      v06Projection: () => ({
        deployment_id: "dep-a",
        effective_tenant: "dep-a",
        public_exposure_enabled: false,
        ingress_provider: "cloudflare",
        approved_cell_ingress_identity_ref: "guard-a",
        capabilities: [{
          label: "Ingress",
          configured: true,
          qualification: "BLOCKED_MISSING_EVIDENCE",
          health: "UNKNOWN",
          profile_ref: "cf-profile-01",
          evidence_ref: null,
        }],
      }),
    });
    try {
      const denied = await app.inject({ method: "GET", url: "/v06" });
      expect(denied.statusCode).toBe(302);
      expect(denied.headers.location).toContain("/login");

      const login = await app.inject({
        method: "POST",
        url: "/login",
        payload: { username: "admin", password },
      });
      expect(login.statusCode).toBe(302);
      const cookie = String(login.headers["set-cookie"]).split(";")[0] as string;
      const page = await app.inject({
        method: "GET",
        url: "/v06",
        headers: { cookie },
      });
      expect(page.statusCode).toBe(200);
      expect(page.body).toContain("BLOCKED_MISSING_EVIDENCE");
      expect(page.body).toContain("缺少验证证据");
      expect(page.body).toContain("cf-profile-01");
      expect(page.body).not.toContain(password);
      // Rendered inside the authenticated chrome: user, logout, active v0.6 nav.
      expect(page.body).toContain('<a href="/account">admin</a>');
      expect(page.body).toContain('action="/logout"');
      expect(page.body).toMatch(/<a href="\/v06" class="nav-item active" aria-current="page">v0\.6<\/a>/);
      // No nav group is force-opened over the page body.
      expect(page.body).not.toMatch(/<details class="nav-menu[^"]*" open/);
      expect(page.body).not.toContain('class="nav-menu active"');
    } finally {
      store.close();
      await app.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
