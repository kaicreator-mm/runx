import { mkdtempSync,rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach,describe,expect,it,vi } from "vitest";
import { createAdminServer } from "../src/server.ts";
import { CpClient } from "../src/cp-client.ts";
import { projectOwnedJob,projectJobLogs } from "../src/routes/admin-web-jobs.ts";

afterEach(()=>vi.restoreAllMocks());

describe("Admin-Web Jobs JSON: enforce real CP tenant before detail, logs and cancel",()=>{
  const id="job-7";
  const owned={job_id:id,state:"Running",tenant:"default",attempt:2,
    created_at:"2026-11-02T00:00:00Z",spec:{job:{tenant:"default"}}};
  it("rejects absent IDs, missing owner and malformed log pages (fail closed)",()=>{
    expect(projectOwnedJob({...owned,tenant:"foreign",spec:{job:{tenant:"foreign"}}},id,"default"))
      .toEqual({ok:false,code:"unverified_tenant"});
    expect(projectOwnedJob({job_id:id,state:"Running"},id,"default"))
      .toEqual({ok:false,code:"unverified_tenant"});
    expect(projectOwnedJob({...owned,job_id:"job-other"},id,"default"))
      .toEqual({ok:false,code:"unverified_job"});
    expect(projectOwnedJob({tenant:"foreign",job:owned},id,"default"))
      .toEqual({ok:false,code:"unverified_tenant"});
    expect(projectOwnedJob({job_id:"job-other",job:owned},id,"default"))
      .toEqual({ok:false,code:"unverified_job"});
    expect(projectOwnedJob({tenant:"default",job:{...owned,tenant:"foreign"}},id,"default"))
      .toEqual({ok:false,code:"unverified_tenant"});
    expect(projectOwnedJob({...owned,job:null},id,"default"))
      .toEqual({ok:false,code:"unverified_job"});
    expect(projectJobLogs({logs:[{seq:1,stream:"stdout",text:"ok"}]}))
      .toMatchObject({ok:true,nextCursor:null,logs:[{seq:1,text:"ok"}]});
    expect(projectJobLogs({logs:[{seq:2,stream:"stdout",text:"a"},
      {seq:1,stream:"stdout",text:"b"}]})).toEqual({ok:false,code:"invalid_logs"});
    expect(projectJobLogs({status:"healthy"})).toEqual({ok:false,code:"invalid_logs"});
  });

  it("denies forged/foreign job reads before log I/O, enforces CSRF/stale state on cancel",async()=>{
    const dir=mkdtempSync(join(tmpdir(),"runx-job-detail-json-"));
    const getJob=vi.spyOn(CpClient.prototype,"getJob").mockImplementation(async target=>
      target==="foreign"?
        {job_id:target,state:"Running",tenant:"other",spec:{job:{tenant:"other"}}}:
        target==="terminal"?{...owned,job_id:target,state:"Completed"}:
        {...owned,job_id:target});
    const getLogs=vi.spyOn(CpClient.prototype,"getJobLogs").mockResolvedValue({
      logs:[{seq:0,stream:"stdout",text:"redacted example",at:"2026-11-02T00:00:00Z"}]});
    const cancel=vi.spyOn(CpClient.prototype,"cancelJob").mockResolvedValue({ok:true});
    const {app,store}=createAdminServer({dbPath:join(dir,"admin.sqlite"),bootstrapPassword:"test-password",enableAdminWebJsonRoutes:true});
    try {
      await app.ready();
      const anon=await app.inject({method:"GET",url:"/api/v2/admin/jobs/"+id});
      expect(anon.statusCode).toBe(401);
      const login=await app.inject({method:"POST",url:"/api/v2/admin/login",
        headers:{origin:"http://localhost:80"},payload:{username:"admin",password:"test-password"}});
      expect(login.statusCode).toBe(200);
      const cookie=String(login.headers["set-cookie"]).split(";")[0]!;
      const boot=await app.inject({method:"GET",url:"/api/v2/admin/bootstrap",headers:{cookie}});
      const csrf=boot.json().csrfToken as string;
      const foreign=await app.inject({method:"GET",url:"/api/v2/admin/jobs/foreign/logs",headers:{cookie}});
      expect(foreign.statusCode).toBe(404);
      expect(getLogs).not.toHaveBeenCalled();
      const invalid=await app.inject({method:"GET",url:"/api/v2/admin/jobs/"+id+"/logs?after_seq=-1",headers:{cookie}});
      expect(invalid.statusCode).toBe(400);
      const detail=await app.inject({method:"GET",url:"/api/v2/admin/jobs/"+id,headers:{cookie}});
      expect(detail.statusCode).toBe(200);
      expect(detail.json()).toMatchObject({ok:true,canCancel:true,job:{id,state:"Running",attempt:2}});
      const logs=await app.inject({method:"GET",url:"/api/v2/admin/jobs/"+id+"/logs",headers:{cookie}});
      expect(logs.statusCode).toBe(200);
      expect(logs.json()).toMatchObject({ok:true,logs:[{seq:0,text:"redacted example"}]});
      const noCsrf=await app.inject({method:"POST",url:"/api/v2/admin/jobs/"+id+"/cancel",
        headers:{cookie},payload:{expectedState:"Running"}});
      expect(noCsrf.statusCode).toBe(403);
      const stale=await app.inject({method:"POST",url:"/api/v2/admin/jobs/"+id+"/cancel",
        headers:{cookie},payload:{_csrf:csrf,expectedState:"Queued"}});
      expect(stale.statusCode).toBe(409);
      const forged=await app.inject({method:"POST",url:"/api/v2/admin/jobs/"+id+"/cancel",
        headers:{cookie},payload:{_csrf:csrf,expectedState:"Running",tenant:"other"}});
      expect(forged.statusCode).toBe(400);
      expect(cancel).not.toHaveBeenCalled();
      const foreignCancel=await app.inject({method:"POST",url:"/api/v2/admin/jobs/foreign/cancel",
        headers:{cookie},payload:{_csrf:csrf,expectedState:"Running"}});
      expect(foreignCancel.statusCode).toBe(404);
      const terminalCancel=await app.inject({method:"POST",url:"/api/v2/admin/jobs/terminal/cancel",
        headers:{cookie},payload:{_csrf:csrf,expectedState:"Completed"}});
      expect(terminalCancel.statusCode).toBe(409);
      expect(cancel).not.toHaveBeenCalled();
      const accepted=await app.inject({method:"POST",url:"/api/v2/admin/jobs/"+id+"/cancel",
        headers:{cookie},payload:{_csrf:csrf,expectedState:"Running"}});
      expect(accepted.statusCode).toBe(202);
      expect(accepted.json()).toMatchObject({ok:true,code:"cancellation_requested"});
      expect(cancel).toHaveBeenCalledTimes(1);
      expect(cancel).toHaveBeenCalledWith(id);
      expect(getJob).toHaveBeenCalled();
    }finally{store.close();await app.close();rmSync(dir,{recursive:true,force:true});}
  });
});
