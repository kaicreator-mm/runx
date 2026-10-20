import { describe, expect, it } from "vitest";
import {
  summarizeStorageHtml, classifyMeResponse, validateProbeObservations,
} from "./cq00-admin-probe-integrity.mjs";

const card=(label:string,value:string)=>
  '<div class="card"><div class="num">'+value+
  '</div><div class="lbl">'+label+'</div></div>';
const html=(overrides?:string)=>'<h1>存储（产物与日志）</h1>'+
  (overrides??card("总占用","1.0 MB")+card("任务目录","1")+
  card("产物文件","10001")+card("日志文件","0"));
const me={kind:"response",status:200,body_truncated:false,me_identity_valid:true,
  elapsed_ms:1,body_bytes:52};
const okStorage=()=>({kind:"response",status:200,body_truncated:false,
  storage_aggregate:summarizeStorageHtml(html()),body_bytes:200,elapsed_ms:200});
function observed(storage:unknown=okStorage()) {
  return {schema:"runx/cq00/admin-read-only-observation-v1",
    before:{raw:[me]},during:{raw:[me]},after:{raw:[me]},storage};
}
describe("CQ00 Admin probe privacy and invalid-fixture regression",()=>{
  it("extracts only four numeric whitelisted real product cards",()=>{
    const source=html()+'<p>session=private-secret:abc tenant-user-123</p>'+
      card("untrusted-special","tenant-user-123");
    const aggregate=summarizeStorageHtml(source);
    expect(aggregate).toMatchObject({valid:true,cards:{
      "总占用":"1.0 MB","任务目录":"1","产物文件":"10001","日志文件":"0",
    }});
    expect(JSON.stringify(aggregate)).not.toContain("private-secret");
    expect(JSON.stringify(aggregate)).not.toContain("tenant-user-123");
    expect(validateProbeObservations(observed())).toMatchObject({
      valid:true,status:"OBSERVED_UNFIXED_BASELINE",
    });
  });
  it.each([401,403,404,302])("rejects unauthorized/invalid storage route %i",status=>{
    expect(validateProbeObservations(observed({...okStorage(),status})))
      .toMatchObject({valid:false,reason:"STORAGE_STATUS_OR_AGGREGATE_INVALID"});
  });
  it("rejects missing storage heading/cards, missing root and truncated body",()=>{
    expect(summarizeStorageHtml("<html>fake healthy 0</html>").valid).toBe(false);
    for(const aggregate of [
      summarizeStorageHtml("<h1>存储（产物与日志）</h1>"+card("总占用","0.0 MB")),
      {...summarizeStorageHtml(html()),root_missing:true},
    ]){
      expect(validateProbeObservations(observed({...okStorage(),storage_aggregate:aggregate})).valid)
        .toBe(false);
    }
    expect(validateProbeObservations(observed({...okStorage(),body_truncated:true})).valid)
      .toBe(false);
  });
  it("rejects unauthenticated, redirected, malformed and missing me control samples",()=>{
    for(const malformed of [
      {...me,status:401},{...me,status:403},{...me,status:404},
      {...me,status:302},{...me,me_identity_valid:false},
      {...me,body_truncated:true},
    ]){
      expect(classifyMeResponse(malformed).valid).toBe(false);
      expect(validateProbeObservations({...observed(),before:{raw:[malformed]}}).valid)
        .toBe(false);
      expect(validateProbeObservations({...observed(),during:{raw:[malformed]}}).valid)
        .toBe(false);
    }
    expect(validateProbeObservations({...observed(),after:{raw:[]}}).valid).toBe(false);
    expect(validateProbeObservations({...observed(),during:{raw:[]}}).valid).toBe(false);
  });
  it("records a genuinely externally timed out storage as baseline, not aggregate PASS",()=>{
    const timeout={kind:"error",error_name:"AbortError",external_timeout:true,
      elapsed_ms:2500};
    expect(validateProbeObservations(observed(timeout))).toMatchObject({
      valid:true,status:"BASELINE_EXPECTED_KNOWN_FAIL_TIMEOUT_NO_AGGREGATE",
    });
    expect(validateProbeObservations(observed({...timeout,external_timeout:false})))
      .toMatchObject({valid:false,reason:"STORAGE_TRANSPORT_OR_DRIVER_INVALID"});
    expect(validateProbeObservations({...observed(timeout),after:{raw:[{...me,status:401}]}})
      .valid).toBe(false);
  });
});
