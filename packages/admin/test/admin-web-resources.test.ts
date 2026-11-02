import { describe, expect, it } from "vitest";
import { projectTenantLeases } from "../src/services/lease-projection.ts";

describe("Admin JSON resources: tenant-safe CP lease projection",()=>{
  const tenant="owner-a";
  const same={lease_id:"l-1",state:"Bound",tenant,provider:"aliyun",
    resource_class:"ecs",region:"cn-hongkong",expires_at:"2026-11-01T00:00:00Z"};
  it("returns current owner's real data and hides other tenants",()=>{
    expect(projectTenantLeases({leases:[same,{...same,tenant:"other",lease_id:"secret-foreign"}]},tenant))
      .toEqual({ok:true,leases:[{id:"l-1",state:"Bound",provider:"aliyun",
        resourceClass:"ecs",region:"cn-hongkong",expiresAt:"2026-11-01T00:00:00Z"}]});
    expect(projectTenantLeases({leases:[]},tenant)).toEqual({ok:true,leases:[]});
  });
  it("does not turn unavailable CP or malformed ownerless rows into empty success",()=>{
    for(const input of [null,{}, {leases:null},{leases:[null]},{leases:[{...same,tenant:null}]},
      {leases:[{...same,tenant:""}]}])expect(projectTenantLeases(input,tenant).ok).toBe(false);
    expect(projectTenantLeases({leases:[same]},"")).toMatchObject({ok:false});
    expect(projectTenantLeases({leases:[{...same,region:123}]},tenant)).toEqual({ok:false,code:"invalid_cp_response"});
  });
  it("never exposes foreign lease metadata even if malformed but owner is known",()=>{
    const result=projectTenantLeases({leases:[{tenant:"other",resource_id:"secret-instance"}]},tenant);
    expect(result).toEqual({ok:true,leases:[]});
  });
});
