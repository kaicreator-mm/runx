/**
 * Diagnostic successor route freeze oracle.
 * Reads the Owner-amended 98-route T09 legacy inventory directly; CQ05A/B
 * historical hashes and their route identity evidence remain unchanged.
 * Emits exact added and removed verb+URL sets for the single-UI migration.
 */
import { readFileSync,mkdtempSync,rmSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { describe,expect,it } from "vitest";
import type { FastifyInstance } from "fastify";
import { createAdminServer } from "../src/server.ts";
import type { AdminRuntime } from "../src/server-types.ts";

// The Owner-approved #759 amendment adds the Product/L2-frozen
// POST /market/poller/preview route to T09's expected inventory. Read the
// complete 98-route oracle directly; do not synthesize a second copy here.

const DOCUMENTED_JSON_ROUTES=[
  "GET /api/v2/admin/audit",
  "GET /api/v2/admin/bootstrap",
  "GET /api/v2/admin/capabilities",
  "GET /api/v2/admin/identity/forms",
  "GET /api/v2/admin/images",
  "GET /api/v2/admin/jobs",
  "GET /api/v2/admin/leases",
  "GET /api/v2/admin/settings/defaults",
  "GET /api/v2/admin/ssh-keys",
  "GET /api/v2/admin/summary",
  "GET /api/v2/admin/tokens",
  "GET /api/v2/admin/users",
  "GET /api/v2/admin/woodpecker/settings",
  "GET /api/v2/admin/woodpecker/status",
  "POST /api/v2/admin/account/password",
  "POST /api/v2/admin/images/register",
  "POST /api/v2/admin/login",
  "POST /api/v2/admin/logout",
  "POST /api/v2/admin/settings/defaults",
  "POST /api/v2/admin/ssh-keys",
  "POST /api/v2/admin/ssh-keys/default",
  "POST /api/v2/admin/ssh-keys/delete",
  "POST /api/v2/admin/tokens",
  "POST /api/v2/admin/tokens/:id/revoke",
  "POST /api/v2/admin/users/~:name/password",
  "POST /api/v2/admin/users/~:name/status",
  "POST /api/v2/admin/woodpecker/scaler/start",
  "POST /api/v2/admin/woodpecker/scaler/stop",
  "POST /api/v2/admin/woodpecker/settings",
  "GET /api/v2/admin/jobs/:id",
  "GET /api/v2/admin/jobs/:id/logs",
  "POST /api/v2/admin/jobs/:id/cancel",
  "GET /api/v2/admin/pool",
  "POST /api/v2/admin/pool/register",
  "POST /api/v2/admin/users",
  "GET /api/v2/admin/resources/leases",
  "POST /api/v2/admin/resources/leases/:id/release",
  "POST /api/v2/admin/resources/leases/:id/webssh",
  "POST /api/v2/admin/resources/leases/:id/ssh-open",
  "POST /api/v2/admin/resources/leases/:id/ssh-close",
  "GET /api/v2/admin/resources/nodes",
  "GET /api/v2/admin/resources/topology",
  "GET /api/v2/admin/resources/network",
  "GET /api/v2/admin/resources/storage",
  "GET /api/v2/admin/environments/schema",
  "POST /api/v2/admin/environments/builds/context",
  "POST /api/v2/admin/environments/builds",
  "GET /api/v2/admin/environments/builds/:operationId",
  "GET /api/v2/admin/environments",
  "GET /api/v2/admin/environments/:envId",
  "GET /api/v2/admin/environments/:envId/operations/:opId",
  "GET /api/v2/admin/environments/:envId/executions",
  "GET /api/v2/admin/environments/:envId/executions/:executionId",
  "GET /api/v2/admin/environments/:envId/executions/:executionId/logs",
  "GET /api/v2/admin/environments/:envId/checkpoint",
  "GET /api/v2/admin/environments/:envId/checkpoint/artifact",
  "POST /api/v2/admin/environments",
  "POST /api/v2/admin/environments/:envId/execute",
  "POST /api/v2/admin/environments/:envId/save",
  "POST /api/v2/admin/environments/:envId/release",
  "POST /api/v2/admin/environments/:envId/resume",
  "POST /api/v2/admin/environments/:envId/delete",
  "GET /api/v2/admin/integrations/mcp",
  "GET /api/v2/admin/integrations/reports",
  "GET /api/v2/admin/integrations/reports/:name",
  "GET /api/v2/admin/integrations/verification",
].sort();
if(DOCUMENTED_JSON_ROUTES.length!==66||new Set(DOCUMENTED_JSON_ROUTES).size!==66)
  throw Error("unexpected_successor_route_count_or_duplicates");

function oldFrozenRoutes():string[] {
  // SEP05: the frozen 98-route legacy contract is the disposition table
  // (single source of truth). The T09 inventory literal now holds the
  // post-cutover route set.
  const text=readFileSync(fileURLToPath(new URL("../../admin-web/src/legacy-route-dispositions.ts",import.meta.url)),"utf8");
  const entries=[...text.matchAll(/^\s*"((?:GET|POST) [^"]+)":/gm)]
    .map(m=>m[1]!).sort();
  // Product/L2 98-route contract, including POST /market/poller/preview.
  if(entries.length!==98||new Set(entries).size!==entries.length)
    throw Error("unexpected_t09_freeze_count_or_duplicates");
  return entries;
}
function registeredRoutes(app:FastifyInstance):string[] {
  const tree=(app as unknown as {printRoutes(o:{commonPrefix:boolean}):string}).printRoutes({commonPrefix:false});
  const rows:string[]=[];
  const stack:string[]=[];
  for(const rawLine of tree.split("\n")) {
    const line=rawLine.replace(/\r$/,"");
    if(!line.trim())continue;
    const marker=line.search(/[├└]/);
    if(marker<0)continue;
    const level=marker/4;
    const rest=line.slice(marker+4);
    const match=/^(\S+) \(([^)]*)\)$/.exec(rest);
    if(!match)throw Error("unparsed_route_tree");
    stack.length=level;
    stack.push(match[1]!);
    const joined=stack.join("").replace(/\/{2,}/g,"/");
    const path=joined.startsWith("/")?joined:"/"+joined;
    for(const verb of match[2]!.split(", ")){
      if(verb!=="HEAD")rows.push(verb+" "+path);
    }
  }
  return rows.sort();
}

describe("Admin-Web single UI route migration: exact old/new set audit",()=>{
  it("discloses every missing legacy route and every new JSON route; denies silent retirement",async()=>{
    const dir=mkdtempSync(join(tmpdir(),"runx-admin-route-delta-"));
    // Match the T09 frozen route-inventory harness: /v06 is deliberately
    // registered only when runtime.v06Projection is supplied. This is a
    // test-only capability stub; it does not authorize production /v06 use.
    const v06Stub={
      generatedAt:"2026-10-25T00:00:00.000Z",tenants:[],
      capabilities:{scope:"all",notes:""}
    } as never;
    const {app,store}=createAdminServer({
      dbPath:join(dir,"admin.sqlite"),bootstrapPassword:"t09-migration-test-password",

      // Mirror the standalone composition (main): the environments v2
      // registrar mounts only under this explicit flag.

    },{v06Projection:()=>v06Stub});
    try {
      const old=oldFrozenRoutes();
      const actual=registeredRoutes(app);
      const actualSet=new Set(actual);
      const oldSet=new Set(old);
      const missingLegacy=old.filter(x=>!actualSet.has(x));
      const added=actual.filter(x=>!oldSet.has(x));
      const unexpectedAdded=added.filter(x=>!DOCUMENTED_JSON_ROUTES.includes(x));
      const missingSuccessor=DOCUMENTED_JSON_ROUTES.filter(x=>!actualSet.has(x));
      console.log("ADMIN_ROUTE_FREEZE_SET_DELTA="+JSON.stringify({
        frozenLegacyCount:old.length,actualCount:actual.length,
        missingLegacy,added,unexpectedAdded,missingSuccessor
      }));
      expect(actualSet.size,"duplicate Fastify method/paths").toBe(actual.length);
      // SEP05 cutover decision (R2 repair): exactly the 30 NEW_UI_SCREEN SSR
      // GETs are deregistered; every preserved/compatibility disposition
      // stays registered; the three JSON compatibility GETs survive.
      const CUT_OVER_REMOVED=[
        "GET /","GET /account","GET /audit","GET /environments","GET /environments/:envId",
        "GET /environments/:envId/executions","GET /environments/:envId/executions/:executionId",
        "GET /environments/builds/:operationId","GET /environments/new","GET /executions",
        "GET /images","GET /images/:id","GET /instances/:id","GET /jobs","GET /jobs/:id",
        "GET /jobs/new","GET /leases","GET /login","GET /network","GET /pool","GET /reports",
        "GET /reports/:file","GET /search","GET /settings","GET /storage","GET /tokens",
        "GET /topo","GET /users","GET /v06","GET /woodpecker","GET /workloads/new",
      ].sort();
      expect(missingLegacy,"legacy route disappearance must equal the SEP05 disposition cutover set").toEqual(CUT_OVER_REMOVED);
      expect(unexpectedAdded,"unreviewed route outside the documented successor allowlist").toEqual([]);
      expect(missingSuccessor,"missing documented JSON Admin route").toEqual([]);
    }finally {
      await app.close();store.close();rmSync(dir,{recursive:true,force:true});
    }
  });

  it("restores the frozen market preview route with session CSRF and no poller mutation",async()=>{
    const dir=mkdtempSync(join(tmpdir(),"runx-market-preview-"));
    let pollerStartCalls=0;
    const runtime: AdminRuntime = {
      marketPoller: {
        status: () => ({
          running:false,intervalMs:300_000,runs:0,lastRunAt:null,lastError:null,
          durationMs:null,regions:[],history:[]
        }),
        start: () => { pollerStartCalls++; },
        stop: () => {},
        pollNow: async () => {}
      }
    };
    const {app,store}=createAdminServer({
      dbPath:join(dir,"admin.sqlite"),
      bootstrapPassword:"market-preview-test-password",

    },runtime);
    try{
      await app.ready();
      const login=await app.inject({method:"POST",url:"/api/v2/admin/login",
        headers:{origin:"http://localhost:80"},
        payload:{username:"admin",password:"market-preview-test-password"}});
      expect(login.statusCode).toBe(200);
      const cookie=String(login.headers["set-cookie"]).split(";")[0]!;
      const boot=await app.inject({method:"GET",url:"/api/v2/admin/bootstrap",headers:{cookie}});
      const csrf=boot.json().csrfToken as string;
      const noCsrf=await app.inject({method:"POST",url:"/market/poller/preview",
        headers:{cookie},payload:{_form_revision:"market-interval-ui-v2-r1",interval_mode:"custom"}});
      expect(noCsrf.statusCode).toBe(403);
      const jsonHeaders={cookie,"content-type":"application/json",accept:"application/json"};
      const preview=await app.inject({method:"POST",url:"/market/poller/preview",
        headers:jsonHeaders,payload:{_csrf:csrf,_form_revision:"market-interval-ui-v2-r1",
          interval_mode:"custom",interval_seconds:"600"}});
      // SEP05 single-UI: JSON clients get the typed preview body (form posts
      // receive the shell redirect). Neither starts the poller.
      expect(preview.statusCode).toBe(200);
      expect(preview.json()).toEqual({ok:true,mode:"custom",intervalSeconds:600});
      const previewPage=await app.inject({method:"GET",url:"/market?form_mode=custom&form_interval=600",headers:{cookie}});
      expect(previewPage.statusCode).toBe(200);
      expect(previewPage.headers["content-type"]).toContain("text/html");
      const recommended=await app.inject({method:"POST",url:"/market/poller/preview",
        headers:jsonHeaders,payload:{_csrf:csrf,_form_revision:"market-interval-ui-v2-r1",
          interval_mode:"recommended"}});
      expect(recommended.statusCode).toBe(200);
      expect(recommended.json()).toEqual({ok:true,mode:"recommended",intervalSeconds:300});
      const invalidBounds=await app.inject({method:"POST",url:"/market/poller/preview",
        headers:{cookie},payload:{_csrf:csrf,_form_revision:"market-interval-ui-v2-r1",
          interval_mode:"custom",interval_seconds:"29"}});
      expect(invalidBounds.statusCode).toBe(302);
      expect(String(invalidBounds.headers.location)).toContain("/market?err=");
      const forged=await app.inject({method:"POST",url:"/market/poller/preview",
        headers:jsonHeaders,payload:{_csrf:csrf,_form_revision:"market-interval-ui-v2-r1",
          interval_mode:"custom",interval_seconds:"600",tenant:"foreign"}});
      expect(forged.statusCode).toBe(422);
      expect(forged.json()).toMatchObject({ ok:false, error:{ code:"invalid_preview" } });
      expect(store.getSetting("marketPoller")).toBeNull();
      expect(pollerStartCalls).toBe(0);
    }finally{
      await app.close();store.close();rmSync(dir,{recursive:true,force:true});
    }
  });
});
