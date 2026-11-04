/** SEP04-I: central composition integration contract.
 * Verifies A/B/C/D and #784 routes are mounted once under the JSON opt-in,
 * with the existing signed API002 transport and the single CI registrar.
 */
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { describe, it, expect } from "vitest";
import { createAdminServer } from "../src/server.ts";

describe("SEP04-I central Admin-Web composition", () => {
  it("mounts A/B/C/D and identity-create JSON routes exactly once", async () => {
    const dir=mkdtempSync(join(tmpdir(),"runx-sep04-i-compose-"));
    const {app,store}=createAdminServer({
      dbPath:join(dir,"admin.sqlite"),
      bootstrapPassword:"sep04-i-test-password",
      effectiveTenant:"default",
      reportsDir:join(dir,"reports"),
      enableAdminWebJsonRoutes:true,
      mountEnvironmentsV2Routes:true,
    });
    try {
      await app.ready();
      const routes=[
        ["GET","/api/v2/admin/resources/leases"],
        ["POST","/api/v2/admin/resources/leases/:id/release"],
        ["GET","/api/v2/admin/resources/nodes"],
        ["GET","/api/v2/admin/resources/topology"],
        ["GET","/api/v2/admin/environments/schema"],
        ["POST","/api/v2/admin/environments/builds/context"],
        ["GET","/api/v2/admin/environments/:envId/executions/:executionId/logs"],
        ["POST","/api/v2/admin/environments/:envId/save"],
        ["GET","/api/v2/admin/integrations/mcp"],
        ["GET","/api/v2/admin/integrations/reports"],
        ["GET","/api/v2/admin/integrations/reports/:name"],
        ["GET","/api/v2/admin/integrations/verification"],
        ["GET","/api/v2/admin/woodpecker/settings"],
        ["POST","/api/v2/admin/users"],
      ] as const;
      for(const [method,url] of routes)
        expect(app.hasRoute({method,url}),method+" "+url).toBe(true);

      const denied=await app.inject({method:"GET",url:"/api/v2/admin/integrations/mcp"});
      expect(denied.statusCode).toBe(401);
      expect(denied.headers["content-type"]).toContain("application/json");

      const admin=store.findUser("admin");
      expect(admin).toBeTruthy();
      const session=store.createSession(admin!.id);
      const mcp=await app.inject({
        method:"GET",url:"/api/v2/admin/integrations/mcp",
        headers:{cookie:"ecf_session="+session.token},
      });
      expect(mcp.statusCode).toBe(200);
      expect(mcp.json()).toMatchObject({
        ok:true,state:"unknown",healthy:null,tools:null,
        reason:"no_authoritative_mcp_source",
      });
    } finally {
      await app.close();store.close();rmSync(dir,{recursive:true,force:true});
    }
  });

  it("keeps the JSON successor routes opt-in", async () => {
    const dir=mkdtempSync(join(tmpdir(),"runx-sep04-i-optin-"));
    const {app,store}=createAdminServer({
      dbPath:join(dir,"admin.sqlite"),
      bootstrapPassword:"sep04-i-test-password",
      effectiveTenant:"default",
      enableAdminWebJsonRoutes:false,
      // The mount flag alone must not expose successor routes: the JSON
      // opt-in stays the single admission gate (SEP04-B tests self-register
      // the environments registrar on the same app).
      mountEnvironmentsV2Routes:true,
    });
    try {
      await app.ready();
      expect(app.hasRoute({method:"GET",url:"/api/v2/admin/resources/leases"})).toBe(false);
      expect(app.hasRoute({method:"GET",url:"/api/v2/admin/environments/schema"})).toBe(false);
      expect(app.hasRoute({method:"GET",url:"/api/v2/admin/integrations/mcp"})).toBe(false);
      expect(app.hasRoute({method:"POST",url:"/api/v2/admin/users"})).toBe(false);
    } finally {
      await app.close();store.close();rmSync(dir,{recursive:true,force:true});
    }
  });

  it("uses one signed application transport and one CI route registrar", () => {
    const source=readFileSync(new URL("../src/server.ts",import.meta.url),"utf8");
    expect(source.split("createApplicationAssertionTransport(").length-1).toBe(1);
    const transport=source.indexOf("const applicationTransport = createApplicationAssertionTransport");
    const environments=source.indexOf("registerEnvironmentsV2Routes(app, ctx, { authority: applicationTransport })");
    expect(transport).toBeGreaterThanOrEqual(0);
    expect(environments).toBeGreaterThan(transport);
    expect(source).toContain("registerIntegrationsRoutes(app, ctx)");
    expect(source).not.toContain("registerAdminWebCiRoutes(app, ctx)");
  });
});
