import { mkdtempSync,rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { describe,it,expect,vi } from "vitest";
import { createAdminServer } from "../src/server.ts";

describe("Admin-Web Woodpecker JSON - configuration secrecy and runtime admission",()=>{
  it("requires admin/CSRF, retains secret settings, and gates real scaler operations",async()=>{
    const dir=mkdtempSync(join(tmpdir(),"runx-ci-json-"));
    const start=vi.fn(async()=>{}),stop=vi.fn(async()=>{});
    const status=vi.fn(()=>({running:false,started_at:null,last_error:null,audit:[]}));
    const {app,store}=createAdminServer({dbPath:join(dir,"a.sqlite"),
      bootstrapPassword:"test-password",enableAdminWebJsonRoutes:true,effectiveTenant:"default"},{
      ciScaler:{status,start,stop},
    });
    try {
      await app.ready();
      const unauth=await app.inject({method:"GET",url:"/api/v2/admin/woodpecker/settings"});
      expect(unauth.statusCode).toBe(401);
      expect(unauth.headers["content-type"]).toContain("application/json");
      const logged=await app.inject({method:"POST",url:"/api/v2/admin/login",
        headers:{origin:"http://localhost:80"},payload:{username:"admin",password:"test-password"}});
      expect(logged.statusCode).toBe(200);
      const cookie=String(logged.headers["set-cookie"]).split(";")[0]!;
      const boot=await app.inject({method:"GET",url:"/api/v2/admin/bootstrap",headers:{cookie}});
      const csrf=boot.json().csrfToken as string;
      const initial=await app.inject({method:"GET",url:"/api/v2/admin/woodpecker/settings",headers:{cookie}});
      expect(initial.statusCode).toBe(200);
      expect(initial.json()).toMatchObject({ok:true,configured:false,
        schema:{revision:"woodpecker-connection-json-v1"}});
      const payload={revision:"woodpecker-connection-json-v1",
        serverUrl:"https://ci.example.org",agentServerUrl:"ci.example.org:9000",
        agentImage:"woodpeckerci/woodpecker-agent:v3@sha256:"+"a".repeat(64),
        apiToken:"CI_SECRET",preProvisionedTokens:"AGENT_SECRET"};
      const bearer=store.createApiToken("ci-bearer","admin","default").token;
      const bearerWrite=await app.inject({method:"POST",url:"/api/v2/admin/woodpecker/settings",
        headers:{authorization:"Bearer "+bearer},payload:{revision:"woodpecker-connection-json-v1",
          serverUrl:"https://ci.example.org",agentServerUrl:"",agentImage:"",apiToken:"secret",preProvisionedTokens:""}});
      expect(bearerWrite.statusCode).toBe(403);
      expect(bearerWrite.json().error.code).toBe("session_required");
      expect(store.getSetting("woodpecker")).toBeNull();
      const bearerStart=await app.inject({method:"POST",url:"/api/v2/admin/woodpecker/scaler/start",
        headers:{authorization:"Bearer "+bearer},payload:{}});
      expect(bearerStart.statusCode).toBe(403);
      expect(start).not.toHaveBeenCalled();
      const noCsrf=await app.inject({method:"POST",url:"/api/v2/admin/woodpecker/settings",
        headers:{cookie},payload});
      expect(noCsrf.statusCode).toBe(403);
      expect(store.getSetting("woodpecker")).toBeNull();
      const forbiddenUrl=await app.inject({method:"POST",url:"/api/v2/admin/woodpecker/settings",
        headers:{cookie},payload:{...payload,_csrf:csrf,serverUrl:"file:///etc/passwd"}});
      expect(forbiddenUrl.statusCode).toBe(422);
      const forged=await app.inject({method:"POST",url:"/api/v2/admin/woodpecker/settings",
        headers:{cookie},payload:{...payload,_csrf:csrf,tenant:"forged"}});
      expect(forged.statusCode).toBe(400);
      const accepted=await app.inject({method:"POST",url:"/api/v2/admin/woodpecker/settings",
        headers:{cookie},payload:{...payload,_csrf:csrf}});
      expect(accepted.statusCode).toBe(200);
      expect(accepted.body).not.toContain("CI_SECRET");
      expect(accepted.body).not.toContain("AGENT_SECRET");
      const refreshed=await app.inject({method:"GET",url:"/api/v2/admin/woodpecker/settings",
        headers:{cookie}});
      expect(refreshed.json()).toMatchObject({ok:true,configured:true,
        values:{apiTokenConfigured:true,preProvisionedTokensConfigured:true,
          serverUrl:"https://ci.example.org"}});
      expect(refreshed.body).not.toContain("CI_SECRET");
      expect(refreshed.body).not.toContain("AGENT_SECRET");
      const revised=await app.inject({method:"POST",url:"/api/v2/admin/woodpecker/settings",
        headers:{cookie},payload:{...payload,_csrf:csrf,
          apiToken:"",preProvisionedTokens:"",agentServerUrl:"new.example.org:9000"}});
      expect(revised.statusCode).toBe(200);
      const saved=JSON.parse(store.getSetting("woodpecker")??"{}");
      expect(saved.apiToken).toBe("CI_SECRET");
      expect(saved.preProvisionedTokens).toEqual(["AGENT_SECRET"]);
      expect(saved.agentServerUrl).toBe("new.example.org:9000");
      const noStartCsrf=await app.inject({method:"POST",
        url:"/api/v2/admin/woodpecker/scaler/start",headers:{cookie},payload:{}});
      expect(noStartCsrf.statusCode).toBe(403);
      expect(start).not.toHaveBeenCalled();
      const started=await app.inject({method:"POST",
        url:"/api/v2/admin/woodpecker/scaler/start",headers:{cookie},payload:{_csrf:csrf}});
      expect(started.statusCode).toBe(200);
      expect(start).toHaveBeenCalledTimes(1);
      expect(start).toHaveBeenCalledWith(expect.objectContaining({apiToken:"CI_SECRET"}));
      const stopped=await app.inject({method:"POST",
        url:"/api/v2/admin/woodpecker/scaler/stop",headers:{cookie},payload:{_csrf:csrf}});
      expect(stopped.statusCode).toBe(200);
      expect(stop).toHaveBeenCalledTimes(1);
    }finally{store.close();await app.close();rmSync(dir,{recursive:true,force:true});}
  });
  it("denies global CI settings and scaler controls outside the effective tenant",async()=>{
    const dir=mkdtempSync(join(tmpdir(),"runx-ci-tenant-"));
    const start=vi.fn(async()=>{}),stop=vi.fn(async()=>{});
    const {app,store}=createAdminServer({dbPath:join(dir,"a.sqlite"),bootstrapPassword:"test-password",
      enableAdminWebJsonRoutes:true,effectiveTenant:"other-tenant"},{ciScaler:{status:()=>({running:false,started_at:null,last_error:null,audit:[]}),start,stop}});
    try{
      const login=await app.inject({method:"POST",url:"/api/v2/admin/login",
        headers:{origin:"http://localhost:80"},payload:{username:"admin",password:"test-password"}});
      const cookie=String(login.headers["set-cookie"]).split(";")[0]!;
      const boot=await app.inject({method:"GET",url:"/api/v2/admin/bootstrap",headers:{cookie}});
      const csrf=boot.json().csrfToken as string;
      const read=await app.inject({method:"GET",url:"/api/v2/admin/woodpecker/settings",headers:{cookie}});
      expect(read.statusCode).toBe(503);
      const write=await app.inject({method:"POST",url:"/api/v2/admin/woodpecker/settings",headers:{cookie},
        payload:{_csrf:csrf,revision:"woodpecker-connection-json-v1",serverUrl:"https://ci.example.org",
          agentServerUrl:"",agentImage:"",apiToken:"secret",preProvisionedTokens:""}});
      expect(write.statusCode).toBe(503);
      const started=await app.inject({method:"POST",url:"/api/v2/admin/woodpecker/scaler/start",
        headers:{cookie},payload:{_csrf:csrf}});
      const stopped=await app.inject({method:"POST",url:"/api/v2/admin/woodpecker/scaler/stop",
        headers:{cookie},payload:{_csrf:csrf}});
      expect(started.statusCode).toBe(503);expect(stopped.statusCode).toBe(503);
      expect(start).not.toHaveBeenCalled();expect(stop).not.toHaveBeenCalled();
      expect(store.getSetting("woodpecker")).toBeNull();
    }finally{store.close();await app.close();rmSync(dir,{recursive:true,force:true});}
  });

});
