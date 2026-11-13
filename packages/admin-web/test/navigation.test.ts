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
      'else if(safeRoute==="/resources"){',
      'else if(safeRoute==="/environments")await environments(main,false)',
      'else if(safeRoute==="/executions")await environments(main,true)',
      'else if(safeRoute==="/integrations"){',
      'else if(safeRoute==="/users")await identityUsers(main,identityHost)',
    ]) expect(main).toContain(fragment);
    expect(main).toContain('(route==="/users"&&context.principal.role!=="admin")');
  });


  it("uses 21 Chinese R2 sidebar destinations without duplicate in-page tabs",()=>{
    const main=read("../src/main.ts");
    const css=read("../public/app.css");
    const env=read("../src/screens/environments/pages/mod.ts");
    const nav=main.slice(main.indexOf("const NAV_SECTIONS"),main.indexOf("function navVisible"));
    expect((nav.match(/href:"/g)??[])).toHaveLength(21);
    for(const fragment of [
      'title:"工作台"', 'title:"负载"', 'title:"资源"', 'title:"环境"',
      'title:"集成"', 'title:"设置"',
      'href:"/environments?view=build"', 'href:"/resources?view=topology"',
      'href:"/integrations?view=mcp"', 'href:"/integrations?view=reports"',
      'href:"/integrations?view=verification"',
      'else if(safeRoute==="/users")await identityUsers(main,identityHost)',
      'const view=query.get("view");',
      'await integrations(main,view==="mcp"||view==="reports"||view==="verification"||view==="market"||view==="selftest"?view:"woodpecker")',
      'executionView?"executions":view==="build"?"build":"instances"',
    ])expect(main).toContain(fragment);
    expect(env).toContain('root.append(view==="build"?buildPanel:createPanel)');
    expect(env).toContain('if (view === "executions") return;');
    expect(main).toContain('if(item.href===active');
    expect(css).toContain("--navy:#14243d");
    expect(css).toContain(".dashboard-cards");
    expect(css).toContain(".mobile-nav-toggle");
    expect(css).toContain(".nav-item[aria-current=page]");
    expect(css).toContain("@media(max-width:760px)");
    expect(nav).not.toContain('href:"/new-job"');
    expect(main).not.toContain("24 小时任务趋势");
    expect(main).not.toContain("CPU 利用率");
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
      "/legacy-route-map.js",
      "/screens/jobs/create.js",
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

  it("hides Job creation from viewers, keeps the direct route guarded and adds no nav item",()=>{
    const main=read("../src/main.ts");
    expect(main).toContain('if(session?.principal.role!=="viewer"){');
    expect(main).toContain('(route==="/jobs/new"&&context.principal.role==="viewer")');
    expect(main).toContain('else if(safeRoute==="/jobs/new")await jobCreate(main)');
    // SEP05 disposition: job creation is a /jobs action button, never a menu entry.
    const nav=main.slice(main.indexOf("const NAV_SECTIONS"),main.indexOf("function navVisible"));
    expect(nav).not.toContain('href:"/jobs/new"');
  });

  it("canonicalizes legacy SSR deep links into the Admin-Web route model at boot",()=>{
    const main=read("../src/main.ts");
    for(const fragment of [
      'import { mapLegacyAdminPath } from "./legacy-route-map.js";',
      'const mapped=mapLegacyAdminPath(legacyPath);',
      'window.history.replaceState(null,"",targetPath+suffix);',
      'await renderBuildDetail(main,buildId);',
      '{executionId:executionId!}',
      '{operationId:operationId!}',
      'renderEnvironmentDetail(main,screenSession,envId,{',
      'selectedResourceId:validInstance?selectedInstance:null',
      'if(!knownRoute){displayError(main,"页面不存在或尚未迁移到 Admin-Web；未回退到旧 SSR 页面。");return;}',
    ]) expect(main).toContain(fragment);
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
