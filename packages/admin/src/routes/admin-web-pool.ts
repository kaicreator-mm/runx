/** Fixed-pool Admin-Web JSON facade. CP still owns the actual inventory
 * and registration. No new node authority and no local Agent side effects.
 */
import type { AdminRouteRegistrar } from "../server-context.ts";

const NODE_ID=/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/;
const ARCH=/^[a-zA-Z0-9_-]{1,32}$/;
const REGION=/^[a-zA-Z0-9_-]{1,96}$/;
const REVISION="pool-register-json-v1";
export interface PoolNodeRow {
  id:string;status:string;cpuTotal:number;cpuAllocated:number;
  memoryGiB:number;memoryAllocatedGiB:number;arch:string|null;
  region:string|null;lastHeartbeat:string|null;
}
type PoolNodesResult={ok:true;nodes:PoolNodeRow[]}|
  {ok:false;code:"invalid_pool_response"};

export function projectPoolNodes(raw:unknown):PoolNodesResult {
  if(!raw||typeof raw!=="object"||Array.isArray(raw))return {ok:false,code:"invalid_pool_response"};
  const source=raw as Record<string,unknown>;
  if(!Array.isArray(source.nodes))return {ok:false,code:"invalid_pool_response"};
  const nodes:PoolNodeRow[]=[];
  for(const value of source.nodes){
    if(!value||typeof value!=="object"||Array.isArray(value))
      return {ok:false,code:"invalid_pool_response"};
    const n=value as Record<string,unknown>;
    if(typeof n.node_id!=="string"||!NODE_ID.test(n.node_id)||
       typeof n.status!=="string"||!n.status||
       typeof n.cpu_total!=="number"||!Number.isSafeInteger(n.cpu_total)||n.cpu_total<0||
       typeof n.cpu_allocated!=="number"||!Number.isSafeInteger(n.cpu_allocated)||n.cpu_allocated<0||
       typeof n.memory_gib_total!=="number"||!Number.isFinite(n.memory_gib_total)||n.memory_gib_total<0||
       typeof n.memory_gib_allocated!=="number"||!Number.isFinite(n.memory_gib_allocated)||n.memory_gib_allocated<0||
       (n.arch!=null&&typeof n.arch!=="string")||
       (n.region!=null&&typeof n.region!=="string")||
       (n.last_heartbeat!=null&&typeof n.last_heartbeat!=="string"))
      return {ok:false,code:"invalid_pool_response"};
    nodes.push({
      id:n.node_id,status:n.status,cpuTotal:n.cpu_total,cpuAllocated:n.cpu_allocated,
      memoryGiB:n.memory_gib_total,memoryAllocatedGiB:n.memory_gib_allocated,
      arch:typeof n.arch==="string"?n.arch:null,
      region:typeof n.region==="string"?n.region:null,
      lastHeartbeat:typeof n.last_heartbeat==="string"?n.last_heartbeat:null,
    });
  }
  return {ok:true,nodes};
}

export const registerAdminWebPoolRoutes:AdminRouteRegistrar=(app,ctx)=>{
  const {requireJsonRole,tenantFilter,config,cp,audit}=ctx;
  const headers=(reply:{header(name:string,value:string):unknown})=>{
    reply.header("cache-control","no-store");
    reply.header("vary","Cookie, Authorization");
    reply.header("x-content-type-options","nosniff");
  };
  // The fixed-pool CP feed lacks a per-node tenant field. Only expose it for
  // the server's explicit, single effective deployment tenant (never a
  // caller-supplied tenant). An unconfigured deployment is unavailable.
  const deploymentAllowed=(tenant:string)=>Boolean(config.effectiveTenant)&&config.effectiveTenant===tenant;
  app.get("/api/v2/admin/pool",async(req,reply)=>{
    headers(reply);
    const auth=requireJsonRole("viewer")(req,reply);if(!auth)return reply;
    if(Object.keys((req.query??{}) as Record<string,unknown>).length)
      return reply.status(400).send({ok:false,error:{code:"invalid_query"}});
    if(!deploymentAllowed(tenantFilter(auth)))
      return reply.status(503).send({ok:false,error:{code:"deployment_tenant_unverified"}});
    try{
      const result=projectPoolNodes(await cp.listPoolNodes());
      if(!result.ok)return reply.status(503).send({ok:false,error:{code:result.code}});
      return reply.send({ok:true,nodes:result.nodes,observedAt:new Date().toISOString(),
        schema:{revision:REVISION,fields:[
          {name:"nodeId",label:"已有机器节点 ID",kind:"text",required:true},
          {name:"cpu",label:"CPU 核数",kind:"integer",required:true},
          {name:"memoryGiB",label:"内存 GiB",kind:"text",required:true},
          {name:"arch",label:"CPU 架构",kind:"text"},
          {name:"region",label:"区域（可选）",kind:"text"},
        ]},
      });
    }catch{return reply.status(503).send({ok:false,error:{code:"control_plane_unavailable"}});}
  });
  app.post("/api/v2/admin/pool/register",async(req,reply)=>{
    headers(reply);
    const auth=requireJsonRole("operator")(req,reply);if(!auth)return reply;
    if(auth.via!=="session")return reply.status(403).send({ok:false,error:{code:"session_required"}});
    if(!deploymentAllowed(tenantFilter(auth)))
      return reply.status(503).send({ok:false,error:{code:"deployment_tenant_unverified"}});
    const raw=(req.body??{}) as Record<string,unknown>;
    if(Object.keys(raw).some(k=>!["_csrf","revision","nodeId","cpu","memoryGiB","arch","region"].includes(k))||
       raw.revision!==REVISION||typeof raw.nodeId!=="string"||!NODE_ID.test(raw.nodeId)||
       typeof raw.cpu!=="string"||!/^[1-9][0-9]{0,3}$/.test(raw.cpu)||
       typeof raw.memoryGiB!=="string"||!/^[0-9]{1,4}(?:\.[0-9]{1,2})?$/.test(raw.memoryGiB)||
       typeof raw.arch!=="string"||typeof raw.region!=="string")
      return reply.status(422).send({ok:false,error:{code:"invalid_pool_registration"}});
    const cpu=Number(raw.cpu),memory=Number(raw.memoryGiB);
    const arch=raw.arch.trim()||"x86_64",region=raw.region.trim();
    if(cpu>512||memory<0.5||memory>4096||!ARCH.test(arch)||
       (region!==""&&!REGION.test(region)))
      return reply.status(422).send({ok:false,error:{code:"invalid_pool_registration"}});
    try{
      await cp.registerPoolNode({
        node_id:raw.nodeId,name:raw.nodeId,arch,
        cpu_total:cpu,memory_gib_total:memory,region:region||null,
      });
      audit(auth,"pool.register",raw.nodeId,"Admin-Web 登记节点信息（不代表 Agent 在线）");
      return reply.status(202).send({ok:true,code:"registration_accepted",online:"unknown"});
    }catch{return reply.status(503).send({ok:false,error:{code:"pool_registration_unconfirmed"}});}
  });
};
