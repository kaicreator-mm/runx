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
      bootstrapPassword: password
    }, {
      v06Projection: () => ({
        deployment_id: "dep-a",
        effective_tenant: "default",
        public_exposure_enabled: false,
        ingress_provider: "cloudflare",
        approved_cell_ingress_identity_ref: "guard-a",
        capabilities: [{
          label: "Ingress",
          configured: true,
          qualification: "BLOCKED_MISSING_EVIDENCE",
          health: "UNKNOWN",
          profile_ref: "cf-profile-01",
          evidence_ref: null
        }]
      })
    });
    try {
      // SEP05 single-UI: /v06 is the public shell; the projection is served
      // to the SPA as JSON (/api/v2/admin/capabilities) behind the same auth.
      const denied = await app.inject({ method: "GET", url: "/v06" });
      expect(denied.statusCode).toBe(200);
      expect(denied.headers["content-type"]).toContain("text/html");
      const deniedJson = await app.inject({ method: "GET", url: "/api/v2/admin/capabilities" });
      expect([302, 401]).toContain(deniedJson.statusCode);

      const login = await app.inject({
        method: "POST",
        url: "/login",
        payload: { username: "admin", password }
      });
      expect(login.statusCode).toBe(302);
      const cookie = String(login.headers["set-cookie"]).split(";")[0] as string;
      const page = await app.inject({
        method: "GET",
        url: "/v06",
        headers: { cookie }
      });
      expect(page.statusCode).toBe(200);
      expect(page.headers["content-type"]).toContain("text/html");
      // The truthful projection reaches the SPA as JSON behind the session.
      const caps = await app.inject({
        method: "GET",
        url: "/api/v2/admin/capabilities",
        headers: { cookie }
      });
      expect(caps.statusCode).toBe(200);
      const body = JSON.stringify(caps.json());
      expect(body).toContain("BLOCKED_MISSING_EVIDENCE");
      expect(body).toContain("cf-profile-01");
      expect(body).not.toContain(password);
    } finally {
      store.close();
      await app.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
