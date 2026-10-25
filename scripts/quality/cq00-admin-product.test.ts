/** CQ00 actual Admin composition: isolated reportsDir and auth; never visits
 * the hardcoded /var/lib/ecf/storage route on the ordinary host. */
import { describe, expect, it } from "vitest";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { makeIsolatedFsFixture } from "./cq00-io-fixtures.mjs";
import { createAdminServer } from "../../packages/admin/src/server.ts";

describe("CQ00 real Admin reports + identity, isolated product paths", () => {
  // PLATFORM GATE (T12, F-I03): the report listing pins the directory open
  // through /proc/self/fd (Linux-only); on Windows the product legitimately
  // reports "unavailable". Runs fully in the Linux profile (test:linux),
  // VISIBLE skip here.
  it.skipIf(process.platform !== "linux")("authenticates actual Admin and observes reports and /api/v1/me", async () => {
    const fixture=await makeIsolatedFsFixture({entries:0,depth:0,reports:100});
    const secret=randomBytes(20).toString("hex");
    let server;
    try {
      server=createAdminServer({
        dbPath:join(fixture.root,"admin.sqlite"),
        reportsDir:fixture.reportDir,
        bootstrapPassword:secret,
        effectiveTenant:"default",
      });
      await server.app.ready();
      const noAuth=await server.app.inject({method:"GET",url:"/api/v1/me"});
      expect(noAuth.statusCode).not.toBe(200);
      const login=await server.app.inject({
        method:"POST",url:"/login",
        headers:{"content-type":"application/x-www-form-urlencoded"},
        payload:new URLSearchParams({username:"admin",password:secret}).toString(),
      });
      expect(login.statusCode).toBe(302);
      const setCookie=login.headers["set-cookie"];
      const cookie=Array.isArray(setCookie)?setCookie[0]:setCookie;
      expect(cookie).toContain("ecf_session=");
      const auth={"cookie":String(cookie).split(";")[0]};
      const me=await server.app.inject({method:"GET",url:"/api/v1/me",headers:auth});
      expect(me.statusCode).toBe(200);
      expect(me.json()).toMatchObject({username:"admin",role:"admin"});
      const reports=await server.app.inject({method:"GET",url:"/reports",headers:auth});
      expect(reports.statusCode).toBe(200);
      expect(reports.body).toContain("report-");
      const oversize=await server.app.inject({
        method:"GET",url:"/reports/oversize-report.json",headers:auth,
      });
      expect(oversize.statusCode).toBe(200);
      expect(Buffer.byteLength(oversize.body)).toBeGreaterThan(1024*1024);
      // Avoid logging session tokens, raw report payload and private paths.
      console.log("CQ00_ADMIN_PRODUCT "+JSON.stringify({
        schema:"runx/cq00/actual-admin-v1",
        auth_gate:noAuth.statusCode,me_status:me.statusCode,
        reports_status:reports.statusCode,large_report_status:oversize.statusCode,
        large_report_bytes:Buffer.byteLength(oversize.body),
        actual_source:"createAdminServer/real-AdminStore",
        storage:"NOT_RUN_OUTSIDE_ISOLATED_CONTAINER",
      }));
    } finally {
      if(server) { await server.app.close();server.store.close(); }
      await fixture.cleanup();
    }
  });
});
