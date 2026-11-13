/** JSON-only image registration/listing for standalone Admin-Web.
 * Does not import SSR pages or create cloud instances.
 */
import type { AdminRouteRegistrar } from "../server-context.ts";

const IMAGE_REVISION="image-register-json-v1";
const PROVIDER_NAME=/^[a-z][a-z0-9_-]{0,63}$/;
const REGION=/^[a-zA-Z0-9_-]{1,96}$/;
const IMAGE_ID=/^[a-zA-Z0-9_.:/-]{1,192}$/;

export const registerAdminWebImageRoutes: AdminRouteRegistrar=(app,ctx)=>{
  const {requireJsonRole,tenantFilter,runtime,audit}=ctx;
  const noCache=(reply:{header(name:string,value:string):unknown})=>{
    reply.header("cache-control","no-store");
    reply.header("vary","Cookie, Authorization");
    reply.header("x-content-type-options","nosniff");
  };
  const providers=()=>[...new Map((runtime.providers??[])
    .filter(p=>PROVIDER_NAME.test(p.name))
    .map(p=>[p.name,{name:p.name,real:p.real}] as const)).values()];

  app.get("/api/v2/admin/images",async(req,reply)=>{
    noCache(reply);
    const auth=requireJsonRole("viewer")(req,reply);
    if(!auth)return reply;
    if(!ctx.config.effectiveTenant || ctx.config.effectiveTenant !== tenantFilter(auth))
      return reply.status(503).send({ok:false,error:{code:"deployment_tenant_unverified"}});
    if(Object.keys((req.query??{}) as Record<string,unknown>).length)
      return reply.status(400).send({ok:false,error:{code:"invalid_query"}});
    if(!runtime.nodeImages)
      return reply.status(503).send({ok:false,error:{code:"image_runtime_unavailable"}});
    try {
      const revisions=runtime.nodeImages.revisions();
      const builds=runtime.nodeImages.builds().map(build=>({
        id:build.id,provider:build.provider,region:build.region,name:build.name,
        state:build.state,image_id:build.image_id,
        error:build.error===null?null:"详细错误已隐藏；请通过受控运维流程排查。",
      }));
      const activeRevisionId=runtime.nodeImages.activeRevisionId();
      return reply.send({
        ok:true,tenant:tenantFilter(auth),revisions,builds,activeRevisionId,
        providers:providers(),observedAt:new Date().toISOString(),
        schema:{revision:IMAGE_REVISION,fields:[
          {name:"provider",label:"已配置云厂商",kind:"select",required:true,
            options:providers().map(p=>({value:p.name,label:p.real?`${p.name}（真实云）`:`${p.name}（模拟）`}))},
          {name:"region",label:"区域",kind:"text",required:true},
          {name:"image_id",label:"已有云镜像 ID",kind:"text",required:true},
        ]},
      });
    }catch{
      return reply.status(503).send({ok:false,error:{code:"image_runtime_unavailable"}});
    }
  });

  app.post("/api/v2/admin/images/register",async(req,reply)=>{
    noCache(reply);
    const auth=requireJsonRole("admin")(req,reply);
    if(!auth)return reply;
    if(auth.via!=="session")return reply.status(403).send({ok:false,error:{code:"session_required"}});
    if(!ctx.config.effectiveTenant || ctx.config.effectiveTenant !== tenantFilter(auth))
      return reply.status(503).send({ok:false,error:{code:"deployment_tenant_unverified"}});
    if(!runtime.nodeImages)
      return reply.status(503).send({ok:false,error:{code:"image_runtime_unavailable"}});
    const body=(req.body??{}) as Record<string,unknown>;
    if(Object.keys(body).some(k=>!["_csrf","revision","provider","region","image_id"].includes(k)) ||
       body.revision!==IMAGE_REVISION ||
       typeof body.provider!=="string" ||
       typeof body.region!=="string" ||
       typeof body.image_id!=="string" ||
       !REGION.test(body.region) || !IMAGE_ID.test(body.image_id) ||
       !providers().some(p=>p.name===body.provider)) {
      return reply.status(422).send({ok:false,error:{code:"invalid_image_registration"}});
    }
    try {
      const revision=await runtime.nodeImages.register({
        provider:body.provider,region:body.region,image_id:body.image_id,
      });
      audit(auth,"image.register",body.image_id,"Admin-Web 登记既有云镜像");
      return reply.status(201).send({
        ok:true,revisionId:revision.revision_id,
      });
    }catch {
      return reply.status(503).send({ok:false,error:{code:"image_register_unconfirmed"}});
    }
  });
};
