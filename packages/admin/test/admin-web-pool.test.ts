import { mkdtempSync,rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach,describe,expect,it,vi } from "vitest";
import { createAdminServer } from "../src/server.ts";
import { CpClient } from "../src/cp-client.ts";
import { projectPoolNodes } from "../src/routes/admin-web-pool.ts";

afterEach(()=>vi.restoreAllMocks());

describe("Admin-Web fixed pool: deployment tenant fence and zero unauthorized mutations",()=>{
  const node={node_id:"pool-1",status:"online",cpu_total:8,cpu_allocated:2,
    memory_gib_total:16,memory_gib_allocated:4,arch:"x86_64",region:"local",last_heartbeat:null};
  it("rejects malformed CP feed rather than inventing empty or healthy nodes",()=>{
    expect(projectPoolNodes({state:{online_nodes:0}}))
      .toEqual({ok:false,code:"invalid_pool_response"});
    expect(projectPoolNodes({nodes:[{node_id:"foreign"}]}))
      .toEqual({ok:false,code:"invalid_pool_response"});
    expect(projectPoolNodes({nodes:[node]})).toMatchObject({
      ok:true,nodes:[{id:"pool-1",status:"online",cpuTotal:8}]});
  });
  it("requires a deployment-effective tenant, CSRF, valid registration and CP confirmation",async()=>{
    const dir=mkdtempSync(join(tmpdir(),"runx-pool-json-"));
    const list=vi.spyOn(CpClient.prototype,"listPoolNodes").mockResolvedValue({nodes:[node]});
    const register=vi.spyOn(CpClient.prototype,"registerPoolNode").mockResolvedValue({ok:true});
    const {app,store}=createAdminServer({
      dbPath:join(dir,"a.sqlite"),bootstrapPassword:"test-password",effectiveTenant:"default",
      enableAdminWebJsonRoutes:true,
    });
    try{
      await app.ready();
      expect((await app.inject({method:"GET",url:"/api/v2/admin/pool"})).statusCode).toBe(401);
      const login=await app.inject({method:"POST",url:"/api/v2/admin/login",
        headers:{origin:"http://localhost:80"},payload:{username:"admin",password:"test-password"}});
      const cookie=String(login.headers["set-cookie"]).split(";")[0]!;
      const boot=await app.inject({method:"GET",url:"/api/v2/admin/bootstrap",headers:{cookie}});
      const csrf=boot.json().csrfToken as string;
      const listRes=await app.inject({method:"GET",url:"/api/v2/admin/pool",headers:{cookie}});
      expect(listRes.statusCode).toBe(200);
      expect(listRes.json()).toMatchObject({ok:true,nodes:[{id:"pool-1"}]});
      expect(list).toHaveBeenCalledTimes(1);
      const body={revision:"pool-register-json-v1",nodeId:"pool-2",cpu:"4",
        memoryGiB:"8",arch:"x86_64",region:"local"};
      const denied=await app.inject({method:"POST",url:"/api/v2/admin/pool/register",
        headers:{cookie},payload:body});
      expect(denied.statusCode).toBe(403);
      const forged=await app.inject({method:"POST",url:"/api/v2/admin/pool/register",
        headers:{cookie},payload:{...body,_csrf:csrf,tenant:"other"}});
      expect(forged.statusCode).toBe(422);
      const invalid=await app.inject({method:"POST",url:"/api/v2/admin/pool/register",
        headers:{cookie},payload:{...body,_csrf:csrf,cpu:"not-a-number"}});
      expect(invalid.statusCode).toBe(422);
      expect(register).not.toHaveBeenCalled();
      const accepted=await app.inject({method:"POST",url:"/api/v2/admin/pool/register",
        headers:{cookie},payload:{...body,_csrf:csrf}});
      expect(accepted.statusCode).toBe(202);
      expect(accepted.json()).toEqual({ok:true,code:"registration_accepted",online:"unknown"});
      expect(register).toHaveBeenCalledTimes(1);
      expect(register).toHaveBeenCalledWith({node_id:"pool-2",name:"pool-2",
        arch:"x86_64",cpu_total:4,memory_gib_total:8,region:"local"});
    }finally{store.close();await app.close();rmSync(dir,{recursive:true,force:true});}
  });
  it("blocks all pool inventory without an explicit deployment tenant",async()=>{
    const dir=mkdtempSync(join(tmpdir(),"runx-pool-tenant-"));
    const list=vi.spyOn(CpClient.prototype,"listPoolNodes").mockResolvedValue({nodes:[]});
    const {app,store}=createAdminServer({dbPath:join(dir,"a.sqlite"),bootstrapPassword:"test-password",enableAdminWebJsonRoutes:true});
    try{
      await app.ready();
      const login=await app.inject({method:"POST",url:"/api/v2/admin/login",
        headers:{origin:"http://localhost:80"},payload:{username:"admin",password:"test-password"}});
      const cookie=String(login.headers["set-cookie"]).split(";")[0]!;
      const r=await app.inject({method:"GET",url:"/api/v2/admin/pool",headers:{cookie}});
      expect(r.statusCode).toBe(503);
      expect(r.json()).toMatchObject({error:{code:"deployment_tenant_unverified"}});
      expect(list).not.toHaveBeenCalled();
    }finally{store.close();await app.close();rmSync(dir,{recursive:true,force:true});}
  });
});
