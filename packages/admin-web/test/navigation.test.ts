import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const read=(path:string):string=>readFileSync(new URL(path,import.meta.url),"utf8");

describe("SEP04-I standalone Admin-Web navigation and module serving",()=>{
  it("connects every completed feature screen to the single router",()=>{
    const main=read("../src/main.ts");
    for(const fragment of [
      "ResourceLeasesScreen","ResourceNodesScreen","ResourceTopologyScreen",
      "renderEnvironmentsScreen","renderEnvironmentDetail",
      "renderMcpScreen","renderReportsScreen","renderVerificationScreen",
      "renderCreateUserForm",
      'else if(safeRoute==="/resources")await resources(main)',
      'else if(safeRoute==="/environments")await environments(main,false)',
      'else if(safeRoute==="/executions")await environments(main,true)',
      'else if(safeRoute==="/integrations")await integrations(main)',
      'else if(safeRoute==="/users")await identityUsers(main,identityHost)',
    ]) expect(main).toContain(fragment);
    expect(main).toContain('(route!=="/users"||context.principal.role==="admin")');
  });

  it("serves each nested runtime module and the /users hard-refresh route",()=>{
    const serve=read("../scripts/serve.mjs");
    const required=[
      "/screens/resources/screens.js",
      "/screens/environments/mod.js",
      "/screens/environments/client/mod.js",
      "/screens/environments/projection/mod.js",
      "/screens/environments/plans/mod.js",
      "/screens/environments/pages/mod.js",
      "/screens/integrations/mcp.js",
      "/screens/integrations/reports.js",
      "/screens/integrations/verification.js",
      "/screens/identity/create-user.js",
    ];
    for(const path of required)expect(serve).toContain('"'+path+'": "text/javascript; charset=utf-8"');
    expect(serve).toContain('"/account","/users"].includes(url.pathname)');
    expect(serve).toContain('if (url.pathname === "/api" || url.pathname.startsWith("/api/"))');
    expect(serve).toContain('const compatibilityJsonGets = new Set(["/market", "/nodes", "/selftest"])');
    expect(serve).toContain('const compatibilityPostPaths = new Set([');
    for (const path of [
      '"/market/poller/preview"', '"/market/poller/start"', '"/market/poller/stop"',
      '"/market/poller/now"', '"/nodes/start"', '"/selftest"',
      '"/images/build"', '"/images/bake-full"',
    ]) expect(serve).toContain(path);
    expect(serve).toContain('compatibilityNodeStop.test(url.pathname)');
    expect(serve).toContain('req.method === "GET" && acceptsJson && compatibilityJsonGets.has(url.pathname)');
    expect(serve).toContain('if (!path){jsonError(res,404,"not_found");return;}');
  });

  it("hides Job creation from viewers and keeps the direct route guarded",()=>{
    const main=read("../src/main.ts");
    expect(main).toContain('if(session?.principal.role!=="viewer"){');
    expect(main).toContain('(route==="/jobs/new"&&context.principal.role==="viewer")');
    expect(main).toContain('else if(safeRoute==="/jobs/new")await jobCreate(main)');
  });

  it("renders create-user only from the server-owned admin schema",()=>{
    const main=read("../src/main.ts");
    const module=read("../src/screens/identity/create-user.ts");
    expect(main).toContain("forms.create?.revision");
    expect(main).toContain("renderCreateUserForm(createPanel");
    expect(module).toContain('requestJson<{ ok: true; user: CreatedIdentityUser }>("/api/v2/admin/users"');
    expect(module).not.toContain("innerHTML");
    expect(module).not.toContain("outerHTML");
    expect(module).not.toContain("insertAdjacentHTML");
    expect(module).not.toContain("document.write");
  });
});
