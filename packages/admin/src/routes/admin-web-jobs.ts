/**
 * Job detail, bounded logs and cancellation for the standalone Admin-Web.
 * The existing control plane is the only job authority; every read and write
 * resolves the authenticated tenant against the actual CP job first.
 */
import type { AdminRouteRegistrar, JobLike } from "../server-context.ts";

const JOB_ID=/^[A-Za-z0-9_.:-]{1,128}$/;
const CANCELLABLE=new Set(["Queued","Placing","Acquiring","Preparing","Running","Collecting"]);
const LOG_PAGE_LIMIT=100;

type OwnedJob={id:string;state:string;createdAt:string|null;updatedAt:string|null;
  attempt:number|null;leaseId:string|null;result:{state:string|null;exitCode:number|null;message:string|null}|null};
type OwnedResult={ok:true;job:OwnedJob}|{ok:false;code:"unverified_job"|"unverified_tenant"};

function verifiedJobOwner(job: JobLike): string | null {
  const raw = job as unknown as Record<string, unknown>;
  const topTenant = raw.tenant;
  if (topTenant !== undefined && (typeof topTenant !== "string" || topTenant.length === 0)) return null;
  let specTenant: unknown;
  if (raw.spec !== undefined) {
    if (!raw.spec || typeof raw.spec !== "object" || Array.isArray(raw.spec)) return null;
    const jobSpec = (raw.spec as Record<string, unknown>).job;
    if (jobSpec !== undefined) {
      if (!jobSpec || typeof jobSpec !== "object" || Array.isArray(jobSpec)) return null;
      specTenant = (jobSpec as Record<string, unknown>).tenant;
      if (specTenant !== undefined && (typeof specTenant !== "string" || specTenant.length === 0)) return null;
    }
  }
  if (topTenant !== undefined && specTenant !== undefined && topTenant !== specTenant) return null;
  const owner = topTenant ?? specTenant;
  return typeof owner === "string" && owner.length > 0 ? owner : null;
}

export function projectOwnedJob(raw:unknown,id:string,tenant:string):OwnedResult {
  if(!JOB_ID.test(id)||!tenant||!raw||typeof raw!=="object"||Array.isArray(raw))
    return {ok:false,code:"unverified_job"};
  const wrapper=raw as Record<string,unknown>;
  if(Object.prototype.hasOwnProperty.call(wrapper,"job")&&
     (!wrapper.job||typeof wrapper.job!=="object"||Array.isArray(wrapper.job)))
    return {ok:false,code:"unverified_job"};
  const value=wrapper.job??raw;
  if(!value||typeof value!=="object"||Array.isArray(value))
    return {ok:false,code:"unverified_job"};
  const j=value as JobLike;
  const rawJob=j as unknown as Record<string,unknown>;
  const actualId=j.job_id??j.id;
  if(value!==raw){
    const outerJobId=wrapper.job_id;
    const outerId=wrapper.id;
    if((outerJobId!==undefined&&(typeof outerJobId!=="string"||!outerJobId))||
       (outerId!==undefined&&(typeof outerId!=="string"||!outerId))||
       (outerJobId!==undefined&&outerId!==undefined&&outerJobId!==outerId))
      return {ok:false,code:"unverified_job"};
    const declaredOuterId=outerJobId??outerId;
    if(declaredOuterId!==undefined&&declaredOuterId!==actualId)
      return {ok:false,code:"unverified_job"};
    if((Object.prototype.hasOwnProperty.call(wrapper,"tenant")||
        Object.prototype.hasOwnProperty.call(wrapper,"spec"))&&
       verifiedJobOwner(wrapper as JobLike)!==tenant)
      return {ok:false,code:"unverified_tenant"};
  }
  if((rawJob.job_id!==undefined&&(typeof rawJob.job_id!=="string"||!rawJob.job_id))||
     (rawJob.id!==undefined&&(typeof rawJob.id!=="string"||!rawJob.id))||
     (rawJob.job_id!==undefined&&rawJob.id!==undefined&&rawJob.job_id!==rawJob.id)||
     actualId!==id||typeof j.state!=="string"||!j.state)
    return {ok:false,code:"unverified_job"};
  if(verifiedJobOwner(j)!==tenant)
    return {ok:false,code:"unverified_tenant"};
  const res=j.result;
  if(res!==undefined&&res!==null&&(typeof res!=="object"||Array.isArray(res)))
    return {ok:false,code:"unverified_job"};
  const result=res?{
    state:typeof res.state==="string"?res.state:null,
    exitCode:typeof res.exit_code==="number"&&Number.isSafeInteger(res.exit_code)?res.exit_code:null,
    message:typeof res.message==="string"?res.message.slice(0,1024):null,
  }:null;
  return {ok:true,job:{
    id:actualId,state:j.state,
    createdAt:typeof j.created_at==="string"?j.created_at:null,
    updatedAt:typeof j.updated_at==="string"?j.updated_at:null,
    attempt:typeof j.attempt==="number"&&Number.isSafeInteger(j.attempt)?j.attempt:null,
    leaseId:typeof j.lease_id==="string"?j.lease_id:null,
    result,
  }};
}

export function projectJobLogs(raw:unknown):{ok:true;logs:{
  seq:number;stream:string;text:string;at:string|null}[];nextCursor:number|null}|{ok:false;code:"invalid_logs"} {
  const rows=Array.isArray(raw)?raw:raw&&typeof raw==="object"&&
    Array.isArray((raw as {logs?:unknown}).logs)?(raw as {logs:unknown[]}).logs:null;
  if(!rows||rows.length>LOG_PAGE_LIMIT)return {ok:false,code:"invalid_logs"};
  const logs:{seq:number;stream:string;text:string;at:string|null}[]=[];
  let last=-1;
  for(const v of rows){
    if(!v||typeof v!=="object"||Array.isArray(v))return {ok:false,code:"invalid_logs"};
    const l=v as Record<string,unknown>;
    if(typeof l.seq!=="number"||!Number.isSafeInteger(l.seq)||l.seq<0||
      l.seq<=last||typeof l.stream!=="string"||l.stream.length>48||
      typeof l.text!=="string"||l.text.length>65536||
      (l.at!==undefined&&l.at!==null&&typeof l.at!=="string"))
      return {ok:false,code:"invalid_logs"};
    last=l.seq;
    logs.push({seq:l.seq,stream:l.stream,text:l.text,at:typeof l.at==="string"?l.at:null});
  }
  return {ok:true,logs,nextCursor:logs.length===LOG_PAGE_LIMIT?last:null};
}

export const registerAdminWebJobDetailRoutes:AdminRouteRegistrar=(app,ctx)=>{
  const {requireJsonRole,tenantFilter,cp,audit}=ctx;
  const headers=(reply:{header(name:string,value:string):unknown})=>{
    reply.header("cache-control","no-store");
    reply.header("vary","Cookie, Authorization");
    reply.header("x-content-type-options","nosniff");
  };
  async function getOwned(id:string,tenant:string) {
    try{
      const value=await cp.getJob(id);
      return projectOwnedJob(value,id,tenant);
    }catch{return null;}
  }
  app.get("/api/v2/admin/jobs/:id",async(req,reply)=>{
    headers(reply);
    const auth=requireJsonRole("viewer")(req,reply);if(!auth)return reply;
    const id=(req.params as {id:string}).id;
    if(!JOB_ID.test(id)||Object.keys((req.query??{}) as Record<string,unknown>).length)
      return reply.status(400).send({ok:false,error:{code:"invalid_query"}});
    const owned=await getOwned(id,tenantFilter(auth));
    if(!owned)return reply.status(503).send({ok:false,error:{code:"control_plane_unavailable"}});
    if(!owned.ok)return reply.status(404).send({ok:false,error:{code:"not_found"}});
    return reply.send({ok:true,job:owned.job,observedAt:new Date().toISOString(),
      canCancel:CANCELLABLE.has(owned.job.state)});
  });
  app.get("/api/v2/admin/jobs/:id/logs",async(req,reply)=>{
    headers(reply);
    const auth=requireJsonRole("viewer")(req,reply);if(!auth)return reply;
    const id=(req.params as {id:string}).id;
    const query=(req.query??{}) as Record<string,unknown>;
    if(!JOB_ID.test(id)||Object.keys(query).some(k=>k!=="after_seq")||
      (query.after_seq!==undefined&&
        (typeof query.after_seq!=="string"||!/^(0|[1-9][0-9]{0,14})$/.test(query.after_seq)||
         !Number.isSafeInteger(Number(query.after_seq)))))
      return reply.status(400).send({ok:false,error:{code:"invalid_query"}});
    // A guessed foreign ID is denied BEFORE any logs are fetched.
    const owned=await getOwned(id,tenantFilter(auth));
    if(!owned)return reply.status(503).send({ok:false,error:{code:"control_plane_unavailable"}});
    if(!owned.ok)return reply.status(404).send({ok:false,error:{code:"not_found"}});
    try {
      const cursor=query.after_seq===undefined?undefined:Number(query.after_seq);
      const projected=projectJobLogs(await cp.getJobLogs(id,cursor,LOG_PAGE_LIMIT));
      if(!projected.ok)return reply.status(503).send({ok:false,error:{code:"invalid_logs"}});
      return reply.send({...projected,observedAt:new Date().toISOString()});
    }catch{return reply.status(503).send({ok:false,error:{code:"logs_unavailable"}});}
  });
  app.post("/api/v2/admin/jobs/:id/cancel",async(req,reply)=>{
    headers(reply);
    const auth=requireJsonRole("operator")(req,reply);if(!auth)return reply;
    if(auth.via!=="session")return reply.status(403).send({ok:false,error:{code:"session_required"}});
    const id=(req.params as {id:string}).id;
    const body=(req.body??{}) as Record<string,unknown>;
    if(!JOB_ID.test(id)||Object.keys(body).some(k=>k!=="_csrf"&&k!=="expectedState")||
      typeof body.expectedState!=="string"||body.expectedState.length>64)
      return reply.status(400).send({ok:false,error:{code:"invalid_cancel_request"}});
    const owned=await getOwned(id,tenantFilter(auth));
    if(!owned)return reply.status(503).send({ok:false,error:{code:"control_plane_unavailable"}});
    if(!owned.ok)return reply.status(404).send({ok:false,error:{code:"not_found"}});
    if(!CANCELLABLE.has(owned.job.state)||body.expectedState!==owned.job.state)
      return reply.status(409).send({ok:false,error:{code:"stale_job_state"}});
    try{
      await cp.cancelJob(id);
      audit(auth,"job.cancel",id,"Admin-Web 提交取消请求（须重新读取最终任务状态）");
      return reply.status(202).send({ok:true,accepted:true,code:"cancellation_requested"});
    }catch{return reply.status(503).send({ok:false,error:{code:"cancel_unconfirmed"}});}
  });
};
