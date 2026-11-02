/**
 * Admin-Web CI configuration and scaler controls. JSON only; backend owns
 * credentials, RBAC, audit, runtime and authorization.
 */
import type { AdminRouteRegistrar } from "../server-context.ts";
import { WoodpeckerSettingsSchema } from "../server-context.ts";

const FORM_REVISION = "woodpecker-connection-json-v1";
const allowedFields = new Set([
  "_csrf","revision","serverUrl","agentServerUrl","agentImage",
  "apiToken","preProvisionedTokens",
]);
type Settings = ReturnType<typeof WoodpeckerSettingsSchema.parse>;
function parseStored(raw: string | null):
  | { kind: "missing" }
  | { kind: "invalid" }
  | { kind: "ready"; settings: Settings } {
  if (raw === null) return {kind:"missing"};
  try {
    const parsed=WoodpeckerSettingsSchema.safeParse(JSON.parse(raw));
    return parsed.success?{kind:"ready",settings:parsed.data}:{kind:"invalid"};
  }catch{return {kind:"invalid"};}
}

export const registerAdminWebCiRoutes:AdminRouteRegistrar=(app,ctx)=>{
  const {requireJsonRole,store,runtime,audit}=ctx;
  const headers=(reply:{header(n:string,v:string):unknown})=>{
    reply.header("cache-control","no-store");
    reply.header("vary","Cookie, Authorization");
    reply.header("x-content-type-options","nosniff");
  };
  app.get("/api/v2/admin/woodpecker/settings",async(req,reply)=>{
    headers(reply);
    const auth=requireJsonRole("viewer")(req,reply);
    if(!auth)return reply;
    if(!ctx.config.effectiveTenant || ctx.config.effectiveTenant !== ctx.tenantFilter(auth))
      return reply.status(503).send({ok:false,error:{code:"deployment_tenant_unverified"}});
    if(Object.keys((req.query??{}) as Record<string,unknown>).length)
      return reply.status(400).send({ok:false,error:{code:"invalid_query"}});
    const parsed=parseStored(store.getSetting("woodpecker"));
    if(parsed.kind==="invalid")
      return reply.status(503).send({ok:false,error:{code:"stored_configuration_invalid"}});
    const settings=parsed.kind==="ready"?parsed.settings:null;
    return reply.send({
      ok:true,configured:settings!==null,
      values:{
        serverUrl:settings?.serverUrl??"",
        agentServerUrl:settings?.agentServerUrl??"",
        agentImage:settings?.agentImage??"",
        apiTokenConfigured:Boolean(settings?.apiToken),
        preProvisionedTokensConfigured:Boolean(settings?.preProvisionedTokens.length),
      },
      schema:{revision:FORM_REVISION,fields:[
        {name:"serverUrl",label:"Woodpecker API 地址",kind:"text",required:true},
        {name:"agentServerUrl",label:"Agent 使用的服务地址",kind:"text"},
        {name:"agentImage",label:"Digest 锁定的 Agent 镜像",kind:"text"},
        {name:"apiToken",label:"管理 API Token（留空保留）",kind:"password"},
        {name:"preProvisionedTokens",label:"预分配 Agent Tokens（一行一个；留空保留）",kind:"textarea"},
      ]},
    });
  });

  app.post("/api/v2/admin/woodpecker/settings",async(req,reply)=>{
    headers(reply);
    const auth=requireJsonRole("admin")(req,reply);
    if(!auth)return reply;
    if(auth.via!=="session")return reply.status(403).send({ok:false,error:{code:"session_required"}});
    if(!ctx.config.effectiveTenant || ctx.config.effectiveTenant !== ctx.tenantFilter(auth))
      return reply.status(503).send({ok:false,error:{code:"deployment_tenant_unverified"}});
    const body=(req.body??{}) as Record<string,unknown>;
    if(Object.keys(body).some(k=>!allowedFields.has(k))||
      body.revision!==FORM_REVISION||
      !["serverUrl","agentServerUrl","agentImage","apiToken","preProvisionedTokens"]
        .every(k=>typeof body[k]==="string"&&(body[k] as string).length<16384)) {
      return reply.status(400).send({ok:false,error:{code:"invalid_form"}});
    }
    const prior=parseStored(store.getSetting("woodpecker"));
    if(prior.kind==="invalid")
      return reply.status(409).send({ok:false,error:{code:"stored_configuration_invalid"}});
    const old=prior.kind==="ready"?prior.settings:null;
    const text=(key:string)=>(body[key] as string).trim();
    const serverUrl=text("serverUrl");
    // Do not allow credentials, fragments or executable schemes in backend endpoint settings.
    let endpoint:URL;
    try {endpoint=new URL(serverUrl);}catch {
      return reply.status(422).send({ok:false,error:{code:"invalid_server_url"}});
    }
    if(!["http:","https:"].includes(endpoint.protocol)||!endpoint.hostname||
      endpoint.username||endpoint.password||endpoint.hash||endpoint.search||
      serverUrl.length>2048) {
      return reply.status(422).send({ok:false,error:{code:"invalid_server_url"}});
    }
    const rawTokens=text("preProvisionedTokens");
    const tokens=rawTokens
      ? rawTokens.split(/\r?\n/).map(t=>t.trim()).filter(Boolean)
      : old?.preProvisionedTokens??[];
    if(tokens.length>128||tokens.some(t=>t.length>1024))
      return reply.status(422).send({ok:false,error:{code:"invalid_agent_tokens"}});
    const parsed=WoodpeckerSettingsSchema.safeParse({
      serverUrl,
      agentServerUrl:text("agentServerUrl"),
      agentImage:text("agentImage"),
      apiToken:text("apiToken")||old?.apiToken||"",
      preProvisionedTokens:tokens,
    });
    if(!parsed.success)
      return reply.status(422).send({ok:false,error:{code:"invalid_ci_settings"}});
    store.setSetting("woodpecker",JSON.stringify(parsed.data));
    audit(auth,"woodpecker.settings",serverUrl,"Admin-Web 保存 CI 配置（机密不回显）");
    return reply.send({ok:true,configured:true,
      apiTokenConfigured:Boolean(parsed.data.apiToken),
      preProvisionedTokensConfigured:Boolean(parsed.data.preProvisionedTokens.length)});
  });

  // Kept as separate routes to avoid any user-controlled operation name.
  app.post("/api/v2/admin/woodpecker/scaler/start",async(req,reply)=>{
    headers(reply);
    const auth=requireJsonRole("admin")(req,reply);
    if(!auth)return reply;
    if(auth.via!=="session")return reply.status(403).send({ok:false,error:{code:"session_required"}});
    if(!ctx.config.effectiveTenant || ctx.config.effectiveTenant !== ctx.tenantFilter(auth))
      return reply.status(503).send({ok:false,error:{code:"deployment_tenant_unverified"}});
    if(Object.keys((req.body??{}) as Record<string,unknown>).some(k=>k!=="_csrf"))
      return reply.status(400).send({ok:false,error:{code:"invalid_form"}});
    if(!runtime.ciScaler)
      return reply.status(503).send({ok:false,error:{code:"scaler_unavailable"}});
    const parsed=parseStored(store.getSetting("woodpecker"));
    if(parsed.kind!=="ready"||!parsed.settings.apiToken||!parsed.settings.agentImage)
      return reply.status(409).send({ok:false,error:{code:"scaler_configuration_incomplete"}});
    try {
      await runtime.ciScaler.start(parsed.settings);
      audit(auth,"woodpecker.scaler.start",parsed.settings.serverUrl,"Admin-Web 启动 CI 扩缩容");
      return reply.send({ok:true});
    }catch{return reply.status(503).send({ok:false,error:{code:"scaler_start_unconfirmed"}});}
  });

  app.post("/api/v2/admin/woodpecker/scaler/stop",async(req,reply)=>{
    headers(reply);
    const auth=requireJsonRole("admin")(req,reply);
    if(!auth)return reply;
    if(auth.via!=="session")return reply.status(403).send({ok:false,error:{code:"session_required"}});
    if(!ctx.config.effectiveTenant || ctx.config.effectiveTenant !== ctx.tenantFilter(auth))
      return reply.status(503).send({ok:false,error:{code:"deployment_tenant_unverified"}});
    if(Object.keys((req.body??{}) as Record<string,unknown>).some(k=>k!=="_csrf"))
      return reply.status(400).send({ok:false,error:{code:"invalid_form"}});
    if(!runtime.ciScaler)
      return reply.status(503).send({ok:false,error:{code:"scaler_unavailable"}});
    try {
      await runtime.ciScaler.stop();
      audit(auth,"woodpecker.scaler.stop","","Admin-Web 停止 CI 扩缩容");
      return reply.send({ok:true});
    }catch{return reply.status(503).send({ok:false,error:{code:"scaler_stop_unconfirmed"}});}
  });
};
