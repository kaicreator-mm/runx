/** JSON-only identity parity, session+RBAC+CSRF+tenant pinned, no SSR. */
import type { AdminRouteRegistrar } from "../server-context.ts";
const validName=(s:string)=>/^[A-Za-z0-9_.-]{3,64}$/.test(s);
const extract=(x:unknown,allow:readonly string[]):Record<string,unknown>|null=>{
  if(!x||typeof x!=="object"||Array.isArray(x))return null;
  const b=x as Record<string,unknown>;
  return Object.keys(b).every(k=>allow.includes(k))?b:null;
};
export const registerAdminWebIdentityRoutes:AdminRouteRegistrar=(app,ctx)=>{
  const {requireJsonRole,tenantFilter,store,audit}=ctx;
  const setup=(reply:{header(k:string,v:string):unknown})=>{
    reply.header("cache-control","no-store");
    reply.header("vary","Cookie, Authorization");
    reply.header("x-content-type-options","nosniff");
  };
  const err=(code:string)=>({ok:false,error:{code}});
  app.get("/api/v2/admin/identity/forms",async(req,reply)=>{
    setup(reply);
    const a=requireJsonRole("viewer")(req,reply);
    if(!a)return reply;
    if(a.via!=="session")return reply.status(403).send(err("session_required"));
    return reply.send({ok:true,
      account:{revision:"account-password-json-v1",fields:[
        {name:"oldPassword",kind:"password",label:"当前密码",required:true},
        {name:"newPassword",kind:"password",label:"新密码（至少 8 位）",required:true},
      ]},
      ...(a.user.role==="admin"?{reset:{revision:"user-password-json-v1",fields:[
        {name:"password",kind:"password",label:"新密码（至少 8 位）",required:true},
      ]}}:{}),
    });
  });
  app.post("/api/v2/admin/users/:name/status",async(req,reply)=>{
    setup(reply);
    const a=requireJsonRole("admin")(req,reply);
    if(!a)return reply;
    if(a.via!=="session")return reply.status(403).send(err("session_required"));
    const b=extract(req.body,["_csrf","revision","disabled","expectedDisabled"]);
    if(!b||b.revision!=="user-status-json-v1"||typeof b.disabled!=="boolean"||
      typeof b.expectedDisabled!=="boolean")return reply.status(400).send(err("invalid_user_status"));
    const name=(req.params as {name:string}).name;
    if(!validName(name))return reply.status(404).send(err("not_found"));
    const target=store.findUser(name);
    if(!target||target.tenant!==tenantFilter(a))return reply.status(404).send(err("not_found"));
    if(name===a.user.username)return reply.status(403).send(err("self_status_forbidden"));
    if(Boolean(target.disabled)!==b.expectedDisabled)return reply.status(409).send(err("stale_user_state"));
    if(Boolean(target.disabled)===b.disabled)return reply.status(409).send(err("unchanged_user_state"));
    store.setUserDisabled(name,b.disabled);
    audit(a,b.disabled?"user.disable":"user.enable",name,"Admin-Web 用户状态变更");
    return reply.send({ok:true,disabled:b.disabled});
  });
  app.post("/api/v2/admin/users/:name/password",async(req,reply)=>{
    setup(reply);
    const a=requireJsonRole("admin")(req,reply);
    if(!a)return reply;
    if(a.via!=="session")return reply.status(403).send(err("session_required"));
    const b=extract(req.body,["_csrf","revision","password"]);
    if(!b||b.revision!=="user-password-json-v1"||typeof b.password!=="string"||
      b.password.length<8||b.password.length>1024)return reply.status(400).send(err("invalid_password_form"));
    const name=(req.params as {name:string}).name;
    if(!validName(name))return reply.status(404).send(err("not_found"));
    const target=store.findUser(name);
    if(!target||target.tenant!==tenantFilter(a))return reply.status(404).send(err("not_found"));
    if(name===a.user.username)return reply.status(403).send(err("use_account_password"));
    store.setPassword(name,b.password);
    audit(a,"user.password",name,"Admin-Web 管理员重置密码；目标会话失效");
    return reply.send({ok:true,reauthRequired:true});
  });
  app.post("/api/v2/admin/account/password",async(req,reply)=>{
    setup(reply);
    const a=requireJsonRole("viewer")(req,reply);
    if(!a)return reply;
    if(a.via!=="session")return reply.status(403).send(err("session_required"));
    const b=extract(req.body,["_csrf","revision","oldPassword","newPassword"]);
    if(!b||b.revision!=="account-password-json-v1"||typeof b.oldPassword!=="string"||
      typeof b.newPassword!=="string"||b.newPassword.length<8||b.newPassword.length>1024)
      return reply.status(400).send(err("invalid_account_password"));
    if(!store.authenticate(a.user.username,b.oldPassword))
      return reply.status(403).send(err("invalid_current_password"));
    store.setPassword(a.user.username,b.newPassword);
    audit(a,"account.password",a.user.username,"Admin-Web 自助密码变更；会话失效");
    return reply.send({ok:true,reauthRequired:true});
  });
};
