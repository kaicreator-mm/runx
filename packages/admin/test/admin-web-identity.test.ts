import {mkdtempSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {describe,it,expect} from "vitest";
import {createAdminServer} from "../src/server.ts";
describe("SEP04-C Admin-Web identity migration",()=>{
  it("rejects foreign/self/CSRF/stale user-state writes, and safely resets passwords",async()=>{
    const dir=mkdtempSync(join(tmpdir(),"runx-identity-"));
    const {app,store}=createAdminServer({dbPath:join(dir,"admin.sqlite"),bootstrapPassword:"valid-test-bootstrap-password"});
    try{
      store.createUser("target","old-target-password","viewer","default");
      store.createUser("foreign","old-foreign-password","viewer","other");
      const login=await app.inject({method:"POST",url:"/api/v2/admin/login",
        payload:{username:"admin",password:"valid-test-bootstrap-password"}});
      const cookie=String(login.headers["set-cookie"]).split(";")[0]!;
      const boot=await app.inject({method:"GET",url:"/api/v2/admin/bootstrap",headers:{cookie}});
      const csrf=boot.json().csrfToken as string;
      const forms=await app.inject({method:"GET",url:"/api/v2/admin/identity/forms",headers:{cookie}});
      expect(forms.json().reset.revision).toBe("user-password-json-v1");
      const b={_csrf:csrf,revision:"user-status-json-v1",disabled:true,expectedDisabled:false};
      const url="/api/v2/admin/users/target/status";
      expect((await app.inject({method:"POST",url,headers:{cookie},payload:{...b,_csrf:"bad"}})).statusCode).toBe(403);
      expect((await app.inject({method:"POST",url:"/api/v2/admin/users/foreign/status",headers:{cookie},payload:b})).statusCode).toBe(404);
      expect((await app.inject({method:"POST",url:"/api/v2/admin/users/admin/status",headers:{cookie},payload:b})).statusCode).toBe(403);
      expect(Boolean(store.findUser("target")?.disabled)).toBe(false);
      expect((await app.inject({method:"POST",url,headers:{cookie},payload:b})).statusCode).toBe(200);
      expect(Boolean(store.findUser("target")?.disabled)).toBe(true);
      expect((await app.inject({method:"POST",url,headers:{cookie},payload:b})).statusCode).toBe(409);
      const reset={_csrf:csrf,revision:"user-password-json-v1",password:"new-target-password"};
      expect((await app.inject({method:"POST",url:"/api/v2/admin/users/foreign/password",headers:{cookie},payload:reset})).statusCode).toBe(404);
      expect((await app.inject({method:"POST",url:"/api/v2/admin/users/target/password",headers:{cookie},payload:{...reset,tenant:"other"}})).statusCode).toBe(400);
      const changed=await app.inject({method:"POST",url:"/api/v2/admin/users/target/password",headers:{cookie},payload:reset});
      expect(changed.statusCode).toBe(200);
      expect(changed.body).not.toContain("new-target-password");
      expect(store.listAudit().some(e=>e.action==="user.password"&&e.target==="target")).toBe(true);
    }finally{await app.close();store.close();rmSync(dir,{recursive:true,force:true});}
  });
  it("requires old password and invalidates self session",async()=>{
    const dir=mkdtempSync(join(tmpdir(),"runx-account-"));
    const {app,store}=createAdminServer({dbPath:join(dir,"admin.sqlite"),bootstrapPassword:"valid-test-bootstrap-password"});
    try{
      const login=await app.inject({method:"POST",url:"/api/v2/admin/login",
        payload:{username:"admin",password:"valid-test-bootstrap-password"}});
      const cookie=String(login.headers["set-cookie"]).split(";")[0]!;
      const boot=await app.inject({method:"GET",url:"/api/v2/admin/bootstrap",headers:{cookie}});
      const csrf=boot.json().csrfToken as string;
      const url="/api/v2/admin/account/password";
      const payload={_csrf:csrf,revision:"account-password-json-v1",oldPassword:"wrong",newPassword:"new-account-password"};
      expect((await app.inject({method:"POST",url,headers:{cookie},payload})).statusCode).toBe(403);
      const changed=await app.inject({method:"POST",url,headers:{cookie},payload:{...payload,oldPassword:"valid-test-bootstrap-password"}});
      expect(changed.statusCode).toBe(200);
      expect((await app.inject({method:"GET",url:"/api/v2/admin/bootstrap",headers:{cookie}})).statusCode).toBe(401);
      expect(store.authenticate("admin","new-account-password")).toBeDefined();
    }finally{await app.close();store.close();rmSync(dir,{recursive:true,force:true});}
  });
});
