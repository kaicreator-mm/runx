/**
 * V02: offline consistency check for real MCP protocol and cloud evidence.
 * No network/API/SSH calls. Structural PASS is NOT E3 attestation.
 */
import {createHash} from 'node:crypto';
import {isIP} from 'node:net';
import {readFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';

const digest=/^[0-9a-f]{64}$/;
const sha=/^[0-9a-f]{40}$/;
const fail=(code)=>{throw Error('V02_EVIDENCE_REJECTED:'+code);};
const exact=(value,fields,code)=>{
  if(value===null||typeof value!=='object'||Array.isArray(value))fail(code+':object');
  const got=Object.keys(value);
  for(const x of fields)if(!Object.hasOwn(value,x))fail(code+':missing_'+x);
  for(const x of got)if(!fields.includes(x))fail(code+':unexpected_'+x);
};
const nonempty=(x,code)=>{if(typeof x!=='string'||x.length<2||x.length>512||x.trim()!==x||/^(unknown|tbd|todo|placeholder)$/i.test(x))fail(code);};
const num=(x,code,min=0)=>{if(!Number.isSafeInteger(x)||x<min)fail(code);};
const at=(s,code)=>{
  if(typeof s!=='string'||!/^\d{4}-\d\d-\d\dT/.test(s)||!Number.isFinite(Date.parse(s)))fail(code);
  return Date.parse(s);
};
const isObject=x=>x!==null&&typeof x==='object'&&!Array.isArray(x);
export const sha256=x=>createHash('sha256').update(x).digest('hex');
const isPrivateTargetIp=ip=>{
  if(typeof ip!=='string')return false;
  const version=isIP(ip);
  if(version===4){
    const [a,b]=ip.split('.').map(Number);
    return a===10||(a===172&&b>=16&&b<=31)||(a===192&&b===168);
  }
  return version===6&&/^f[cd]/i.test(ip); // ULA only; no public IPv6 or IPv4-mapped escape.
};
function proof(p,code){
  exact(p,['ref','sha256'],code);nonempty(p.ref,code+':ref');
  if(!/^(ci:|local:|github:)/.test(p.ref)||/[\r\n]/.test(p.ref))fail(code+':ref');
  if(!digest.test(p.sha256))fail(code+':digest');
}
function noSecretKeys(value,code){
  if(Array.isArray(value)){for(const v of value)noSecretKeys(v,code);return;}
  if(!isObject(value))return;
  for(const [key,v] of Object.entries(value)){
    if(/^(authorization|authorizationHeader|access_key|access_key_id|access_key_secret|accessKeyId|accessKeySecret|private_key|privateKey|ssh_private_key|sshPrivateKey|password|token|credentials|secret|secretRef|secret_ref)$/i.test(key))fail(code+':secret_field');
    if(typeof v==='string'&&/-----BEGIN (?:OPENSSH|RSA|EC|PRIVATE) PRIVATE KEY-----/.test(v))fail(code+':secret_material');
    noSecretKeys(v,code);
  }
}
export function checkPlan(p){
  const f=['schema','version_sha','approval_ref','tenant','provider','account_ref','region','zone',
    'private_vpc_id','private_subnet_id','security_group_id','worker_image_revision','registered_image_id',
    'private_registry_endpoint','instance_type','billing_mode','approved_egress','mcp_endpoint',
    'gateway_host_key_fingerprint','worker_host_key_fingerprint','currency','max_cost_minor',
    'max_duration_minutes','no_public_worker','no_public_ssh','production_scaler_disabled'];
  exact(p,f,'plan');
  if(p.schema!=='runx/v0.6.3/v02-mcp-plan/v1'||!sha.test(p.version_sha))fail('plan:identity');
  for(const key of ['tenant','provider','account_ref','region','zone','private_vpc_id',
    'private_subnet_id','security_group_id','worker_image_revision','registered_image_id',
    'private_registry_endpoint','instance_type','billing_mode','mcp_endpoint',
    'gateway_host_key_fingerprint','worker_host_key_fingerprint','currency'])
    nonempty(p[key],'plan:'+key);
  if(!Array.isArray(p.approved_egress)||p.approved_egress.length<1||p.approved_egress.length>32||
     new Set(p.approved_egress).size!==p.approved_egress.length)fail('plan:egress');
  for(const endpoint of p.approved_egress)nonempty(endpoint,'plan:egress_value');
  if(!/^https:\/\/github\.com\/[^/]+\/[^/]+\/issues\/\d+#issuecomment-\d+$/.test(p.approval_ref))fail('plan:approval');
  let url;
  try{url=new URL(p.mcp_endpoint);}catch{fail('plan:endpoint');}
  if(url.protocol!=='http:'||url.username||url.password||url.search||url.hash||url.pathname!=='/mcp'||
    !['127.0.0.1','localhost','[::1]'].includes(url.hostname))fail('plan:loopback');
  if(!/^SHA256:[A-Za-z0-9+/=_-]{8,}$/.test(p.gateway_host_key_fingerprint)||
     !/^SHA256:[A-Za-z0-9+/=_-]{8,}$/.test(p.worker_host_key_fingerprint))fail('plan:host_pin');
  if(!/^[A-Z]{3}$/.test(p.currency))fail('plan:currency');
  num(p.max_cost_minor,'plan:cost',1);num(p.max_duration_minutes,'plan:duration',1);
  if(p.no_public_worker!==true||p.no_public_ssh!==true||p.production_scaler_disabled!==true)fail('plan:private');
  return p;
}
const methods=['initialize','tools/list','tools/call','tools/call','tools/call',
  'tools/call','tools/call','tools/call','tools/call','tools/call'];
const names=[null,null,'image_build_create','image_build_status','worker_create',
  'worker_status','worker_ssh_info','worker_release','worker_status','worker_list'];
const requiredTools=['image_build_create','image_build_status','worker_create','worker_status',
  'worker_ssh_info','worker_release','worker_list'];
const allowedArgs={
  image_build_create:['request_key','image_name','instance_id','provider','region','build_kind','base_revision_id','note'],
  image_build_status:['op_id','request_key'],
  worker_create:['request_key','max_seconds','interruptible','ssh_public_key'],
  worker_status:['lease_id'],worker_ssh_info:['lease_id'],worker_release:['lease_id'],
  worker_list:['limit','cursor']
};
const result=(t)=>t.response.result?.structuredContent;
function expectCall(t,index,name){
  if(t.request.method!==methods[index]||t.request.params?.name!==name)fail('rpc:method_'+index);
  if(!isObject(t.request.params.arguments)||Object.keys(t.request.params).some(k=>!['name','arguments'].includes(k)))fail('rpc:arguments_'+index);
  if(Object.keys(t.request.params.arguments).some(k=>!allowedArgs[name].includes(k)))fail('rpc:forbidden_authority_'+index);
  if(!isObject(result(t))||t.response.result.isError===true)fail('rpc:result_'+index);
}
export function checkEvidence(plan,planBytes,e){
  checkPlan(plan);
  exact(e,['schema','version_sha','plan_sha256','tenant','transcript',
    'provider_readback','orphan_sweep','secret_audit','image_retained','actual_cost_minor','currency'],'evidence');
  if(e.schema!=='runx/v0.6.3/v02-mcp-evidence/v1'||e.version_sha!==plan.version_sha||
    e.plan_sha256!==sha256(planBytes)||e.tenant!==plan.tenant)fail('evidence:identity');
  noSecretKeys(e,'evidence');
  if(e.image_retained!==true||e.currency!==plan.currency)fail('evidence:retention_currency');
  num(e.actual_cost_minor,'evidence:cost');if(e.actual_cost_minor>plan.max_cost_minor)fail('evidence:cost_ceiling');
  const t=e.transcript;
  if(!Array.isArray(t)||t.length!==methods.length)fail('rpc:count');
  let last=-Infinity,start=0;
  const ids=new Set();
  for(const [i,x] of t.entries()){
    exact(x,['at','request','response','proof'],'rpc_'+i);
    const now=at(x.at,'rpc:time_'+i);
    if(now<=last)fail('rpc:time_order');
    if(i===0)start=now;last=now;
    proof(x.proof,'rpc:proof_'+i);
    if(!isObject(x.request)||!isObject(x.response)||x.request.jsonrpc!=='2.0'||x.response.jsonrpc!=='2.0')fail('rpc:version_'+i);
    const id=x.request.id;
    if(!(typeof id==='string'||Number.isSafeInteger(id))||ids.has(String(id))||
       x.response.id!==id)fail('rpc:request_id_'+i);
    ids.add(String(id));
    if(x.request.method!==methods[i]||Object.hasOwn(x.response,'error')||!isObject(x.response.result))fail('rpc:method_or_error_'+i);
    if(i>=2)expectCall(x,i,names[i]);
  }
  if(last-start>plan.max_duration_minutes*60000)fail('rpc:duration');
  const init=t[0].response.result;
  if(!isObject(init.serverInfo)||typeof init.protocolVersion!=='string'||!isObject(init.capabilities))fail('rpc:initialize');
  const listed=t[1].response.result.tools;
  if(!Array.isArray(listed)||requiredTools.some(name=>!listed.some(v=>v?.name===name)))fail('rpc:tool_catalog');
  const created=result(t[2]);
  if(!['created','replay'].includes(created.claim)||!isObject(created.operation))fail('rpc:image_create');
  const op=created.operation.op_id;nonempty(op,'rpc:image_op');
  const status=result(t[3]);
  if(t[3].request.params.arguments.op_id!==op||status.found!==true||
    status.operation?.op_id!==op||status.operation.status!=='SUCCEEDED')fail('rpc:image_status');
  const wc=result(t[4]);
  if(!['created','replay'].includes(wc.claim)||!isObject(wc.worker))fail('rpc:worker_create');
  const worker=wc.worker;nonempty(worker.lease_id,'rpc:lease_id');
  const createArgs=t[4].request.params.arguments;
  nonempty(createArgs.request_key,'rpc:worker_request_key');
  num(createArgs.max_seconds,'rpc:worker_ttl',30);
  if(createArgs.max_seconds>604800||
     typeof createArgs.ssh_public_key!=='string'||
     !/^ssh-ed25519 [A-Za-z0-9+/]{12,}={0,2}(?: [^\r\n]*)?$/.test(createArgs.ssh_public_key))
    fail('rpc:worker_ssh_public_key');
  const imageArgs=t[2].request.params.arguments;
  if(imageArgs.provider!==plan.provider||imageArgs.region!==plan.region||
     !['qualified_build','instance_capture'].includes(imageArgs.build_kind))
    fail('rpc:image_authority');
  if(worker.node_image_revision_id!==plan.worker_image_revision||worker.certainty!=='KNOWN'||
    worker.resource_id==null||worker.provider!==plan.provider)fail('rpc:worker_provenance');
  const lease=worker.lease_id;
  const st=result(t[5]);
  if(t[5].request.params.arguments.lease_id!==lease||st.found!==true||
    st.worker?.lease_id!==lease||st.worker.certainty!=='KNOWN')fail('rpc:worker_status');
  const ssh=result(t[6]);
  if(t[6].request.params.arguments.lease_id!==lease||ssh.status!=='AVAILABLE'||
    ssh.lease_id!==lease||typeof ssh.grant_id!=='string'||ssh.grant_id.length<2||
    !Number.isFinite(Date.parse(ssh.expires_at))||Date.parse(ssh.expires_at)<=Date.parse(t[6].at)||
    !isObject(ssh.gateway)||!isObject(ssh.target)||
    ssh.gateway.host_key_fingerprint!==plan.gateway_host_key_fingerprint||
    ssh.target.host_key_fingerprint!==plan.worker_host_key_fingerprint||
    ssh.target.lease_id!==lease||ssh.target.public_ip!==false||ssh.target.ssh_port!==22||
    !Number.isInteger(ssh.gateway.port)||ssh.gateway.port<1||ssh.gateway.port>65535||
    !isPrivateTargetIp(ssh.target.private_ip)||
    !isObject(ssh.client_config)||typeof ssh.client_config.known_hosts!=='string'||
    typeof ssh.client_config.ssh_host!=='string'||ssh.client_config.ssh_host.length<2||
    !ssh.client_config.known_hosts.includes(ssh.gateway.host_public_key)||
    !ssh.client_config.known_hosts.includes(ssh.target.host_public_key))fail('rpc:ssh_pin');
  const release=result(t[7]);
  if(t[7].request.params.arguments.lease_id!==lease||release.found!==true||
    (release.released!==true&&release.already_released!==true)||release.certainty!=='KNOWN')fail('rpc:release');
  const terminal=result(t[8]);
  if(t[8].request.params.arguments.lease_id!==lease||terminal.found!==true||
    terminal.worker?.lease_id!==lease||terminal.worker.state!=='Released')fail('rpc:terminal');
  if(!Array.isArray(result(t[9]).workers)||result(t[9]).workers.some(w=>w.lease_id===lease&&
    w.state!=='Released'))fail('rpc:worker_list');
  const p=e.provider_readback;
  exact(p,['worker_instance_absent','ssh_grant_absent','sg_rule_absent','eip_absent','registered_image_id','proof'],'provider');
  if(p.worker_instance_absent!==true||p.ssh_grant_absent!==true||p.sg_rule_absent!==true||
     p.eip_absent!==true||p.registered_image_id!==plan.registered_image_id)fail('provider:unconfirmed');
  proof(p.proof,'provider:proof');
  const o=e.orphan_sweep;
  exact(o,['expired','release_requested','later_provider_absence','proof'],'orphan');
  if(o.expired!==true||o.release_requested!==true||o.later_provider_absence!==true)fail('orphan:unconfirmed');
  proof(o.proof,'orphan:proof');
  const audit=e.secret_audit;
  exact(audit,['private_keys_absent','credential_material_absent','logs_redacted','proof'],'secret_audit');
  if(audit.private_keys_absent!==true||audit.credential_material_absent!==true||
     audit.logs_redacted!==true)fail('secret_audit:failed');
  proof(audit.proof,'secret_audit:proof');
  return Object.freeze({verdict:'STRUCTURALLY_COMPLETE_NOT_E3_ATTESTED',lease_id:lease,
    image_operation_id:op,steps:t.length,version_sha:plan.version_sha});
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  (async()=>{
    if(process.argv.length!==4)fail('usage:node check-mcp-evidence.mjs PLAN.json EVIDENCE.json');
    const bytes=await readFile(process.argv[2]),data=await readFile(process.argv[3]);
    console.log(JSON.stringify(checkEvidence(JSON.parse(bytes),bytes,JSON.parse(data)),null,2));
  })().catch(err=>{console.error(err.message);process.exitCode=1;});
}
