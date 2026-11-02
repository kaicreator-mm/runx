/**
 * Diagnostic successor route freeze oracle.
 * Does NOT rewrite old T09/CQ05A/B or their frozen hashes.
 * Emits exact added and removed verb+URL sets for the single-UI migration.
 */
import { readFileSync,mkdtempSync,rmSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { describe,expect,it } from "vitest";
import type { FastifyInstance } from "fastify";
import { createAdminServer } from "../src/server.ts";

const DOCUMENTED_JSON_ROUTES=[
  "GET /api/v2/admin/audit",
  "GET /api/v2/admin/bootstrap",
  "GET /api/v2/admin/capabilities",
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
  "POST /api/v2/admin/images/register",
  "POST /api/v2/admin/login",
  "POST /api/v2/admin/logout",
  "POST /api/v2/admin/settings/defaults",
  "POST /api/v2/admin/ssh-keys",
  "POST /api/v2/admin/ssh-keys/default",
  "POST /api/v2/admin/ssh-keys/delete",
  "POST /api/v2/admin/tokens",
  "POST /api/v2/admin/tokens/:id/revoke",
  "POST /api/v2/admin/users",
  "POST /api/v2/admin/woodpecker/scaler/start",
  "POST /api/v2/admin/woodpecker/scaler/stop",
  "POST /api/v2/admin/woodpecker/settings",
  "GET /api/v2/admin/jobs/:id",
  "GET /api/v2/admin/jobs/:id/logs",
  "POST /api/v2/admin/jobs/:id/cancel",
  "GET /api/v2/admin/pool",
  "POST /api/v2/admin/pool/register",
].sort();

function oldFrozenRoutes():string[] {
  const text=readFileSync(fileURLToPath(new URL("./route-inventory.test.ts",import.meta.url)),"utf8");
  const scope=text.split("const EXPECTED_ROUTE_INVENTORY: string[] = [")[1]?.split("\n];")[0];
  if(!scope)throw Error("missing_t09_freeze");
  const entries=[...scope.matchAll(/^\s*"(GET|POST|PUT|DELETE) ([^"]+)"/gm)]
    .map(m=>m[1]+" "+m[2]).sort();
  // SEP02-03-BASE (#759) reconciliation: the frozen T09 inventory kept in
  // this tree (route-inventory.test.ts, out-of-scope file) holds 97 entries;
  // the staged candidate's 98-entry update is one of the excluded files and
  // stays out of this foundation. The audit below compares against the
  // in-tree frozen set, whatever its exact count.
  if(entries.length!==97||new Set(entries).size!==entries.length)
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
      capabilities:{scope:"all",notes:""},
    } as never;
    const {app,store}=createAdminServer({
      dbPath:join(dir,"admin.sqlite"),bootstrapPassword:"t09-migration-test-password",
      enableAdminWebJsonRoutes:true,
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
        missingLegacy,added,unexpectedAdded,missingSuccessor,
      }));
      expect(actualSet.size,"duplicate Fastify method/paths").toBe(actual.length);
      expect(missingLegacy,"legacy route disappearance requires an explicit SEP05 cutover decision").toEqual([]);
      expect(unexpectedAdded,"unreviewed route outside the documented successor allowlist").toEqual([]);
      expect(missingSuccessor,"missing documented JSON Admin route").toEqual([]);
    }finally {
      await app.close();store.close();rmSync(dir,{recursive:true,force:true});
    }
  });
});
