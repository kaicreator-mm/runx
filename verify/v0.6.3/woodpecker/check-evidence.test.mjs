import {describe,it} from 'node:test';
import assert from 'node:assert/strict';
import {checkPlan,checkEvidence,sha256} from './check-evidence.mjs';

const sha='a'.repeat(40), hash='b'.repeat(64);
const kinds=['pending_observed','elastic_created','agent_matched',
  'private_sha_clone_verified','private_registry_verified','idle_release_requested',
  'agent_absence_observed','provider_absence_observed','cost_attributed'];
function specimen(){
  const plan={
    schema:'runx/v0.6.3/v01-plan/v1',version_sha:sha,
    provider:'synthetic-provider',account_ref:'synthetic-account',
    region:'test-region',zone:'test-zone',vpc_id:'vpc-test',private_subnet_id:'subnet-test',
    security_group_id:'sg-test',worker_image_revision:'image-test',
    private_registry_endpoint:'private-registry.test',instance_type:'test-small',
    billing_mode:'test-only',currency:'USD',cost_ceiling_minor:200,max_duration_minutes:30,
    worker_public_ip:false,inbound_ssh:false,auto_enable_production_scaler:false,
    approved_egress:['private-registry.test','private-git.test'],
    approval_ref:'https://github.com/kaicreator-mm/runx/issues/659#issuecomment-999999'
  };
  const bytes=Buffer.from(JSON.stringify(plan));
  const cycles=[1,2].map(i=>({
    run_id:'synthetic-run-'+i,instance_id:'synthetic-instance-'+i,agent_id:'synthetic-agent-'+i,
    cloned_sha:sha,image_revision:'image-test',private_network:true,public_ip:false,
    inbound_ssh:false,cost_minor:10,
    events:kinds.map((kind,j)=>({
      kind,at:new Date(Date.UTC(2026,10,8,i,0,j)).toISOString(),
      proof:{ref:'local:synthetic-'+i+'-'+j,sha256:hash}
    }))
  }));
  const evidence={
    schema:'runx/v0.6.3/v01-evidence/v1',version_sha:sha,plan_sha256:sha256(bytes),
    source_repo:'kaicreator-mm/runx',production_scaler_auto_enabled:false,
    cycles,false_ready_guard:{injected:true,proxy_failure_observed:true,
      ready_rejected:true,worker_created:false,proof:{ref:'local:negative',sha256:hash}},
    total_cost_minor:20,currency:'USD',protected_image_retained:true
  };
  return {plan,bytes,evidence};
}
function rejects(edit, expected){
  const {plan,bytes,evidence}=specimen();
  edit(plan,evidence);
  assert.throws(()=>checkEvidence(plan,bytes,evidence),new RegExp('V01_EVIDENCE_REJECTED:.*'+expected));
}
describe('V01 deterministic offline gate; synthetic fixtures are NOT E3 evidence',()=>{
  it('returns structural verdict, never E3 PASS',()=>{
    const {plan,bytes,evidence}=specimen();
    assert.equal(checkPlan(plan),plan);
    const output=checkEvidence(plan,bytes,evidence);
    assert.equal(output.verdict,'STRUCTURALLY_COMPLETE_NOT_E3_ATTESTED');
    assert.equal(output.cycles,2);
  });
  it('requires two independent cycles',()=>rejects((p,e)=>e.cycles.pop(),'two_cycles'));
  it('requires distinct instance IDs',()=>rejects((p,e)=>e.cycles[1].instance_id=e.cycles[0].instance_id,'not_independent_instance_id'));
  it('requires distinct worker IDs',()=>rejects((p,e)=>e.cycles[1].agent_id=e.cycles[0].agent_id,'not_independent_agent_id'));
  it('requires exact cloned Git SHA',()=>rejects((p,e)=>e.cycles[0].cloned_sha='c'.repeat(40),'image_or_sha'));
  it('requires private network',()=>rejects((p,e)=>e.cycles[0].public_ip=true,'network'));
  it('requires private registry proof',()=>rejects((p,e)=>e.cycles[0].events[4].proof.sha256='','hash'));
  it('does not treat release request as provider deletion observation',()=>rejects((p,e)=>e.cycles[0].events.splice(7,1),'stage_count'));
  it('requires cleanup stages in order',()=>rejects((p,e)=>e.cycles[0].events[7].kind='idle_release_requested','stage_order'));
  it('requires monotonic observation timestamps',()=>rejects((p,e)=>e.cycles[0].events[2].at=e.cycles[0].events[1].at,'time_order'));
  it('requires plan bytes digest binding',()=>rejects((p,e)=>e.plan_sha256='d'.repeat(64),'identity'));
  it('rejects unapproved negative false ready',()=>rejects((p,e)=>e.false_ready_guard.ready_rejected=false,'false_ready'));
  it('rejects positive effect under false ready',()=>rejects((p,e)=>e.false_ready_guard.worker_created=true,'false_ready'));
  it('rejects production scaler auto enablement',()=>rejects((p,e)=>e.production_scaler_auto_enabled=true,'safety'));
  it('rejects image destruction',()=>rejects((p,e)=>e.protected_image_retained=false,'safety'));
  it('rejects cost over ceiling',()=>rejects((p,e)=>e.total_cost_minor=201,'cost_ceiling'));
  it('rejects inconsistent cost sums',()=>rejects((p,e)=>e.total_cost_minor=21,'cost_sum'));
  it('rejects plan without numeric budget',()=>rejects((p,e)=>p.cost_ceiling_minor=0,'plan:cost'));
  it('rejects plan permitting SSH',()=>rejects((p,e)=>p.inbound_ssh=true,'plan:private_only'));
  it('rejects extraneous secret-shaped property',()=>rejects((p,e)=>e.api_token='secret','unexpected_api_token'));
  it('rejects unsupported evidence URL scheme',()=>rejects((p,e)=>e.cycles[1].events[0].proof.ref='https://public.test','ref_scheme'));
  it('rejects missing source SHA',()=>rejects((p,e)=>e.version_sha='b'.repeat(40),'identity'));
  it('rejects overlong lifecycle',()=>{
    rejects((p,e)=>e.cycles[0].events[8].at=new Date(Date.UTC(2026,10,8,3,0,0)).toISOString(),'duration');
  });
});
