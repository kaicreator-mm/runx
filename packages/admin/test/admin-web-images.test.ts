import { mkdtempSync,rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe,it,expect,vi } from "vitest";
import { createAdminServer } from "../src/server.ts";

describe("Admin-Web image JSON: real configured provider and no cloud side-effect without admission",()=>{
  it("lists configured image revisions without secrets and validates a single registration",async()=>{
    const dir=mkdtempSync(join(tmpdir(),"runx-image-json-"));
    const register=vi.fn(async(_input:{provider:string;region:string;image_id:string})=>({
      revision_id:"rev-new",created_at:"2026-11-02",build_source:"register",notes:"",
      images:[{provider:"aliyun",region:"cn-hongkong",image_id:"img-new"}],
    }));
    const nodeImages={
      revisions:()=>[{revision_id:"rev-old",created_at:"2026-11-01",build_source:"register",
        notes:"",images:[{provider:"aliyun",region:"cn-hongkong",image_id:"img-old"}]}],
      activeRevisionId:()=>"rev-old",builds:()=>[{
        id:"build-1",provider:"aliyun",region:"cn-hongkong",instance_id:"secret-instance-id",
        name:"ni-test",image_id:null,state:"failed" as const,error:"provider token sk_test_image_secret",
        started_at:"2026-11-02T00:00:00.000Z",revision_id:null,
      }],
      register,buildFromInstance:vi.fn(),bakeFull:vi.fn(),
    };
    const {app,store}=createAdminServer({
      dbPath:join(dir,"a.sqlite"),bootstrapPassword:"test-password",enableAdminWebJsonRoutes:true,effectiveTenant:"default",
    },{nodeImages,providers:[{name:"aliyun",real:true}]});
    try{
      await app.ready();
      const anon=await app.inject({method:"GET",url:"/api/v2/admin/images"});
      expect(anon.statusCode).toBe(401);
      const login=await app.inject({method:"POST",url:"/api/v2/admin/login",
        headers:{origin:"http://localhost:80"},payload:{username:"admin",password:"test-password"}});
      expect(login.statusCode).toBe(200);
      const cookie=String(login.headers["set-cookie"]).split(";")[0]!;
      const bootstrap=await app.inject({method:"GET",url:"/api/v2/admin/bootstrap",headers:{cookie}});
      const csrf=bootstrap.json().csrfToken as string;
      const list=await app.inject({method:"GET",url:"/api/v2/admin/images",headers:{cookie}});
      expect(list.statusCode).toBe(200);
      expect(list.json()).toMatchObject({ok:true,activeRevisionId:"rev-old",
        providers:[{name:"aliyun",real:true}],revisions:[{revision_id:"rev-old"}]});
      expect(list.headers["cache-control"]).toBe("no-store");
      expect(list.json().builds[0]).toEqual({
        id:"build-1",provider:"aliyun",region:"cn-hongkong",name:"ni-test",
        state:"failed",image_id:null,error:"详细错误已隐藏；请通过受控运维流程排查。",
      });
      expect(JSON.stringify(list.json())).not.toContain("secret-instance-id");
      expect(JSON.stringify(list.json())).not.toContain("sk_test_image_secret");
      const bearer=store.createApiToken("image-bearer","admin","default").token;
      const bearerWrite=await app.inject({method:"POST",url:"/api/v2/admin/images/register",
        headers:{authorization:"Bearer "+bearer},
        payload:{revision:"image-register-json-v1",provider:"aliyun",region:"cn-hongkong",image_id:"img-bearer"}});
      expect(bearerWrite.statusCode).toBe(403);
      expect(bearerWrite.json().error.code).toBe("session_required");
      expect(register).not.toHaveBeenCalled();
      const noCsrf=await app.inject({method:"POST",url:"/api/v2/admin/images/register",
        headers:{cookie},payload:{revision:"image-register-json-v1",provider:"aliyun",
        region:"cn-hongkong",image_id:"img-new"}});
      expect(noCsrf.statusCode).toBe(403);
      const forged=await app.inject({method:"POST",url:"/api/v2/admin/images/register",
        headers:{cookie},payload:{_csrf:csrf,revision:"image-register-json-v1",provider:"evil",
        region:"cn-hongkong",image_id:"img-new"}});
      expect(forged.statusCode).toBe(422);
      const foreign=await app.inject({method:"POST",url:"/api/v2/admin/images/register",
        headers:{cookie},payload:{_csrf:csrf,revision:"image-register-json-v1",provider:"aliyun",
        region:"cn-hongkong",image_id:"img-new",tenant:"other"}});
      expect(foreign.statusCode).toBe(422);
      expect(register).not.toHaveBeenCalled();
      const accepted=await app.inject({method:"POST",url:"/api/v2/admin/images/register",
        headers:{cookie},payload:{_csrf:csrf,revision:"image-register-json-v1",provider:"aliyun",
        region:"cn-hongkong",image_id:"img-new"}});
      expect(accepted.statusCode).toBe(201);
      expect(accepted.json()).toMatchObject({ok:true,revisionId:"rev-new"});
      expect(register).toHaveBeenCalledTimes(1);
      expect(register).toHaveBeenCalledWith({
        provider:"aliyun",region:"cn-hongkong",image_id:"img-new",
      });
    }finally{store.close();await app.close();rmSync(dir,{recursive:true,force:true});}
  });
  it("does not expose or mutate the global image registry outside the effective tenant",async()=>{
    const dir=mkdtempSync(join(tmpdir(),"runx-image-tenant-"));
    const register=vi.fn(async()=>({revision_id:"should-not-exist",created_at:"2026-11-02",build_source:"register",notes:"",images:[]}));
    const {app,store}=createAdminServer({dbPath:join(dir,"a.sqlite"),bootstrapPassword:"test-password",
      enableAdminWebJsonRoutes:true,effectiveTenant:"other-tenant"},{
      nodeImages:{revisions:()=>[],activeRevisionId:()=>null,builds:()=>[],register,
        buildFromInstance:vi.fn(),bakeFull:vi.fn()},providers:[{name:"aliyun",real:true}],
    });
    try{
      const login=await app.inject({method:"POST",url:"/api/v2/admin/login",
        headers:{origin:"http://localhost:80"},payload:{username:"admin",password:"test-password"}});
      const cookie=String(login.headers["set-cookie"]).split(";")[0]!;
      const boot=await app.inject({method:"GET",url:"/api/v2/admin/bootstrap",headers:{cookie}});
      const csrf=boot.json().csrfToken as string;
      const read=await app.inject({method:"GET",url:"/api/v2/admin/images",headers:{cookie}});
      expect(read.statusCode).toBe(503);
      const write=await app.inject({method:"POST",url:"/api/v2/admin/images/register",headers:{cookie},
        payload:{_csrf:csrf,revision:"image-register-json-v1",provider:"aliyun",region:"cn-hongkong",image_id:"img-1"}});
      expect(write.statusCode).toBe(503);
      expect(register).not.toHaveBeenCalled();
    }finally{store.close();await app.close();rmSync(dir,{recursive:true,force:true});}
  });

});
