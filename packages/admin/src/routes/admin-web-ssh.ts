/** Admin-Web SSH public-key management over the existing injected runtime.
 * Browser never receives a private key, filesystem path or host action.
 */
import type { AdminRouteRegistrar } from "../server-context.ts";

const NAME=/^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;
function acceptedPublicKey(value:string):boolean {
  const key=value.trim();
  return key.length<=8192 &&
    /^(?:ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp(?:256|384|521)) [A-Za-z0-9+/=]{32,}(?: [^\r\n]*)?$/.test(key);
}
export const registerAdminWebSshRoutes:AdminRouteRegistrar=(app,ctx)=>{
  const {requireJsonRole,runtime,audit}=ctx;
  const mask=(reply:{header(n:string,v:string):unknown})=>{
    reply.header("cache-control","no-store");
    reply.header("vary","Cookie, Authorization");
    reply.header("x-content-type-options","nosniff");
  };
  app.get("/api/v2/admin/ssh-keys",async(req,reply)=>{
    mask(reply);
    const auth=requireJsonRole("viewer")(req,reply);
    if(!auth)return reply;
    if(!ctx.config.effectiveTenant || ctx.config.effectiveTenant !== ctx.tenantFilter(auth))
      return reply.status(503).send({ok:false,error:{code:"deployment_tenant_unverified"}});
    if(Object.keys((req.query??{}) as Record<string,unknown>).length)
      return reply.status(400).send({ok:false,error:{code:"invalid_query"}});
    if(!runtime.sshKeys)
      return reply.status(503).send({ok:false,error:{code:"ssh_keys_unavailable"}});
    try{
      const keys=runtime.sshKeys.list().map(k=>({
        name:k.name,source:k.source,isDefault:k.isDefault,
        publicKeyPreview:k.publicKey.slice(0,65),
      }));
      return reply.send({ok:true,keys,
        schema:{revision:"ssh-key-json-v1",fields:[
          {name:"name",label:"公钥名称",kind:"text",required:true},
          {name:"publicKey",label:"SSH 公钥（单行）",kind:"text",required:true},
          {name:"makeDefault",label:"设为默认",kind:"checkbox"},
        ]},
      });
    }catch{return reply.status(503).send({ok:false,error:{code:"ssh_keys_unavailable"}});}
  });

  app.post("/api/v2/admin/ssh-keys",async(req,reply)=>{
    mask(reply);
    const auth=requireJsonRole("admin")(req,reply);
    if(!auth)return reply;
    if(auth.via!=="session")return reply.status(403).send({ok:false,error:{code:"session_required"}});
    if(!ctx.config.effectiveTenant || ctx.config.effectiveTenant !== ctx.tenantFilter(auth))
      return reply.status(503).send({ok:false,error:{code:"deployment_tenant_unverified"}});
    if(!runtime.sshKeys)
      return reply.status(503).send({ok:false,error:{code:"ssh_keys_unavailable"}});
    const body=(req.body??{}) as Record<string,unknown>;
    if(Object.keys(body).some(k=>!["_csrf","revision","name","publicKey","makeDefault"].includes(k))||
      body.revision!=="ssh-key-json-v1"||
      typeof body.name!=="string"||!NAME.test(body.name)||
      typeof body.publicKey!=="string"||!acceptedPublicKey(body.publicKey)||
      typeof body.makeDefault!=="boolean") {
      return reply.status(422).send({ok:false,error:{code:"invalid_ssh_public_key"}});
    }
    if(runtime.sshKeys.list().some(k=>k.name===body.name))
      return reply.status(409).send({ok:false,error:{code:"already_exists"}});
    try {
      await runtime.sshKeys.add(body.name,body.publicKey.trim());
      if(body.makeDefault)await runtime.sshKeys.setDefault(body.name);
      audit(auth,"sshkey.add",body.name,body.makeDefault?"添加并设为默认公钥":"添加公钥");
      return reply.status(201).send({ok:true});
    }catch{return reply.status(503).send({ok:false,error:{code:"ssh_key_change_unconfirmed"}});}
  });

  app.post("/api/v2/admin/ssh-keys/default",async(req,reply)=>{
    mask(reply);
    const auth=requireJsonRole("admin")(req,reply);
    if(!auth)return reply;
    if(auth.via!=="session")return reply.status(403).send({ok:false,error:{code:"session_required"}});
    if(!ctx.config.effectiveTenant || ctx.config.effectiveTenant !== ctx.tenantFilter(auth))
      return reply.status(503).send({ok:false,error:{code:"deployment_tenant_unverified"}});
    if(!runtime.sshKeys)
      return reply.status(503).send({ok:false,error:{code:"ssh_keys_unavailable"}});
    const body=(req.body??{}) as Record<string,unknown>;
    if(Object.keys(body).some(k=>!["_csrf","name"].includes(k))||
      typeof body.name!=="string"||!NAME.test(body.name))
      return reply.status(422).send({ok:false,error:{code:"invalid_ssh_key_name"}});
    if(!runtime.sshKeys.list().some(k=>k.name===body.name))
      return reply.status(404).send({ok:false,error:{code:"not_found"}});
    try {
      await runtime.sshKeys.setDefault(body.name);
      audit(auth,"sshkey.default",body.name,"Admin-Web 切换默认公钥");
      return reply.send({ok:true});
    }catch{return reply.status(503).send({ok:false,error:{code:"ssh_key_change_unconfirmed"}});}
  });

  app.post("/api/v2/admin/ssh-keys/delete",async(req,reply)=>{
    mask(reply);
    const auth=requireJsonRole("admin")(req,reply);
    if(!auth)return reply;
    if(auth.via!=="session")return reply.status(403).send({ok:false,error:{code:"session_required"}});
    if(!ctx.config.effectiveTenant || ctx.config.effectiveTenant !== ctx.tenantFilter(auth))
      return reply.status(503).send({ok:false,error:{code:"deployment_tenant_unverified"}});
    if(!runtime.sshKeys)
      return reply.status(503).send({ok:false,error:{code:"ssh_keys_unavailable"}});
    const body=(req.body??{}) as Record<string,unknown>;
    if(Object.keys(body).some(k=>!["_csrf","name"].includes(k))||
      typeof body.name!=="string"||!NAME.test(body.name))
      return reply.status(422).send({ok:false,error:{code:"invalid_ssh_key_name"}});
    const key=runtime.sshKeys.list().find(k=>k.name===body.name);
    if(!key)return reply.status(404).send({ok:false,error:{code:"not_found"}});
    if(key.source==="env")
      return reply.status(409).send({ok:false,error:{code:"environment_key_is_readonly"}});
    try{
      await runtime.sshKeys.remove(body.name);
      audit(auth,"sshkey.delete",body.name,"Admin-Web 删除手工公钥");
      return reply.send({ok:true});
    }catch{return reply.status(503).send({ok:false,error:{code:"ssh_key_change_unconfirmed"}});}
  });
};
