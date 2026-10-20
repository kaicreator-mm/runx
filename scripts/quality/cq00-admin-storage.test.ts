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
      expect(data.fixture_validation, "INVALID_FIXTURE: real Admin authentication or route failed")
        .toMatchObject({valid:true});
      for(const profile of [data.before,data.during,data.after]){
        expect(profile.n).toBe(profile.raw.length);
        expect(profile.raw.length).toBeGreaterThan(0);
        expect(typeof profile.p50_ms).toBe("number");
        expect(typeof profile.p95_ms).toBe("number");
      }
      // Before and after MUST prove authenticated access; during may time out
      // if the existing Admin synchronously blocks, which is a CQ07 baseline.
      for(const control of [...data.before.raw,...data.after.raw])
        expect(control).toMatchObject({kind:"response",status:200,
          body_truncated:false,me_identity_valid:true});
      expect(["OBSERVED_UNFIXED_BASELINE",
        "BASELINE_EXPECTED_KNOWN_FAIL_TIMEOUT_NO_AGGREGATE"])
        .toContain(data.fixture_validation.status);
      const manifest=JSON.parse(readFileSync("/var/lib/ecf/storage/.cq00-fixture.json","utf8"));
      expect(manifest).toMatchObject({kind:"cq00-isolated-storage-v1",depth:33,
        permission_test:"chmod-000",symlink_test:"within-mount"});
      // Do NOT pretend a product scan exercised a denied directory merely
      // because the fixture created it. Compare visible aggregate vs manifest
      // but leave mismatches as CQ07 evidence, not an automatic harness failure.
      const observed=data.storage.storage_aggregate?.cards ?? null;
      const actualArtifacts=observed ? Number((observed["产物文件"]??"").replaceAll(",","")) : null;
      const expected=manifest.expected_artifact_files;
      // Publication is intentionally sanitized: only bounded timings/counts
      // and whitelisted storage card values, never auth/session/private HTML.
      console.log("CQ00_REAL_ADMIN_STORAGE "+JSON.stringify({
        schema:data.schema,isolated_bind:true,
        fixture:{entries:manifest.entries,depth:manifest.depth,
          permission_case:"FIXTURE_CREATED_NOT_EACCES_PROVEN",
          symlink_case:"FIXTURE_CREATED_NOT_TRAVERSAL_PROVEN"},
        storage:data.storage,aggregate_artifacts_expected:expected,
        aggregate_artifacts_observed:actualArtifacts,
        aggregate_difference:actualArtifacts==null?null:actualArtifacts-expected,
        before:data.before,during:data.during,after:data.after,
        overlap:data.overlapped_me_attempts,
        fixture_validation:data.fixture_validation,
        observations:"UNFIXED_BASELINE_ONLY_CQ07",
      }));
    } finally {
      if(composition){await composition.app.close();composition.store.close();}
      rmSync(dir,{recursive:true,force:true});
    }
  },120_000);
});
