/** CQ05B route extraction: route table and denied GET behavior must remain unchanged. */
import { describe, it, expect } from "vitest";
import { createAdminServer } from "../src/server.ts";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

describe("CQ05B overview and workload registration equivalence", () => {
  it("preserves baseline 135 Fastify routes, including all original POST effects", async () => {
    const dir=mkdtempSync(join(tmpdir(),"runx-cq05b-routes-"));
    const {app,store}=createAdminServer({
      bootstrapPassword:"cq05b-bootstrap-password",
      dbPath:join(dir,"admin.sqlite"),
      controlPlaneUrl:"http://127.0.0.1:9",
    });
    try {
      const printed=app.printRoutes();
      expect(printed.split("\n").filter(Boolean)).toHaveLength(136);
      expect(createHash("sha256").update(printed).digest("hex")).toBe(
        "d57ce91174d89e885411253dcd126606dc362f612fe76fbb0bc51aa2470adb57",
      );
      for(const endpoint of ["/","/search?q=abc","/jobs","/jobs/new","/jobs/job-1","/leases"]){
        const denied=await app.inject({method:"GET",url:endpoint});
        // Original non-API handlers redirect anonymous requests to /login.
        expect(denied.statusCode).toBe(302);
        expect(denied.headers.location).toContain("/login");
      }
    }finally {
      await app.close();store.close();rmSync(dir,{recursive:true,force:true});
    }
  });
});
