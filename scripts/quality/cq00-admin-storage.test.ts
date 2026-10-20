/** CQ00 actual Admin /storage test: intentionally gated by an isolated
 * CONTAINER MOUNT, because the current product hardcodes /var/lib/ecf/storage.
 *
 * Run only in a no-network disposable container with a read-only fixture bind
 * at /var/lib/ecf/storage and externally enforced process timeout.
 * Ordinary local Vitest skips this test. No live host storage is touched.
 */
import { describe, expect, it } from "vitest";
import { readFileSync, mkdtempSync, rmSync, existsSync } from "node:fs";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { createAdminServer } from "../../packages/admin/src/server.ts";

const isolated=process.env.CQ00_STORAGE_ISOLATED==="1";
function assertIsolatedMount() {
  if(!existsSync("/.dockerenv")&&!existsSync("/run/.containerenv"))
    throw Error("CQ00 /storage fixture requires a disposable container");
  const mounts=readFileSync("/proc/self/mountinfo","utf8").split("\n");
  if(!mounts.some(line=>line.split(" ")[4]==="/var/lib/ecf/storage"))
    throw Error("CQ00 /storage must be a distinct container bind mount");
  if(readFileSync("/var/lib/ecf/storage/.cq00-isolated-fixture","utf8").trim()!=="CQ00_ISOLATED_DATA_ONLY")
    throw Error("CQ00 storage mount lacks generated disposable fixture marker");
}
describe("CQ00 actual Admin hardcoded storage root (isolated container only)", () => {
  it.skipIf(!isolated)("runs real authenticated storage vs me observations via external child",async()=>{
    assertIsolatedMount();
    const dir=mkdtempSync(join(tmpdir(),"cq00-admin-product-"));
    let composition;
    try {
      const secret=randomBytes(24).toString("hex");
      composition=createAdminServer({dbPath:join(dir,"admin.sqlite"),
        reportsDir:join(dir,"reports"),bootstrapPassword:secret,effectiveTenant:"default"});
      await composition.app.listen({host:"127.0.0.1",port:0});
      const user=composition.store.authenticate("admin",secret);
      if(!user)throw Error("CQ00 local bootstrap auth failed");
      const session=composition.store.createSession(user.id);
      const port=(composition.app.server.address() as {port:number}).port;
      const child=spawn(process.execPath,[
        "scripts/quality/cq00-admin-probe.mjs","--base","http://127.0.0.1:"+port,
        "--count","30","--timeout-ms","2500",
      ],{env:{...process.env,CQ00_TEST_ADMIN_COOKIE:"ecf_session="+encodeURIComponent(session.token)},
        stdio:["ignore","pipe","pipe"]});
      let stdout="",stderr="";
      child.stdout.on("data",x=>{stdout+=String(x);if(stdout.length>100_000)child.kill();});
      child.stderr.on("data",x=>{stderr+=String(x);if(stderr.length>10_000)child.kill();});
      const [code]=await once(child,"close");
      expect(code,stderr.slice(0,1000)).toBe(0);
      const data=JSON.parse(stdout);
      expect(data.schema).toBe("runx/cq00/admin-read-only-observation-v1");
      expect(data.me_path).toBe("/api/v1/me");
      expect(data.storage_path).toBe("/storage");
      // Never claim baseline performance/security PASS from this harness.
      console.log("CQ00_REAL_ADMIN_STORAGE "+JSON.stringify({
        schema:data.schema,isolated_bind:true,storage:data.storage,
        during_p95_ms:data.during?.p95_ms,overlap:data.overlapped_me_attempts,
        observations:"BASELINE_ONLY_CQ07",
      }));
    } finally {
      if(composition){await composition.app.close();composition.store.close();}
      rmSync(dir,{recursive:true,force:true});
    }
  },120_000);
});
