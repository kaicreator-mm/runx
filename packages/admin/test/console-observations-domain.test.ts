/** CQ06B direct oracles: facade forwards the seven domain projection modules as one function object each. */
import {describe,expect,it} from "vitest";
import * as facade from "../src/ui/console-observations.ts";
import {projectJobSummary} from "../src/ui/observations/domain-job.ts";
import {projectLocalStorageWalk} from "../src/ui/observations/domain-storage.ts";
import {projectNetworkProbe} from "../src/ui/observations/domain-network.ts";
import {projectReuseSource,REUSE_OWNER_PROVENANCE_W01_GATE} from "../src/ui/observations/domain-reuse.ts";
import {projectComputeCostObservation} from "../src/ui/observations/domain-compute.ts";
import {projectProviderStatus} from "../src/ui/observations/domain-provider.ts";
import {projectNodeImages,projectRuntimeRevisionDetail} from "../src/ui/observations/domain-images.ts";

describe("CQ06B domain-projector source extraction and single-owner facade",()=>{
  it("forwards all domain projection functions without wrappers or duplicate evaluators",()=>{
    expect(facade.projectJobSummary).toBe(projectJobSummary);
    expect(facade.projectLocalStorageWalk).toBe(projectLocalStorageWalk);
    expect(facade.projectNetworkProbe).toBe(projectNetworkProbe);
    expect(facade.projectReuseSource).toBe(projectReuseSource);
    expect(facade.projectComputeCostObservation).toBe(projectComputeCostObservation);
    expect(facade.projectProviderStatus).toBe(projectProviderStatus);
    expect(facade.projectNodeImages).toBe(projectNodeImages);
    expect(facade.projectRuntimeRevisionDetail).toBe(projectRuntimeRevisionDetail);
    expect(facade.REUSE_OWNER_PROVENANCE_W01_GATE).toBe(REUSE_OWNER_PROVENANCE_W01_GATE);
  });

  it("does not flatten failed job reads to empty-success or fabricated zero",()=>{
    const result=projectJobSummary({tenant:"tenant-a",outcome:{kind:"http_error",status:503}});
    expect(result.state).toBe("unavailable");
    expect(result.value).toBeNull();
    expect(JSON.stringify(result)).not.toContain('"jobs_total":0');
    const denied=projectJobSummary({tenant:"tenant-a",outcome:{kind:"http_error",status:403}});
    expect(denied.state).toBe("denied");
    expect(denied.value).toBeNull();
  });

  it("does not treat missing reuse owner evidence as measured cost savings",()=>{
    const result=projectReuseSource({ecosystem:"oci",tenant:"tenant-a",telemetry:null,configured:false,supported:false});
    expect(result.state).not.toBe("known");
    expect(JSON.stringify(result)).not.toContain('"saved_bytes":0');
  });

  it("does not permit false healthy claims from malformed timestamps",()=>{
    const result=facade.projectReadOutcome({
      objectId:"probe",ownerDomain:"network",source:"gateway",tenant:"tenant-a",
      outcome:{kind:"ok",value:{healthy:true},observedAt:"2037-10-21T00:00:00.000Z"},
      freshness:{now:"2026-10-21T00:00:00.000Z",maxAgeSeconds:60},
    });
    expect(result.state).toBe("unknown");
    expect(result.value).toBeNull();
  });

  it("denies unauthorized tenant joins even when both domain reads report KNOWN",()=>{
    const first=facade.projectReadOutcome({objectId:"A",ownerDomain:"domain",source:"owner",tenant:"t-a",outcome:{kind:"ok",value:{marker:"left"}}});
    const other=facade.projectReadOutcome({objectId:"B",ownerDomain:"domain",source:"owner",tenant:"t-b",outcome:{kind:"ok",value:{marker:"right"}}});
    const joined=facade.sensitiveJoinByTenant(first,other);
    expect(joined.state).toBe("denied");
    expect(joined.value).toBeNull();
    expect(JSON.stringify(joined)).not.toContain('"left"');
    expect(JSON.stringify(joined)).not.toContain('"right"');
  });
});
