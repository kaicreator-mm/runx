import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createAdminServer } from "../src/server.ts";
import { projectScopedJobList } from "../src/routes/admin-web-json.ts";

describe("SEP02 Admin-Web JSON-only boundary", () => {
  it("JSON login shares session guard, CSRF, tenant and logout invalidation", async () => {
    const dir=mkdtempSync(join(tmpdir(),"runx-admin-web-"));
    const {app,store}=createAdminServer({
      dbPath:join(dir,"admin.sqlite"),
      bootstrapPassword:"valid-password-for-test",
      enableAdminWebJsonRoutes:true,
      effectiveTenant:"default",
    },{
      providers: [{name:"aliyun",real:true}],
      v06Projection:()=>({
        deployment_id:"deployment",effective_tenant:"default",public_exposure_enabled:false,
        capabilities:[{label:"MCP",configured:false,qualification:"NOT_QUALIFIED_DISABLED",health:"UNKNOWN"}],
      }),
    });
    try{
      await app.ready();
      const anonymous=await app.inject({method:"GET",url:"/api/v2/admin/bootstrap"});
      expect(anonymous.statusCode).toBe(401);
      expect(anonymous.headers["content-type"]).toContain("application/json");
      const deniedOrigin=await app.inject({
        method:"POST",url:"/api/v2/admin/login",
        headers:{origin:"https://evil.example",host:"localhost:80"},
        payload:{username:"admin",password:"valid-password-for-test"},
      });
      expect(deniedOrigin.statusCode).toBe(403);
      const missingOrigin=await app.inject({method:"POST",url:"/api/v2/admin/login",
        payload:{username:"admin",password:"valid-password-for-test"}});
      expect(missingOrigin.statusCode).toBe(403);
      const logged=await app.inject({method:"POST",url:"/api/v2/admin/login",
        headers:{origin:"http://localhost:80"},
        payload:{username:"admin",password:"valid-password-for-test"}});
      expect(logged.statusCode).toBe(200);
      expect(logged.headers["content-type"]).toContain("application/json");
      const secureLogged=await app.inject({method:"POST",url:"/api/v2/admin/login",
        headers:{origin:"https://localhost:80",host:"localhost:80","x-forwarded-proto":"https"},
        payload:{username:"admin",password:"valid-password-for-test"}});
      expect(secureLogged.statusCode).toBe(200);
      expect(String(secureLogged.headers["set-cookie"])).toContain("Secure");
      const cookie=String(logged.headers["set-cookie"]).split(";")[0]!;
      expect(cookie).toMatch(/^ecf_session=/);
      expect(JSON.stringify(logged.json())).not.toContain("valid-password-for-test");
      const boot=await app.inject({method:"GET",url:"/api/v2/admin/bootstrap",headers:{cookie}});
      expect(boot.statusCode).toBe(200);
      expect(boot.headers["cache-control"]).toBe("no-store");
      expect(boot.json()).toMatchObject({ok:true,session:true,
        principal:{username:"admin",role:"admin"}});
      const csrf=boot.json().csrfToken as string;
      expect(csrf.length).toBeGreaterThan(5);
      const capabilities=await app.inject({method:"GET",url:"/api/v2/admin/capabilities",headers:{cookie}});
      expect(capabilities.statusCode).toBe(200);
      expect(capabilities.json()).toMatchObject({ok:true,capabilities:[{label:"MCP",health:"UNKNOWN"}]});
      store.addAudit("admin","settings.defaults","none","test data");
      const audit=await app.inject({method:"GET",url:"/api/v2/admin/audit",headers:{cookie}});
      expect(audit.statusCode).toBe(200);
      expect(audit.json().entries).toEqual(expect.arrayContaining([
        expect.objectContaining({actor:"admin",action:"settings.defaults"}),
      ]));
      const beforeTokens=await app.inject({method:"GET",url:"/api/v2/admin/tokens",headers:{cookie}});
      expect(beforeTokens.statusCode).toBe(200);
      expect(beforeTokens.json()).toMatchObject({ok:true,tokens:[]});
      const deniedToken=await app.inject({method:"POST",url:"/api/v2/admin/tokens",headers:{cookie},
        payload:{revision:"token-create-json-v1",name:"test-ci",role:"viewer"}});
      expect(deniedToken.statusCode).toBe(403);
      const forgedToken=await app.inject({method:"POST",url:"/api/v2/admin/tokens",headers:{cookie},
        payload:{_csrf:csrf,revision:"token-create-json-v1",name:"test-ci",role:"viewer",tenant:"foreign"}});
      expect(forgedToken.statusCode).toBe(400);
      const mintedToken=await app.inject({method:"POST",url:"/api/v2/admin/tokens",headers:{cookie},
        payload:{_csrf:csrf,revision:"token-create-json-v1",name:"test-ci",role:"viewer"}});
      expect(mintedToken.statusCode).toBe(201);
      const secret=mintedToken.json().token as string;
      expect(secret.length).toBeGreaterThan(16);
      const activeTokens=await app.inject({method:"GET",url:"/api/v2/admin/tokens",headers:{cookie}});
      expect(activeTokens.statusCode).toBe(200);
      expect(activeTokens.body).not.toContain(secret);
      const tokenId=activeTokens.json().tokens[0].id as number;
      const noRevokeCsrf=await app.inject({method:"POST",url:`/api/v2/admin/tokens/${tokenId}/revoke`,
        headers:{cookie},payload:{}});
      expect(noRevokeCsrf.statusCode).toBe(403);
      const revoked=await app.inject({method:"POST",url:`/api/v2/admin/tokens/${tokenId}/revoke`,
        headers:{cookie},payload:{_csrf:csrf}});
      expect(revoked.statusCode).toBe(200);
      const revokedAgain=await app.inject({method:"POST",url:`/api/v2/admin/tokens/${tokenId}/revoke`,
        headers:{cookie},payload:{_csrf:csrf}});
      expect(revokedAgain.statusCode).toBe(404);
      expect(store.resolveApiToken(secret)).toBeUndefined();
      const bearerAdmin=store.createApiToken("bearer-admin","admin","default").token;
      const bearerTargetCreated=store.createApiToken("bearer-target","viewer","default");
      const bearerTarget=bearerTargetCreated.info;
      const bearerSettings=await app.inject({method:"POST",url:"/api/v2/admin/settings/defaults",
        headers:{authorization:"Bearer "+bearerAdmin},
        payload:{revision:"submit-defaults-json-v1",provider:"aliyun",regions:"ap-southeast-1"}});
      expect(bearerSettings.statusCode).toBe(403);
      expect(bearerSettings.json().error.code).toBe("session_required");
      const bearerRevoke=await app.inject({method:"POST",url:`/api/v2/admin/tokens/${bearerTarget.id}/revoke`,
        headers:{authorization:"Bearer "+bearerAdmin},payload:{}});
      expect(bearerRevoke.statusCode).toBe(403);
      expect(store.resolveApiToken(bearerTargetCreated.token)).toBeDefined();
      const ciStatus=await app.inject({method:"GET",url:"/api/v2/admin/woodpecker/status",headers:{cookie}});
      expect(ciStatus.statusCode).toBe(200);
      expect(ciStatus.json()).toEqual({ok:true,configured:"no",scalerRunning:null,leaseStatus:"unknown"});
      store.setSetting("woodpecker",JSON.stringify({apiToken:"SECRET_CI_TOKEN",preProvisionedTokens:["SECRET_AGENT_TOKEN"]}));
      const invalidCi=await app.inject({method:"GET",url:"/api/v2/admin/woodpecker/status",headers:{cookie}});
      expect(invalidCi.json()).toEqual({ok:true,configured:"unknown",scalerRunning:null,leaseStatus:"unknown"});
      expect(invalidCi.body).not.toContain("SECRET_CI_TOKEN");
      expect(invalidCi.body).not.toContain("SECRET_AGENT_TOKEN");
      const getSettings=await app.inject({method:"GET",url:"/api/v2/admin/settings/defaults",headers:{cookie}});
      expect(getSettings.statusCode).toBe(200);
      expect(getSettings.json()).toMatchObject({ok:true,providers:["aliyun"],schema:{revision:"submit-defaults-json-v1"}});
      const deniedSettings=await app.inject({method:"POST",url:"/api/v2/admin/settings/defaults",headers:{cookie},
        payload:{revision:"submit-defaults-json-v1",provider:"aliyun",regions:"cn-hongkong"}});
      expect(deniedSettings.statusCode).toBe(403);
      expect(deniedSettings.headers["content-type"]).toContain("application/json");
      const forgedProvider=await app.inject({method:"POST",url:"/api/v2/admin/settings/defaults",headers:{cookie},
        payload:{_csrf:csrf,revision:"submit-defaults-json-v1",provider:"other",regions:"cn-hongkong"}});
      expect(forgedProvider.statusCode).toBe(422);
      const saved=await app.inject({method:"POST",url:"/api/v2/admin/settings/defaults",headers:{cookie},
        payload:{_csrf:csrf,revision:"submit-defaults-json-v1",provider:"aliyun",regions:"cn-hongkong"}});
      expect(saved.statusCode).toBe(200);
      expect(saved.json()).toMatchObject({ok:true,defaults:{provider:"aliyun",regions:["cn-hongkong"]}});
      expect(JSON.parse(store.getSetting("submitDefaults")??"{}")).toEqual({provider:"aliyun",regions:["cn-hongkong"]});
      store.setSetting("submitDefaults",JSON.stringify({provider:"removed",regions:[]}));
      const staleGet=await app.inject({method:"GET",url:"/api/v2/admin/settings/defaults",headers:{cookie}});
      expect(staleGet.json().schema.fields.some((f:{name:string})=>f.name==="confirmReplaceStale")).toBe(true);
      const stalePost=await app.inject({method:"POST",url:"/api/v2/admin/settings/defaults",headers:{cookie},
        payload:{_csrf:csrf,revision:"submit-defaults-json-v1",provider:"",regions:""}});
      expect(stalePost.statusCode).toBe(409);
      const confirmed=await app.inject({method:"POST",url:"/api/v2/admin/settings/defaults",headers:{cookie},
        payload:{_csrf:csrf,revision:"submit-defaults-json-v1",provider:"",regions:"",confirmReplaceStale:true}});
      expect(confirmed.statusCode).toBe(200);
      const invalidJobs=await app.inject({method:"GET",url:"/api/v2/admin/jobs?tenant=foreign",headers:{cookie}});
      expect(invalidJobs.statusCode).toBe(400);
      const noCsrf=await app.inject({method:"POST",url:"/api/v2/admin/logout",headers:{cookie},payload:{}});
      expect(noCsrf.statusCode).toBe(403);
      const logout=await app.inject({method:"POST",url:"/api/v2/admin/logout",headers:{cookie},
        payload:{_csrf:csrf}});
      expect(logout.statusCode).toBe(200);
      const after=await app.inject({method:"GET",url:"/api/v2/admin/bootstrap",headers:{cookie}});
      expect(after.statusCode).toBe(401);
      const bad=await app.inject({method:"POST",url:"/api/v2/admin/login",
        headers:{origin:"http://localhost:80"},payload:{username:"admin",password:"wrong"}});
      expect(bad.statusCode).toBe(401);
    }finally{store.close();await app.close();rmSync(dir,{recursive:true,force:true});}
  });
  it("fails closed for deployment-global audit/settings/CI feeds outside the effective tenant", async()=>{
    const dir=mkdtempSync(join(tmpdir(),"runx-admin-web-"));
    const {app,store}=createAdminServer({
      dbPath:join(dir,"global.sqlite"),bootstrapPassword:"global-test-password",
      enableAdminWebJsonRoutes:true,effectiveTenant:"another-tenant",
    },{providers:[{name:"aliyun",real:true}]});
    try{
      const login=await app.inject({method:"POST",url:"/api/v2/admin/login",
        headers:{origin:"http://localhost:80"},payload:{username:"admin",password:"global-test-password"}});
      const cookie=String(login.headers["set-cookie"]).split(";")[0]!;
      const boot=await app.inject({method:"GET",url:"/api/v2/admin/bootstrap",headers:{cookie}});
      const csrf=boot.json().csrfToken as string;
      for(const url of ["/api/v2/admin/audit","/api/v2/admin/woodpecker/status","/api/v2/admin/settings/defaults"]){
        const res=await app.inject({method:"GET",url,headers:{cookie}});
        expect(res.statusCode).toBe(503);
        expect(res.json().error.code).toBe("deployment_tenant_unverified");
      }
      store.setSetting("submitDefaults",JSON.stringify({provider:"",regions:[]}));
      const write=await app.inject({method:"POST",url:"/api/v2/admin/settings/defaults",headers:{cookie},
        payload:{_csrf:csrf,revision:"submit-defaults-json-v1",provider:"aliyun",regions:"ap-southeast-1"}});
      expect(write.statusCode).toBe(503);
      expect(JSON.parse(store.getSetting("submitDefaults")??"{}")).toEqual({provider:"",regions:[]});
    }finally{store.close();await app.close();rmSync(dir,{recursive:true,force:true});}
  });
  it("does not downgrade malformed, unknown-owner or foreign-owner CP jobs to healthy zero",()=>{
    expect(projectScopedJobList({jobs:[]}, "my-tenant")).toEqual({ok:true,jobs:[]});
    expect(projectScopedJobList({jobs:[{job_id:"one",state:"Running",tenant:"my-tenant"}]},"my-tenant"))
      .toEqual({ok:true,jobs:[{id:"one",state:"Running",createdAt:null}]});
    expect(projectScopedJobList({jobs:[{id:"legacy-id",state:"Queued",tenant:"my-tenant"}]},"my-tenant"))
      .toEqual({ok:true,jobs:[{id:"legacy-id",state:"Queued",createdAt:null}]});
    for(const raw of [undefined,{}, {jobs:null}, {jobs:[null]}, {jobs:[{state:"Running",tenant:"my-tenant"}]}]){
      expect(projectScopedJobList(raw,"my-tenant")).toMatchObject({ok:false,code:"invalid_cp_response"});
    }
    for(const raw of [{jobs:[{job_id:"foreign",state:"Running",tenant:"foreign"}]},
      {jobs:[{job_id:"unknown",state:"Queued"}]}]){
      expect(projectScopedJobList(raw,"my-tenant")).toEqual({ok:false,code:"unverified_tenant"});
    }
  });
  it("rejects cross-tenant capability projection before emitting any object list", async()=>{
    const dir=mkdtempSync(join(tmpdir(),"runx-admin-web-"));
    const {app,store}=createAdminServer({dbPath:join(dir,"a.sqlite"),bootstrapPassword:"test-password",enableAdminWebJsonRoutes:true,effectiveTenant:"default"},
      {v06Projection:()=>({deployment_id:"other",effective_tenant:"foreign",public_exposure_enabled:true,capabilities:[]})});
    try{
      const login=await app.inject({method:"POST",url:"/api/v2/admin/login",headers:{origin:"http://localhost:80"},payload:{username:"admin",password:"test-password"}});
      const cookie=String(login.headers["set-cookie"]).split(";")[0]!;
      const res=await app.inject({method:"GET",url:"/api/v2/admin/capabilities",headers:{cookie}});
      expect(res.statusCode).toBe(403);
      expect(res.body).not.toContain("foreign");
    }finally{store.close();await app.close();rmSync(dir,{recursive:true,force:true});}
  });
});
