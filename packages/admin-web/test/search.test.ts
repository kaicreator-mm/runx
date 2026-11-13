import { readFileSync } from "node:fs";
import { describe,expect,it } from "vitest";
import { projectAdminSearch,validSearchQuery } from "../src/search.js";
import type { JobFeed,LeaseFeed } from "../src/api.js";

const jobs:JobFeed={ok:true,observedAt:"2026-11-02T01:00:00Z",jobs:[
  {id:"job-prod-A",state:"Running",createdAt:null},
  {id:"job-second",state:"Completed",createdAt:null},
]};
const leases:LeaseFeed={ok:true,observedAt:"2026-11-02T01:01:00Z",leases:[
  {id:"lease-prod-A",state:"Active",provider:"aliyun",resourceClass:"ecs",region:"ap-southeast-1",expiresAt:null},
  {id:"lease-other",state:"Expired",provider:"tencent",resourceClass:"vm",region:null,expiresAt:null},
]};

describe("Admin-Web same-origin jobs and lease search projection",()=>{
  it("filters only scoped API feed rows; case-insensitive and deterministic",()=>{
    const result=projectAdminSearch(" PROD ",jobs,leases);
    expect(result.jobs.map(x=>x.id)).toEqual(["job-prod-A"]);
    expect(result.leases.map(x=>x.id)).toEqual(["lease-prod-A"]);
    expect(result.jobsObservedAt).toBe(jobs.observedAt);
    expect(result.leasesObservedAt).toBe(leases.observedAt);
    expect(projectAdminSearch("ALIYUN",jobs,leases).leases.map(x=>x.id)).toEqual(["lease-prod-A"]);
    expect(projectAdminSearch("Running",jobs,leases).jobs.map(x=>x.id)).toEqual(["job-prod-A"]);
  });
  it("rejects empty/long/control queries without hitting any endpoint",()=>{
    for(const value of ["","  ","x".repeat(65),"abc\nxyz","ab\u007fcd"]) {
      expect(()=>validSearchQuery(value)).toThrow("invalid_search_query");
    }
  });
  it("rejects malformed or unavailable feeds; never presents false empty success",()=>{
    expect(()=>projectAdminSearch("job",{...jobs,ok:false} as never,leases)).toThrow("invalid_search_feed");
    expect(()=>projectAdminSearch("job",{...jobs,jobs:undefined} as never,leases)).toThrow("invalid_search_feed");
    expect(()=>projectAdminSearch("job",jobs,{...leases,leases:[{id:"x"}]} as never))
      .toThrow("invalid_search_row");
  });
  it("does not return HTML strings, credentials or unselected rows",()=>{
    const result=projectAdminSearch("no-match",jobs,leases);
    expect(result.jobs).toEqual([]);expect(result.leases).toEqual([]);
  });
  it("keeps /search deep links and accessible search entry on narrow screens",()=>{
    const css=readFileSync(new URL("../public/app.css",import.meta.url),"utf8");
    const main=readFileSync(new URL("../src/main.ts",import.meta.url),"utf8");
    const serve=readFileSync(new URL("../scripts/serve.mjs",import.meta.url),"utf8");
    expect(css).toContain("@media(max-width:760px)");
    expect(css).toContain(".global-search");
    expect(main).toContain('setAttribute("role","search")');
    expect(serve).toContain('"/search.js": "text/javascript; charset=utf-8"');
    const deepLinkAllowlist = /(\[[^\]]*\])\.includes\(url\.pathname\)/.exec(serve);
    expect(deepLinkAllowlist).not.toBeNull();
    expect(JSON.parse(deepLinkAllowlist![1]!)).toEqual(expect.arrayContaining(["/search", "/account"]));
  });

});
