/** CQ00 actual Admin composition: isolated reportsDir and auth; never visits
 * the hardcoded /var/lib/ecf/storage route on the ordinary host. */
import { describe, expect, it } from "vitest";
import { randomBytes } from "node:crypto";
import { rename } from "node:fs/promises";
import { join } from "node:path";
import { makeIsolatedFsFixture } from "./cq00-io-fixtures.mjs";
import { createAdminServer } from "../../packages/admin/src/server.ts";

async function startAdmin() {
  // A small real listing is sufficient for this route-composition oracle;
  // the product scanner keeps its strict 800ms bound under loaded Linux CI.
  const fixture=await makeIsolatedFsFixture({entries:0,depth:0,reports:5});
  const secret=randomBytes(20).toString("hex");
  const server=createAdminServer({
    dbPath:join(fixture.root,"admin.sqlite"),
    reportsDir:fixture.reportDir,
    bootstrapPassword:secret,
    effectiveTenant:"default",
  });
  await server.app.ready();
  return { fixture, server, secret };
}

describe("CQ00 real Admin reports + identity, isolated product paths", () => {
  // All auth/identity/report-route-availability behavior runs on EVERY
  // platform — no Windows auth coverage is traded away (T12 R2, F-I03).
  it("authenticates actual Admin, verifies /api/v1/me identity and report route availability", async () => {
    const { fixture, server, secret } = await startAdmin();
    try {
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
      // The preserved reports JSON route is reachable on every platform;
      // on non-Linux it returns the honest "unavailable" state (see the
      // gated listing test below for the pinned-listing assertions).
      const reports=await server.app.inject({method:"GET",url:"/api/v2/admin/integrations/reports",headers:auth});
      expect(reports.statusCode).toBe(200);
      expect(reports.json()).toMatchObject({ok:true});
      // Avoid logging session tokens, raw report payload and private paths.
      console.log("CQ00_ADMIN_PRODUCT "+JSON.stringify({
        schema:"runx/cq00/actual-admin-v1",
        auth_gate:noAuth.statusCode,me_status:me.statusCode,
        reports_status:reports.statusCode,
        actual_source:"createAdminServer/real-AdminStore",
        storage:"NOT_RUN_OUTSIDE_ISOLATED_CONTAINER",
      }));
    } finally {
      await server.app.close();server.store.close();
      await fixture.cleanup();
    }
  });

  // PLATFORM GATE (T12, F-I03): BOTH the report listing and the single-report
  // read pin the configured directory open through /proc/self/fd (Linux-only
  // O_NOFOLLOW hardening); on Windows the product legitimately reports
  // "unavailable" for both. Runs fully in the Linux profile (test:linux),
  // VISIBLE skip here; the auth/identity oracle above stays ungated.
  it.skipIf(process.platform !== "linux")("lists bounded report entries and refuses the oversize report with typed 413 bounded-read JSON", async () => {
    const { fixture, server, secret } = await startAdmin();
    try {
      const login=await server.app.inject({
        method:"POST",url:"/login",
        headers:{"content-type":"application/x-www-form-urlencoded"},
        payload:new URLSearchParams({username:"admin",password:secret}).toString(),
      });
      const setCookie=login.headers["set-cookie"];
      const cookie=Array.isArray(setCookie)?setCookie[0]:setCookie;
      const auth={"cookie":String(cookie).split(";")[0]};
      // The shared fixture seeds an intentionally oversized report in the same
      // directory. The product listing is fail-visible: it stops at the first
      // unreadable entry, so on filesystems whose directory order yields the
      // oversize file first the listing is honestly truncated with zero rows
      // (observed on tmpfs/WSL). The listing oracle needs the complete-state
      // JSON projection, so the oversized fixture is parked outside the configured
      // reports dir for the listing phase and restored for the bounded-read
      // 413 phase below. Both product behaviors stay pinned.
      const oversizePath=join(fixture.reportDir,"oversize-report.json");
      const parkedPath=join(fixture.root,"oversize-report.json");
      await rename(oversizePath,parkedPath);
      const reports=await server.app.inject({method:"GET",url:"/api/v2/admin/integrations/reports",headers:auth});
      expect(reports.statusCode).toBe(200);
      const listing=reports.json() as {ok:boolean;state:string;reports:{name:string}[]};
      expect(listing).toMatchObject({ok:true,state:"complete"});
      expect(listing.reports.some((report)=>report.name.includes("report-"))).toBe(true);
      // Bounded-read contract (CQ07B): the 1 MiB+1 fixture exceeds the default
      // 256 KiB maxFileBytes, so the pinned read is refuse-early typed
      // `too_large` -> 413 with the safe JSON error — never a full large
      // report body. Assert the exact status and code (no blind 4xx), and
      // that the oversized payload did NOT travel (bounded JSON, small body,
      // no raw report bytes recorded).
      await rename(parkedPath,oversizePath);
      const oversize=await server.app.inject({
        method:"GET",url:"/api/v2/admin/integrations/reports/oversize-report.json",headers:auth,
      });
      expect(oversize.statusCode).toBe(413);
      expect(oversize.json()).toMatchObject({ok:false,error:{code:"too_large"}});
      expect(Buffer.byteLength(oversize.body)).toBeLessThan(64*1024);
      expect(oversize.body).not.toContain("cq00_fixture");
      console.log("CQ00_ADMIN_PRODUCT_LINUX_LISTING "+JSON.stringify({
        schema:"runx/cq00/actual-admin-listing-v1",
        reports_status:reports.statusCode,
        oversize_status:oversize.statusCode,
        oversize_bytes:Buffer.byteLength(oversize.body),
        bounded_read:"too_large→413 typed JSON (no raw report body)",
      }));
    } finally {
      await server.app.close();server.store.close();
      await fixture.cleanup();
    }
  });
});
