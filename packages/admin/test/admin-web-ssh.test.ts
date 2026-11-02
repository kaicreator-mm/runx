import { mkdtempSync,rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { describe,it,expect,vi } from "vitest";
import { createAdminServer } from "../src/server.ts";

describe("Admin-Web SSH keys: no private key / unauthorized runtime side effect",()=>{
  it("uses existing injected runtime with role/CSRF and immutable environment-provided keys",async()=>{
    const dir=mkdtempSync(join(tmpdir(),"runx-ssh-json-"));
    type Key={name:string;publicKey:string;source:"manual"|"env";isDefault:boolean};
    const keyValue="ssh-ed25519 "+("A".repeat(44))+" test@example";
    let keys:Key[]=[{name:"env-key",source:"env",publicKey:keyValue,isDefault:true}];
    const add=vi.fn(async(name:string,publicKey:string)=>{
      keys.push({name,publicKey,source:"manual",isDefault:false});
    });
    const remove=vi.fn(async(name:string)=>{keys=keys.filter(k=>k.name!==name);});
    const setDefault=vi.fn(async(name:string|null)=>{
      keys=keys.map(k=>({...k,isDefault:k.name===name}));
    });
    const {app,store}=createAdminServer({
      dbPath:join(dir,"a.sqlite"),bootstrapPassword:"test-password",enableAdminWebJsonRoutes:true,effectiveTenant:"default",
    },{sshKeys:{list:()=>keys,add,remove,setDefault,
      resolvePublicKey:()=>undefined}});
    try {
      await app.ready();
      const anon=await app.inject({method:"GET",url:"/api/v2/admin/ssh-keys"});
      expect(anon.statusCode).toBe(401);
      const login=await app.inject({method:"POST",url:"/api/v2/admin/login",
        headers:{origin:"http://localhost:80"},payload:{username:"admin",password:"test-password"}});
      expect(login.statusCode).toBe(200);
      const cookie=String(login.headers["set-cookie"]).split(";")[0]!;
      const boot=await app.inject({method:"GET",url:"/api/v2/admin/bootstrap",headers:{cookie}});
      const csrf=boot.json().csrfToken as string;
      const initial=await app.inject({method:"GET",url:"/api/v2/admin/ssh-keys",headers:{cookie}});
      expect(initial.statusCode).toBe(200);
      expect(initial.json()).toMatchObject({ok:true,keys:[{name:"env-key",source:"env",isDefault:true}]});
      expect(initial.body).not.toContain("PRIVATE KEY");
      const bearer=store.createApiToken("ssh-bearer","admin","default").token;
      const bearerWrite=await app.inject({method:"POST",url:"/api/v2/admin/ssh-keys",
        headers:{authorization:"Bearer "+bearer},
        payload:{revision:"ssh-key-json-v1",name:"bearer-key",publicKey:keyValue,makeDefault:false}});
      expect(bearerWrite.statusCode).toBe(403);
      expect(bearerWrite.json().error.code).toBe("session_required");
      expect(add).not.toHaveBeenCalled();
      const noCsrf=await app.inject({method:"POST",url:"/api/v2/admin/ssh-keys",
        headers:{cookie},payload:{revision:"ssh-key-json-v1",name:"test-key",
          publicKey:keyValue,makeDefault:false}});
      expect(noCsrf.statusCode).toBe(403);
      const forged=await app.inject({method:"POST",url:"/api/v2/admin/ssh-keys",
        headers:{cookie},payload:{_csrf:csrf,revision:"ssh-key-json-v1",name:"test-key",
          publicKey:keyValue,makeDefault:false,tenant:"other"}});
      expect(forged.statusCode).toBe(422);
      expect(add).not.toHaveBeenCalled();
      const badKey=await app.inject({method:"POST",url:"/api/v2/admin/ssh-keys",
        headers:{cookie},payload:{_csrf:csrf,revision:"ssh-key-json-v1",name:"test-key",
          publicKey:"-----BEGIN PRIVATE KEY-----",makeDefault:false}});
      expect(badKey.statusCode).toBe(422);
      const accepted=await app.inject({method:"POST",url:"/api/v2/admin/ssh-keys",
        headers:{cookie},payload:{_csrf:csrf,revision:"ssh-key-json-v1",name:"test-key",
          publicKey:keyValue,makeDefault:true}});
      expect(accepted.statusCode).toBe(201);
      expect(add).toHaveBeenCalledTimes(1);
      expect(setDefault).toHaveBeenCalledWith("test-key");
      const envDenied=await app.inject({method:"POST",url:"/api/v2/admin/ssh-keys/delete",
        headers:{cookie},payload:{_csrf:csrf,name:"env-key"}});
      expect(envDenied.statusCode).toBe(409);
      expect(remove).not.toHaveBeenCalled();
      const deleted=await app.inject({method:"POST",url:"/api/v2/admin/ssh-keys/delete",
        headers:{cookie},payload:{_csrf:csrf,name:"test-key"}});
      expect(deleted.statusCode).toBe(200);
      expect(remove).toHaveBeenCalledTimes(1);
    }finally{store.close();await app.close();rmSync(dir,{recursive:true,force:true});}
  });
  it("does not expose or mutate global SSH keys outside the effective tenant",async()=>{
    const dir=mkdtempSync(join(tmpdir(),"runx-ssh-tenant-"));
    const list=vi.fn(()=>[]),add=vi.fn(async()=>{}),remove=vi.fn(async()=>{}),setDefault=vi.fn(async()=>{});
    const {app,store}=createAdminServer({dbPath:join(dir,"a.sqlite"),bootstrapPassword:"test-password",
      enableAdminWebJsonRoutes:true,effectiveTenant:"other-tenant"},{
      sshKeys:{list,add,remove,setDefault,resolvePublicKey:()=>undefined},
    });
    try{
      const login=await app.inject({method:"POST",url:"/api/v2/admin/login",
        headers:{origin:"http://localhost:80"},payload:{username:"admin",password:"test-password"}});
      const cookie=String(login.headers["set-cookie"]).split(";")[0]!;
      const boot=await app.inject({method:"GET",url:"/api/v2/admin/bootstrap",headers:{cookie}});
      const csrf=boot.json().csrfToken as string;
      const read=await app.inject({method:"GET",url:"/api/v2/admin/ssh-keys",headers:{cookie}});
      expect(read.statusCode).toBe(503);
      const write=await app.inject({method:"POST",url:"/api/v2/admin/ssh-keys",headers:{cookie},
        payload:{_csrf:csrf,revision:"ssh-key-json-v1",name:"ops",publicKey:"ssh-ed25519 "+"A".repeat(44),makeDefault:false}});
      expect(write.statusCode).toBe(503);
      expect(list).not.toHaveBeenCalled();expect(add).not.toHaveBeenCalled();
      expect(remove).not.toHaveBeenCalled();expect(setDefault).not.toHaveBeenCalled();
    }finally{store.close();await app.close();rmSync(dir,{recursive:true,force:true});}
  });

});
