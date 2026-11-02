import { describe,expect,it } from "vitest";
import { projectEnvironments } from "../src/environment-projection.js";

const valid={
  environment:{env_id:"env-1",state:"READY",tenant:"acme",generation:2,state_version:7},
  allocation:{allocated:false},checkpoint:{status:"none"},purge_pending:false,
};
describe("Admin-Web existing API002 environment projection",()=>{
  it("preserves real state and generation without promoting unfinished actions",()=>{
    expect(projectEnvironments({environments:[valid]},"acme")).toEqual({ok:true,environments:[
      {id:"env-1",state:"READY",tenant:"acme",generation:2,stateVersion:7,
        allocated:false,checkpointStatus:"none",purgePending:false},
    ]});
    expect(projectEnvironments({environments:[{...valid,purge_pending:true,
      environment:{...valid.environment,state:"DELETED"}}]},"acme"))
      .toMatchObject({ok:true,environments:[{purgePending:true,state:"DELETED"}]});
  });
  it("rejects foreign records even if another environment belongs to the principal",()=>{
    expect(projectEnvironments({environments:[valid,{
      ...valid,environment:{...valid.environment,tenant:"other",env_id:"secret"},
    }]},"acme")).toEqual({ok:false,code:"tenant_mismatch"});
  });
  it("does not fabricate an empty success when API002 data is missing or malformed",()=>{
    for(const data of [null,{}, {environments:null},{environments:[{}]},
      {environments:[{...valid,checkpoint:null}]},
      {environments:[{...valid,purge_pending:"false"}]},
      {environments:[{...valid,environment:{...valid.environment,generation:"2"}}]},
    ]) expect(projectEnvironments(data,"acme").ok).toBe(false);
  });
});
