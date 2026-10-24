/** CQ06A: extracted pure modules retain one facade identity and fail-closed semantics. */
import { describe, expect, it } from "vitest";
import {
  projectReadOutcome, redactCredentialMaterial, redactSecretMaterial,
  transportErrorCode, sensitiveJoinByTenant, projectJobSummary,
} from "../src/ui/console-observations.ts";
import { projectReadOutcome as projectFromCore, sensitiveJoinByTenant as joinFromCore } from "../src/ui/observations/core.ts";
import { redactSecretMaterial as redactFromModule, transportErrorCode as codeFromModule } from "../src/ui/observations/redaction.ts";
import { OWNER_DOMAIN_JOB_SUMMARY } from "../src/ui/observations/types.ts";
import { OWNER_DOMAIN_JOB_SUMMARY as ownerFromFacade } from "../src/ui/console-observations.ts";

const now="2026-10-20T12:00:00.000Z";
function one(tenant: string|null, value: unknown) {
  return projectReadOutcome({
    objectId:"job-1",ownerDomain:"job_summary",source:"control-plane:/v1/jobs",tenant,
    outcome:{kind:"ok" as const,value,observedAt:"2026-10-20T11:59:59.000Z"},
    freshness:{now,maxAgeSeconds:60},
  });
}
describe("CQ06A pure output module extraction", () => {
  it("preserves the single exported function/value identities through the facade", () => {
    expect(projectReadOutcome).toBe(projectFromCore);
    expect(sensitiveJoinByTenant).toBe(joinFromCore);
    expect(redactSecretMaterial).toBe(redactFromModule);
    expect(transportErrorCode).toBe(codeFromModule);
    expect(ownerFromFacade).toBe(OWNER_DOMAIN_JOB_SUMMARY);
  });

  it("does not echo credentials in projected string leaves, key names or provenance", () => {
    const input={
      "Authorization: Bearer abc123456789": "content",
      api_key:"secret456789",
      nested:{"token=abc123456789": "untouched",header:"Bearer abc123456789"},
      url:"https://user:pass@example.com?token=abc123456789",
    };
    const projected=one("tenant=secret12345678",input);
    const json=JSON.stringify(projected);
    expect(projected.state).toBe("known");
    for(const secret of ["abc123456789","secret456789","user:pass","token=abc123456789"]) {
      expect(json).not.toContain(secret);
    }
    expect(json).toContain("[REDACTED]");
    expect(redactCredentialMaterial("Authorization: Bearer abc123456789")).not.toContain("abc123456789");
    expect((redactSecretMaterial({api_key:"secret456789"}) as {api_key:string}).api_key).toBe("[REDACTED]");
  });

  it("uses a finite transport error taxonomy, never attacker-defined ERR_*", () => {
    expect(transportErrorCode("ERR_API_KEY_0123456789")).toBe("transport_error");
    expect(transportErrorCode("socket ECONNRESET")).toBe("ECONNRESET");
    const failed=projectReadOutcome({objectId:"x",ownerDomain:"job_summary",
      source:"source",tenant:"tenant-a",
      outcome:{kind:"transport_error" as const,message:"Authorization: Bearer abc123456789 ERR_API_KEY_0123456789"}});
    expect(failed.state).toBe("unavailable");
    expect(failed.value).toBeNull();
    expect(JSON.stringify(failed)).not.toContain("abc123456789");
    expect(JSON.stringify(failed)).not.toContain("ERR_API_KEY_0123456789");
    expect(projectReadOutcome({objectId:"x",ownerDomain:"job_summary",source:"source",tenant:"tenant-a",
      outcome:{kind:"http_error" as const,status:403}}).state).toBe("denied");
  });

  it("rejects untrusted or stale evidence and does not invent empty-success after failure", () => {
    expect(one("tenant-a",{ok:true}).state).toBe("known");
    expect(projectReadOutcome({objectId:"x",ownerDomain:"job_summary",source:"source",tenant:"tenant-a",
      outcome:{kind:"ok" as const,value:[],observedAt:"bad-stamp"}}).state).toBe("unknown");
    expect(projectReadOutcome({objectId:"x",ownerDomain:"job_summary",source:"source",tenant:"tenant-a",
      outcome:{kind:"ok" as const,value:{healthy:true},observedAt:"2026-10-21T00:00:00.000Z"},
      freshness:{now,maxAgeSeconds:60}}).state).toBe("unknown");
    expect(projectReadOutcome({objectId:"x",ownerDomain:"job_summary",source:"source",tenant:"tenant-a",
      outcome:{kind:"ok" as const,value:{healthy:true},observedAt:"2026-10-19T00:00:00.000Z"},
      freshness:{now,maxAgeSeconds:60}}).state).toBe("stale");
    const incomplete=projectJobSummary({tenant:"tenant-a",outcome:{kind:"ok",value:[]},maxAgeSeconds:60});
    expect(incomplete.state).toBe("unknown");
    expect(incomplete.value).toBeNull();
    expect(incomplete.detail).toContain("FRESHNESS_WINDOW_INCOMPLETE");
    const down=projectJobSummary({tenant:"tenant-a",outcome:{kind:"transport_error",message:"ECONNRESET"},maxAgeSeconds:60});
    expect(down.state).toBe("unavailable");
    expect(down.value).toBeNull();
  });

  it("sensitive join discloses neither value when tenant proof is missing or mismatched", () => {
    const first=one("tenant-a",{secret:"one"});
    const foreign=one("tenant-b",{secret:"two"});
    for(const other of [foreign,one(null,{secret:"two"})]) {
      const joined=sensitiveJoinByTenant(first,other);
      expect(joined.state).toBe("denied");
      expect(joined.value).toBeNull();
      expect(JSON.stringify(joined)).not.toContain('"one"');
      expect(JSON.stringify(joined)).not.toContain('"two"');
    }
    expect(sensitiveJoinByTenant(first,one("tenant-a",{count:2})).state).toBe("known");
  });

  it("keeps exact wire-shape keys of generic read observation", () => {
    const observation=one("tenant-a",{count:1});
    expect(Object.keys(observation)).toEqual(["object_id","owner_domain","state","value","detail","provenance"]);
    expect(Object.keys(observation.provenance)).toEqual(["source","tenant","observed_at","source_reliability"]);
  });
});
