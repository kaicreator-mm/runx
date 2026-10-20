import { describe, expect, it, vi } from "vitest";
import { performance } from "node:perf_hooks";
import ts from "typescript";
import { inventory, measureBranches } from "./cq00-ast.mjs";
import { makeIsolatedFsFixture, makeLoopbackFixture, externallyBoundedFetch, percentile, CQ00_MAX_RESPONSE_BYTES } from "./cq00-io-fixtures.mjs";
import { CpClient } from "../../packages/admin/src/cp-client.ts";

describe("CQ00 AST metric and baseline drivers", () => {
  it("counts direct branchSites without nested functions or short-circuit expressions", () => {
    const source = ts.createSourceFile("case.ts",
      "function outer(input: number) { if(input) while(input) break; const nested=()=>{if(input)return 1;}; return input > 0 ? 1 : (input && 0); }",
      ts.ScriptTarget.Latest, true);
    let outer: ts.FunctionDeclaration | undefined;
    ts.forEachChild(source, n=>{if(ts.isFunctionDeclaration(n))outer=n;});
    expect(outer).toBeDefined();
    expect(measureBranches(outer!)).toBe(3); // if, while, ternary
  });
  it("produces deterministic repo-root source inventory, no typecheck claim", async () => {
    const report=await inventory();
    expect(report.schema).toBe("runx/cq00/source-inventory-v1");
    expect(report.total_files).toBeGreaterThan(10);
    expect(report.files.every(x=>x.path.startsWith("packages/"))).toBe(true);
    expect(report.total_branch_sites).toBeGreaterThan(0);
    expect(report.not_cyclomatic_complexity).toBe(true);
  });
  it("creates disposable permission/link/report workloads without touching user data", async () => {
    const scale=Number(process.env["CQ00_IO_SCALE"]??0);
    if (![0,1000,10000,10001].includes(scale)) throw Error("CQ00_IO_SCALE must be 0/1000/10000/10001");
    const fixture=await makeIsolatedFsFixture({entries:scale,depth:33,reports:100});
    try {
      expect(fixture.entries).toBe(scale);
      expect(fixture.depth).toBe(33);
      expect(fixture.root).toContain("runx-cq00-io-");
      console.log("CQ00_FS_FIXTURE "+JSON.stringify({
        schema:"runx/cq00/fs-fixture-v1",scale,depth:33,reports:100,
        creation_ms:fixture.creation_ms,link:fixture.link,permission:fixture.permission,
        admin_same_process_scan:"NOT_RUN_UNTIL_LOCAL_VALIDATOR",
        claim:"FIXTURE_ONLY_NOT_PRODUCT_PERFORMANCE",
      }));
    } finally { await fixture.cleanup(); }
  });
  it("captures real isolated HTTP response/refusal/delayed body and real CpClient mutations", async () => {
    const socket=await makeLoopbackFixture({delayMs:250});
    const client=new CpClient(socket.url);
    const observed=[];
    try {
      expect(await client.health()).toMatchObject({status:"fixture-ok"});
      expect(await client.submitJob({kind:"synthetic-no-side-effects"}))
        .toMatchObject({job_id:"cq00-synthetic"});
      expect(socket.counts.mutates).toBe(1);
      for(const path of ["/v1/health","/error","/slow-headers","/slow-body"]){
        const start=performance.now();
        const response=await externallyBoundedFetch(socket.url+path,{timeoutMs:75});
        observed.push({path,elapsed_ms:performance.now()-start,...response});
      }
      expect(observed[0]?.kind).toBe("response");
      expect(observed[1]?.status).toBe(400);
      expect(observed[2]?.kind).toBe("error");
      expect(observed[3]?.kind).toBe("error");
      console.log("CQ00_HTTP_DRIVER "+JSON.stringify({
        schema:"runx/cq00/loopback-v1",observed,mutations:socket.counts.mutates,
        driver_deadline_ms:75,deadline_authority:"EXTERNAL_HARNESS_NOT_PRODUCT",
        admin_probe_and_cp_timeouts:"NOT_RUN_UNTIL_LOCAL_VALIDATOR",
      }));
    } finally {
      const url=socket.url;
      await socket.cleanup();
      const refused=await externallyBoundedFetch(url+"/v1/health",{timeoutMs:100});
      expect(refused.kind).toBe("error");
      // Actual CpClient has to surface a refused listener. This is a client
      // observation, NOT the Admin UI's as-yet-unfixed listener projection.
      await expect(client.health()).rejects.toThrow();
    }
    expect(percentile([1,2,3,4],0.95)).toBe(4);
  });
  it("observes actual CpClient mutation timeout at slow headers/body without replay", async () => {
    const socket=await makeLoopbackFixture({delayMs:250});
    try {
      for(const mode of ["slow-mutate-headers","slow-mutate-body"]){
        let transportCalls=0;
        const client=new CpClient(socket.url,{
          fetchImpl:(input, opts) => {
            transportCalls++;
            expect(opts?.method).toBe("POST");
            const requested=String(input);
            expect(requested).toContain("/v1/jobs");
            return fetch(socket.url+"/"+mode,{...opts,signal:AbortSignal.timeout(70),redirect:"manual"});
          },
        });
        const before=socket.counts.mutates;
        // The current product CpClient has no own deadline; injected external
        // fetch timeout is a test harness capability, not CQ09 acceptance.
        await expect(client.submitJob({kind:"cq00-synthetic"})).rejects.toThrow();
        expect(transportCalls).toBe(1);
        expect(socket.counts.mutates-before).toBe(1);
      }
      expect(socket.counts.delayedMutations).toBe(2);
      console.log("CQ00_CPCLIENT_TIMEOUT "+JSON.stringify({
        source:"packages/admin/src/cp-client.ts",slow_mutations:socket.counts.delayedMutations,
        calls:socket.counts.mutates,external_abort_only:true,
        product_deadline:"NOT_CLAIMED_CQ09",
      }));
    } finally {await socket.cleanup();}
  });
  it("never follows off-origin redirects or reads response bodies without a cap", async () => {
    const socket=await makeLoopbackFixture({delayMs:50});
    const fetchBase=globalThis.fetch;
    let remoteRequests=0;
    const mocked=vi.spyOn(globalThis,"fetch").mockImplementation((input, init) => {
      const target=new URL(String(input));
      if (target.hostname !== "127.0.0.1") {
        remoteRequests++;
        throw Error("CQ00 attempted an off-origin network request");
      }
      expect(init?.redirect).toBe("manual");
      return fetchBase(input,init);
    });
    try {
      const redirect=await externallyBoundedFetch(socket.url+"/redirect-off-origin",{timeoutMs:500});
      expect(redirect).toMatchObject({kind:"redirect-refused",status:302,body_bytes:0});
      expect(remoteRequests).toBe(0);
      expect(socket.counts.redirectRequests).toBe(1);
      const large=await externallyBoundedFetch(socket.url+"/oversize",{timeoutMs:500});
      expect(large.kind).toBe("body-limit");
      expect(large.body_bytes).toBeGreaterThan(CQ00_MAX_RESPONSE_BYTES);
      expect(socket.counts.oversizedRequests).toBe(1);
      await expect(externallyBoundedFetch("https://127.0.0.1:1234/")).rejects.toThrow();
      await expect(externallyBoundedFetch("http://user:secret@127.0.0.1:1234/")).rejects.toThrow();
      await expect(externallyBoundedFetch("http://example.invalid/")).rejects.toThrow();
      expect(remoteRequests).toBe(0);
    } finally {
      mocked.mockRestore();
      await socket.cleanup();
    }

  });
});
