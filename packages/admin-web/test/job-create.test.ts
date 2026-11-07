import { describe, expect, it } from "vitest";
import {
  JOB_FROM_REVISION_API_VERSION,
  buildJobFromRevisionRequest,
  parseAcceptedJobFromRevision,
  verifiedReadyRevision,
} from "../src/screens/jobs/create.js";

const revision = {
  runtime_revision: {
    revision_id: "runtime-rev-01",
    tenant: "tenant-a",
    state: "READY",
    publication: {
      complete: true,
      platform_verified: true,
      verified_at: "2026-11-04T10:00:00.000Z",
    },
  },
};

describe("Job-from-Revision Admin-Web admission form", () => {
  it("accepts only an exact tenant-bound, completely platform-verified READY revision", () => {
    const dotRevision = { runtime_revision: { ...revision.runtime_revision, revision_id: ".." } };
    expect(verifiedReadyRevision(dotRevision, "tenant-a", "..")).toBeNull();
    expect(verifiedReadyRevision(revision, "tenant-a", "runtime-rev-01")?.revision_id).toBe("runtime-rev-01");
    expect(verifiedReadyRevision(revision, "tenant-b", "runtime-rev-01")).toBeNull();
    expect(verifiedReadyRevision(revision, "tenant-a", "other-revision")).toBeNull();
    expect(verifiedReadyRevision({...revision, runtime_revision:{...revision.runtime_revision,state:"PENDING"}}, "tenant-a", "runtime-rev-01")).toBeNull();
    expect(verifiedReadyRevision({...revision, runtime_revision:{...revision.runtime_revision,publication:{...revision.runtime_revision.publication,complete:false}}}, "tenant-a", "runtime-rev-01")).toBeNull();
    expect(verifiedReadyRevision({...revision, runtime_revision:{...revision.runtime_revision,publication:{...revision.runtime_revision.publication,platform_verified:false}}}, "tenant-a", "runtime-rev-01")).toBeNull();
  });

  it("builds the strict versioned request with bounded argv and no client authority fields", () => {
    const result = buildJobFromRevisionRequest({
      revisionId:"runtime-rev-01", idempotencyKey:"ui-workload-key-1",
      cpu:"2", memoryGiB:"4", maxSeconds:"600", timeoutSeconds:"300",
      argv:"node\n--version",
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.request).toEqual({
      api_version:JOB_FROM_REVISION_API_VERSION,
      revision_id:"runtime-rev-01",
      idempotency_key:"ui-workload-key-1",
      compute:{cpu:2,memory_gib:4,max_seconds:600},
      execution:{command:["node","--version"],timeout_seconds:300,side_effects:"none",env:{},workdir:null},
      network:{},storage:{},
    });
    expect(Object.keys(result.request)).not.toContain("tenant");
    expect(Object.keys(result.request)).not.toContain("image");
    expect(Object.keys(result.request)).not.toContain("digest");
    expect(Object.keys(result.request)).not.toContain("role");
  });

  it("rejects malformed compute, unbounded argv and invalid revision/key values", () => {
    const base={revisionId:"runtime-rev-01",idempotencyKey:"key",cpu:"1",memoryGiB:"2",maxSeconds:"60",timeoutSeconds:"60",argv:"node"};
    expect(buildJobFromRevisionRequest({...base,cpu:"0"})).toMatchObject({ok:false,code:"invalid_compute"});
    expect(buildJobFromRevisionRequest({...base,argv:""})).toMatchObject({ok:false,code:"invalid_argv"});
    expect(buildJobFromRevisionRequest({...base,argv:Array.from({length:21},()=>"x").join("\n")})).toMatchObject({ok:false,code:"invalid_argv"});
    expect(buildJobFromRevisionRequest({...base,revisionId:"../foreign"})).toMatchObject({ok:false,code:"invalid_revision"});
    expect(buildJobFromRevisionRequest({...base,revisionId:"."})).toMatchObject({ok:false,code:"invalid_revision"});
    expect(buildJobFromRevisionRequest({...base,revisionId:".."})).toMatchObject({ok:false,code:"invalid_revision"});
    expect(buildJobFromRevisionRequest({...base,idempotencyKey:"x".repeat(129)})).toMatchObject({ok:false,code:"invalid_idempotency_key"});
  });

  it("accepts only the CP response bound to the submitted revision and idempotency key", () => {
    const accepted={
      api_version:JOB_FROM_REVISION_API_VERSION,revision_id:"runtime-rev-01",
      idempotency_key:"key",job_id:"job-01",fingerprint:"a".repeat(64),
      created:true,accepted_at:"2026-11-04T10:01:00.000Z",
    };
    expect(parseAcceptedJobFromRevision(accepted,{revisionId:"runtime-rev-01",idempotencyKey:"key"}))
      .toEqual({jobId:"job-01",created:true,acceptedAt:accepted.accepted_at});
    expect(parseAcceptedJobFromRevision({...accepted,job_id:""}, {revisionId:"runtime-rev-01",idempotencyKey:"key"})).toBeNull();
    expect(parseAcceptedJobFromRevision({...accepted,job_id:"../foreign"}, {revisionId:"runtime-rev-01",idempotencyKey:"key"})).toBeNull();
    expect(parseAcceptedJobFromRevision({...accepted,revision_id:"other"}, {revisionId:"runtime-rev-01",idempotencyKey:"key"})).toBeNull();
  });
});
