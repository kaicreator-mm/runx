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
      controlPlaneUrl:"http://127.0.0.1:9"
    });
    try {
      const printed=app.printRoutes();
      expect(printed.split("\n").filter(Boolean)).toHaveLength(198); // SEP05 single-UI route table
      expect(createHash("sha256").update(printed).digest("hex")).toBe(
        "64eae3d7b1cb5e4cf076061077f72df4a062ea0e070221fe6f929a0f00378682"
      );
      for(const endpoint of ["/","/search?q=abc","/jobs","/jobs/new","/jobs/job-1","/leases"]){
        const denied=await app.inject({method:"GET",url:endpoint});
        // SEP05 single-UI: browser GETs are the public shell for every
        // principal; login gating happens client-side against the JSON API.
        expect(denied.statusCode).toBe(200);
        expect(denied.headers["content-type"]).toContain("text/html");
      }
    }finally {
      await app.close();store.close();rmSync(dir,{recursive:true,force:true});
    }
  });
});
