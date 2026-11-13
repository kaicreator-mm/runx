import {describe,it} from 'node:test';
import assert from 'node:assert/strict';
import {checkPlan,checkEvidence,sha256} from './check-mcp-evidence.mjs';

const sha='a'.repeat(40),hash='b'.repeat(64),key='SHA256:Abcde12345abcABC';
const fields=['initialize','tools/list','image_build_create','image_build_status',
  'worker_create','worker_status','worker_ssh_info','worker_release','worker_status','worker_list'];
const proof=ref=>({ref:'local:'+ref,sha256:hash});
function specimen(){
  const plan={
    schema:'runx/v0.6.3/v02-mcp-plan/v1',version_sha:sha,
    approval_ref:'https://github.com/kaicreator-mm/runx/issues/664#issuecomment-123456',
    tenant:'synthetic-tenant',provider:'synthetic-provider',account_ref:'synthetic-account',
    region:'synthetic-region',zone:'synthetic-zone',private_vpc_id:'synthetic-vpc',
    private_subnet_id:'synthetic-subnet',security_group_id:'synthetic-sg',
    worker_image_revision:'rev-synthetic',private_registry_endpoint:'synthetic-registry.example',
    instance_type:'synthetic-small',billing_mode:'synthetic-test',
    approved_egress:['synthetic-registry.example','synthetic-git.example'],
    registered_image_id:'image-synthetic',mcp_endpoint:'http://127.0.0.1:18789/mcp',
    gateway_host_key_fingerprint:key,worker_host_key_fingerprint:key,
    currency:'USD',max_cost_minor:100,max_duration_minutes:30,
    no_public_worker:true,no_public_ssh:true,production_scaler_disabled:true
  };
  const bytes=Buffer.from(JSON.stringify(plan));
  const worker={
    lease_id:'lease-synthetic',state:'Active',certainty:'KNOWN',epoch:1,provider:'synthetic-provider',
    resource_class:'elastic',resource_id:'instance-synthetic',region:'synthetic-region',
    zone:'zone-synthetic',expires_at:'2026-11-08T12:00:00.000Z',interruptible:true,
    offer_id:'offer-synthetic',node_image_revision_id:'rev-synthetic',cell_id:'cell-synthetic',
    cell_config_revision:'cell-rev-synthetic',created_at:'2026-11-08T11:00:00.000Z',
    updated_at:'2026-11-08T11:01:00.000Z'
  };
  const catalog=['image_build_create','image_build_status','worker_create',
    'worker_status','worker_ssh_info','worker_release','worker_list'];
  const outputs=[
    {protocolVersion:'2025-03-26',serverInfo:{name:'ecf-mcp'},capabilities:{tools:{}}},
    {tools:catalog.map(name=>({name}))},
    {claim:'created',operation:{op_id:'image-op-synthetic',status:'PENDING'}},
    {found:true,operation:{op_id:'image-op-synthetic',status:'SUCCEEDED'}},
    {claim:'created',worker},
    {found:true,worker},
    {status:'AVAILABLE',lease_id:'lease-synthetic',grant_id:'grant-synthetic',expires_at:'2026-11-08T12:00:00.000Z',
      gateway:{host_key_fingerprint:key,host_public_key:'ssh-ed25519 GW-PUB',port:22},
      target:{lease_id:'lease-synthetic',private_ip:'10.0.0.10',ssh_port:22,
        public_ip:false,host_key_fingerprint:key,host_public_key:'ssh-ed25519 WORKER-PUB'},
      client_config:{ssh_host:'host-synthetic',known_hosts:'ssh-ed25519 GW-PUB\nssh-ed25519 WORKER-PUB'}},
    {found:true,released:true,already_released:false,certainty:'KNOWN',state:'Released'},
    {found:true,worker:{...worker,state:'Released'}},
    {workers:[{...worker,state:'Released'}],next_cursor:null,has_more:false}
  ];
  const transcript=fields.map((method,i)=>{
    const params=i<2?(i===0?{protocolVersion:'2025-03-26',clientInfo:{name:'test-client'},capabilities:{}}:{}):
      {name:method,arguments:i===2?{request_key:'image-req',provider:'synthetic-provider',region:'synthetic-region',build_kind:'qualified_build'}:
        i===3?{op_id:'image-op-synthetic'}:
        i===4?{request_key:'worker-req',max_seconds:300,ssh_public_key:'ssh-ed25519 AAAAB3NzaC1lZDI1NTE5AAAAIFAKEPUBLICKEYBASE64'}:
        i===9?{limit:20}:{lease_id:'lease-synthetic'}};
    return {
      at:new Date(Date.UTC(2026,10,8,11,0,i)).toISOString(),
      request:{jsonrpc:'2.0',id:i+1,method:i<2?method:'tools/call',params},
      response:{jsonrpc:'2.0',id:i+1,result:i<2?outputs[i]:{structuredContent:outputs[i]}},
      proof:proof('rpc-'+i)
    };
  });
  const evidence={
    schema:'runx/v0.6.3/v02-mcp-evidence/v1',version_sha:sha,
    plan_sha256:sha256(bytes),tenant:'synthetic-tenant',transcript,
    provider_readback:{worker_instance_absent:true,ssh_grant_absent:true,sg_rule_absent:true,
      eip_absent:true,registered_image_id:'image-synthetic',proof:proof('provider-readback')},
    orphan_sweep:{expired:true,release_requested:true,later_provider_absence:true,proof:proof('orphan')},
    secret_audit:{private_keys_absent:true,credential_material_absent:true,
      logs_redacted:true,proof:proof('secret-audit')},
    image_retained:true,actual_cost_minor:10,currency:'USD'
  };
  return {plan,bytes,evidence};
}
function rejects(edit,reason){
  const {plan,bytes,evidence}=specimen();
  edit(plan,evidence);
  assert.throws(()=>checkEvidence(plan,bytes,evidence),new RegExp('V02_EVIDENCE_REJECTED:.*'+reason));
}
describe('V02 offline MCP evidence (synthetic; does not execute tool calls)',()=>{
  it('reports only structural completion and NEVER E3 PASS',()=>{
    const {plan,bytes,evidence}=specimen();
    assert.equal(checkPlan(plan),plan);
    assert.equal(checkEvidence(plan,bytes,evidence).verdict,'STRUCTURALLY_COMPLETE_NOT_E3_ATTESTED');
  });
  it('refuses missing initialization',()=>rejects((p,e)=>e.transcript.shift(),'rpc:count'));
  it('refuses wrong JSON-RPC version',()=>rejects((p,e)=>e.transcript[0].request.jsonrpc='1.0','rpc:version'));
  it('refuses response/request ID mismatch',()=>rejects((p,e)=>e.transcript[4].response.id=44,'rpc:request_id'));
  it('refuses duplicate JSON-RPC request IDs',()=>rejects((p,e)=>e.transcript[4].request.id=1,'rpc:request_id'));
  it('refuses a method different from tools/call',()=>rejects((p,e)=>e.transcript[4].request.method='workers/create','rpc:method'));
  it('refuses a missing required tool',()=>rejects((p,e)=>e.transcript[1].response.result.tools.pop(),'rpc:tool_catalog'));
  it('refuses a server-side error result',()=>rejects((p,e)=>e.transcript[4].response.error={code:-1},'rpc:method_or_error'));
  it('refuses an isError tool result',()=>rejects((p,e)=>e.transcript[4].response.result.isError=true,'rpc:result'));
  it('refuses an image operation ID swap',()=>rejects((p,e)=>e.transcript[3].request.params.arguments.op_id='other','rpc:image_status'));
  it('refuses an unfinished image',()=>rejects((p,e)=>e.transcript[3].response.result.structuredContent.operation.status='OUTCOME_UNKNOWN','rpc:image_status'));
  it('refuses a worker without canonical node image',()=>rejects((p,e)=>e.transcript[4].response.result.structuredContent.worker.node_image_revision_id='other','rpc:worker_provenance'));
  it('refuses caller-supplied worker provider authority',()=>rejects((p,e)=>e.transcript[4].request.params.arguments.provider='foreign','rpc:forbidden_authority'));
  it('refuses missing per-worker SSH public key',()=>rejects((p,e)=>delete e.transcript[4].request.params.arguments.ssh_public_key,'rpc:worker_ssh_public_key'));
  it('refuses a cross-plan image build provider',()=>rejects((p,e)=>e.transcript[2].request.params.arguments.provider='foreign','rpc:image_authority'));
  it('refuses worker acquire outcome UNKNOWN',()=>rejects((p,e)=>e.transcript[4].response.result.structuredContent.worker.certainty='UNKNOWN','rpc:worker_provenance'));
  it('refuses wrong worker lease lookup',()=>rejects((p,e)=>e.transcript[5].request.params.arguments.lease_id='other','rpc:worker_status'));
  it('refuses an unpinned gateway host key',()=>rejects((p,e)=>e.transcript[6].response.result.structuredContent.gateway.host_key_fingerprint='SHA256:WrongKeyHere','rpc:ssh_pin'));
  it('refuses an unpinned worker host key',()=>rejects((p,e)=>e.transcript[6].response.result.structuredContent.target.host_key_fingerprint='SHA256:WrongKeyHere','rpc:ssh_pin'));
  it('refuses a missing short-lived SSH grant',()=>rejects((p,e)=>e.transcript[6].response.result.structuredContent.grant_id='', 'rpc:ssh_pin'));
  it('refuses an expired SSH grant',()=>rejects((p,e)=>e.transcript[6].response.result.structuredContent.expires_at='2020-01-01T00:00:00.000Z','rpc:ssh_pin'));
  it('refuses missing known_hosts pins',()=>rejects((p,e)=>e.transcript[6].response.result.structuredContent.client_config.known_hosts='empty','rpc:ssh_pin'));
  it('refuses public SSH targets',()=>rejects((p,e)=>e.transcript[6].response.result.structuredContent.target.public_ip=true,'rpc:ssh_pin'));
  it('refuses a public IP disguised as private',()=>rejects((p,e)=>e.transcript[6].response.result.structuredContent.target.private_ip='8.8.8.8','rpc:ssh_pin'));
  it('refuses release outcome UNKNOWN',()=>rejects((p,e)=>e.transcript[7].response.result.structuredContent.certainty='UNKNOWN','rpc:release'));
  it('refuses final nonterminal worker state',()=>rejects((p,e)=>e.transcript[8].response.result.structuredContent.worker.state='Active','rpc:terminal'));
  it('refuses active workers in final list',()=>rejects((p,e)=>e.transcript[9].response.result.structuredContent.workers[0].state='Active','rpc:worker_list'));
  it('refuses absent provider cleanup proof',()=>rejects((p,e)=>e.provider_readback.worker_instance_absent=false,'provider:unconfirmed'));
  it('refuses SG/EIP leftovers',()=>rejects((p,e)=>e.provider_readback.eip_absent=false,'provider:unconfirmed'));
  it('refuses sweeper request without later observation',()=>rejects((p,e)=>e.orphan_sweep.later_provider_absence=false,'orphan:unconfirmed'));
  it('refuses retained image deletion',()=>rejects((p,e)=>e.image_retained=false,'retention_currency'));
  it('refuses leaked credential-shaped fields',()=>rejects((p,e)=>e.transcript[4].request.params.arguments.ssh_private_key='PRIVATE KEY','evidence:secret_field'));
  it('refuses excessive cost',()=>rejects((p,e)=>e.actual_cost_minor=101,'cost_ceiling'));
  it('refuses a tampered plan',()=>rejects((p,e)=>p.tenant='tampered-tenant','evidence:identity'));
  it('refuses unknown plan provenance',()=>rejects((p,e)=>p.approval_ref='https://example.org/approval','plan:approval'));
  it('refuses non-loopback MCP endpoint',()=>rejects((p,e)=>p.mcp_endpoint='http://198.51.100.4:18789/mcp','plan:loopback'));
  it('refuses production scaler enabled',()=>rejects((p,e)=>p.production_scaler_disabled=false,'plan:private'));
  it('refuses missing account authority',()=>rejects((p,e)=>delete p.account_ref,'plan:missing_account_ref'));
  it('refuses missing private subnet',()=>rejects((p,e)=>delete p.private_subnet_id,'plan:missing_private_subnet_id'));
  it('refuses an empty egress allowlist',()=>rejects((p,e)=>p.approved_egress=[],'plan:egress'));
  it('refuses mismatched billing currency',()=>rejects((p,e)=>e.currency='EUR','retention_currency'));
  it('refuses impossible chronology',()=>rejects((p,e)=>e.transcript[7].at=e.transcript[6].at,'rpc:time_order'));
});
