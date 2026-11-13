/**
 * V01 two-cycle evidence consistency check. OFFLINE ONLY.
 * A green structural result is NEVER cloud/CI E3 attestation.
 */
import {createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';

const stages=[
  'pending_observed','elastic_created','agent_matched',
  'private_sha_clone_verified','private_registry_verified',
  'idle_release_requested','agent_absence_observed',
  'provider_absence_observed','cost_attributed'
];
const sha=/^[0-9a-f]{40}$/;
const digest=/^[0-9a-f]{64}$/;
const reject=code=>{throw Error('V01_EVIDENCE_REJECTED:'+code);};
function shape(x, fields, where){
  if(x===null||typeof x!=='object'||Array.isArray(x))reject(where+':object');
  for(const field of fields)if(!Object.hasOwn(x,field))reject(where+':missing_'+field);
  for(const field of Object.keys(x))if(!fields.includes(field))reject(where+':unexpected_'+field);
}
function str(x,code){
  if(typeof x!=='string'||x.trim()!==x||x.length<2||x.length>500||
     /^(tbd|todo|unknown|none|placeholder|changeme)$/i.test(x))reject(code);
}
function proof(x,code){
  shape(x,['ref','sha256'],code);
  str(x.ref,code+':ref');
  if(!/^(ci:|local:|github:)/.test(x.ref)||/[\r\n]/.test(x.ref))reject(code+':ref_scheme');
  if(!digest.test(x.sha256))reject(code+':hash');
}
function time(x,code){
  if(typeof x!=='string'||!/^\d{4}-\d\d-\d\dT/.test(x)||!Number.isFinite(Date.parse(x)))reject(code+':time');
  return Date.parse(x);
}
const integer=(x,code,min=0)=>{
  if(!Number.isSafeInteger(x)||x<min)reject(code);
};
export const sha256=bytes=>createHash('sha256').update(bytes).digest('hex');
export function checkPlan(p){
  const fields=['schema','version_sha','provider','account_ref','region','zone','vpc_id',
    'private_subnet_id','security_group_id','worker_image_revision','private_registry_endpoint',
    'instance_type','billing_mode','currency','cost_ceiling_minor','max_duration_minutes',
    'worker_public_ip','inbound_ssh','auto_enable_production_scaler','approved_egress','approval_ref'];
  shape(p,fields,'plan');
  if(p.schema!=='runx/v0.6.3/v01-plan/v1'||!sha.test(p.version_sha))reject('plan:identity');
  for(const name of fields.slice(2,14))str(p[name],'plan:'+name);
  if(!/^[A-Z]{3}$/.test(p.currency))reject('plan:currency');
  integer(p.cost_ceiling_minor,'plan:cost',1);
  integer(p.max_duration_minutes,'plan:duration',1);
  if(p.worker_public_ip!==false||p.inbound_ssh!==false||p.auto_enable_production_scaler!==false)reject('plan:private_only');
  if(!Array.isArray(p.approved_egress)||p.approved_egress.length<1||
     p.approved_egress.length>32||new Set(p.approved_egress).size!==p.approved_egress.length)reject('plan:egress');
  for(const endpoint of p.approved_egress)str(endpoint,'plan:egress_value');
  if(typeof p.approval_ref!=='string'||
     !/^https:\/\/github\.com\/[^/]+\/[^/]+\/issues\/\d+(?:#issuecomment-\d+)?$/.test(p.approval_ref))reject('plan:approval');
  return p;
}
export function checkEvidence(p,planBytes,e){
  checkPlan(p);
  shape(e,['schema','version_sha','plan_sha256','source_repo','production_scaler_auto_enabled',
    'cycles','false_ready_guard','total_cost_minor','currency','protected_image_retained'],'evidence');
  if(e.schema!=='runx/v0.6.3/v01-evidence/v1'||e.version_sha!==p.version_sha||
     e.source_repo!=='kaicreator-mm/runx'||e.plan_sha256!==sha256(planBytes))reject('evidence:identity');
  if(e.production_scaler_auto_enabled!==false||e.protected_image_retained!==true)reject('evidence:safety');
  if(e.currency!==p.currency)reject('evidence:currency');
  integer(e.total_cost_minor,'evidence:cost');
  if(e.total_cost_minor>p.cost_ceiling_minor)reject('evidence:cost_ceiling');
  if(!Array.isArray(e.cycles)||e.cycles.length!==2)reject('evidence:two_cycles');
  const ids={run_id:new Set(),agent_id:new Set(),instance_id:new Set()};
  let cost=0;
  for(const [i,c] of e.cycles.entries()){
    const prefix='cycle_'+(i+1);
    shape(c,['run_id','instance_id','agent_id','cloned_sha','image_revision',
      'private_network','public_ip','inbound_ssh','events','cost_minor'],prefix);
    for(const [key,set] of Object.entries(ids)){
      str(c[key],prefix+':'+key);
      if(set.has(c[key]))reject(prefix+':not_independent_'+key);
      set.add(c[key]);
    }
    if(c.cloned_sha!==p.version_sha||c.image_revision!==p.worker_image_revision)reject(prefix+':image_or_sha');
    if(c.private_network!==true||c.public_ip!==false||c.inbound_ssh!==false)reject(prefix+':network');
    integer(c.cost_minor,prefix+':cost');
    cost+=c.cost_minor;
    if(!Number.isSafeInteger(cost))reject('evidence:cost_overflow');
    if(!Array.isArray(c.events)||c.events.length!==stages.length)reject(prefix+':stage_count');
    let last=-Infinity,start=0;
    for(let j=0;j<stages.length;j++){
      const v=c.events[j];
      shape(v,['kind','at','proof'],prefix+':event_'+j);
      if(v.kind!==stages[j])reject(prefix+':stage_order_'+j);
      const t=time(v.at,prefix+':event_'+j);
      if(t<=last)reject(prefix+':time_order');
      if(j===0)start=t;
      last=t;
      proof(v.proof,prefix+':event_'+j+':proof');
    }
    if(last-start>p.max_duration_minutes*60000)reject(prefix+':duration');
  }
  if(cost!==e.total_cost_minor)reject('evidence:cost_sum');
  const g=e.false_ready_guard;
  shape(g,['injected','proxy_failure_observed','ready_rejected','worker_created','proof'],'false_ready');
  if(g.injected!==true||g.proxy_failure_observed!==true||g.ready_rejected!==true||
     g.worker_created!==false)reject('false_ready:unblocked');
  proof(g.proof,'false_ready:proof');
  return Object.freeze({verdict:'STRUCTURALLY_COMPLETE_NOT_E3_ATTESTED',
    cycles:2,version_sha:p.version_sha,cost_minor:cost,currency:p.currency});
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  (async()=>{
    if(process.argv.length!==4)reject('usage:node check-evidence.mjs PLAN.json EVIDENCE.json');
    const bytes=await readFile(process.argv[2]);
    const raw=await readFile(process.argv[3]);
    console.log(JSON.stringify(checkEvidence(JSON.parse(bytes),bytes,JSON.parse(raw)),null,2));
  })().catch(err=>{console.error(err.message);process.exitCode=1;});
}
