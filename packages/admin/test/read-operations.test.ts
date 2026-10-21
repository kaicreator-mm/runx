/** CQ05C: operational GET extraction security/tenant invariants, no real host network/FS side effects. */
import { describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  createReadAuditHandler,
  createReadConsoleObservationsHandler,
  createReadNetworkHandler,
  createReadReportFileHandler,
  createReadReportsHandler,
  createReadStorageHandler,
  createReadSummaryHandler,
  type OperationsReadPorts,
} from "../src/routes/read-operations.ts";
import type { AuthCtx } from "../src/server.ts";

const viewer: AuthCtx = {
  user: {id:1,username:"viewer",role:"viewer",tenant:"tenant-a",disabled:false,created_at:""},
  csrf:"csrf",via:"session",
};
const admin: AuthCtx = {...viewer,user:{...viewer.user,role:"admin"}};
function response() {
  return {status:vi.fn().mockReturnThis(),type:vi.fn().mockReturnThis(),send:vi.fn().mockReturnThis()};
}
function ports(overrides: Partial<OperationsReadPorts> = {}): OperationsReadPorts {
  return {
    requireViewer: () => viewer,
    requireAdmin: () => admin,
    tenantFilter: auth => auth.user.tenant,
    cpError: () => "unavailable",
    listLeases: vi.fn(async()=>({leases:[]})),
    listJobs: vi.fn(async()=>({jobs:[]})),
    leaseTenant: l => l.tenant ?? "default",
    leaseCost:()=>({hourly:null,total:0,currency:"CNY",hours:0}),
    reportsDir:()=>"/tmp/does-not-exist-cq05c",
    listenerProbeUrl:()=>null,
    storageRoot:()=>"/does-not-exist-cq07a",
    effectiveTenant:()=>viewer.user.tenant,
    listAudit:()=>[],
    page:(_auth,_title,_active,body)=>body,
    ...overrides,
  };
}
function body(reply:ReturnType<typeof response>) {
  return String(reply.send.mock.calls.at(-1)?.[0] ?? "");
}

describe("CQ05C narrow operational/status GET handlers", () => {
  it("denied/anonymous requests return before CP, audit or filesystem reads on all seven routes", async () => {
    const listJobs=vi.fn(async()=>({jobs:[]}));
    const listLeases=vi.fn(async()=>({leases:[]}));
    const listAudit=vi.fn(()=>[]);
    const deny=ports({
      requireViewer:()=>undefined,requireAdmin:()=>undefined,
      listJobs,listLeases,listAudit,reportsDir:()=>{throw Error("filesystem inspection must not start");},
    });
    const req={params:{file:"sample.json"}} as never;
    for(const handler of [
      createReadNetworkHandler(deny),createReadStorageHandler(deny),createReadReportsHandler(deny),
      createReadReportFileHandler(deny),createReadAuditHandler(deny),
      createReadSummaryHandler(deny),createReadConsoleObservationsHandler(deny),
    ]) {
      const reply=response();
      await handler(req,reply as never);
      expect(reply.send).not.toHaveBeenCalled();
    }
    expect(listJobs).not.toHaveBeenCalled();
    expect(listLeases).not.toHaveBeenCalled();
    expect(listAudit).not.toHaveBeenCalled();
  });

  it("shows configured listener as UNKNOWN by default, without leaking foreign worker records", async () => {
    const listLeases = vi.fn(async()=>({leases:[
      {lease_id:"own-lease",state:"Active",provider:"local",resource_class:"small",resource_id:"OWN_WORKER",tenant:"tenant-a"},
      {lease_id:"other-lease",state:"Active",provider:"local",resource_class:"small",resource_id:"FOREIGN_WORKER",tenant:"tenant-b"},
    ]}));
    const reply = response();
    await createReadNetworkHandler(ports({listLeases,listenerProbeUrl:()=>null}))({} as never,reply as never);
    const html = body(reply);
    expect(reply.type).toHaveBeenCalledWith("text/html");
    expect(html).toContain("未配置（未知）");
    expect(html).toContain("OWN_WORKER");
    expect(html).not.toContain("FOREIGN_WORKER");
    expect(html).not.toContain("47.79.240.83");
    expect(html).not.toContain("172.17.0.62");
    expect(listLeases).toHaveBeenCalledOnce();
  });

  it("keeps the observations deployment-effective tenant guard before CP calls", async () => {
    const listJobs=vi.fn(async()=>({jobs:[]}));
    const missing=ports({effectiveTenant:()=>null,listJobs});
    const req={} as never;
    const reply1=response();
    await createReadConsoleObservationsHandler(missing)(req,reply1 as never);
    expect(reply1.status).toHaveBeenCalledWith(503);
    expect(reply1.send).toHaveBeenCalledWith({
      ok:false,error:{code:"unavailable",message:"deployment-effective tenant is not configured"},
    });
    expect(listJobs).not.toHaveBeenCalled();

    const reply2=response();
    await createReadConsoleObservationsHandler(ports({effectiveTenant:()=> "foreign",listJobs}))(req,reply2 as never);
    expect(reply2.status).toHaveBeenCalledWith(403);
    expect(reply2.send).toHaveBeenCalledWith({
      ok:false,error:{code:"forbidden",message:"deployment tenant mismatch"},
    });
    expect(listJobs).not.toHaveBeenCalled();
  });

  it("keeps audit admin-only and escapes audit strings when authorized", async () => {
    const listAudit=vi.fn(()=>[{at:"2026-10-20T00:00:00Z",actor:"<script>",action:"revoke",target:"object",detail:"<img>"}]);
    const denied=response();
    await createReadAuditHandler(ports({requireAdmin:()=>undefined,listAudit}))({} as never,denied as never);
    expect(listAudit).not.toHaveBeenCalled();
    const allowed=response();
    await createReadAuditHandler(ports({listAudit}))({} as never,allowed as never);
    expect(listAudit).toHaveBeenCalledOnce();
    expect(body(allowed)).toContain("&lt;script&gt;");
    expect(body(allowed)).not.toContain("<script>");
    expect(body(allowed)).toContain("&lt;img&gt;");
    expect(allowed.type).toHaveBeenCalledWith("text/html");
  });

  it("keeps status summary scoped to the server-owned authenticated tenant", async () => {
    const listJobs=vi.fn(async()=>({jobs:[
      {job_id:"1",state:"Running"},
      {job_id:"2",state:"Completed"},
    ]}));
    const result=await createReadSummaryHandler(ports({listJobs}))({} as never,response() as never);
    expect(listJobs).toHaveBeenCalledWith({tenant:"tenant-a"});
    expect(result).toMatchObject({jobs_total:2,by_state:{Running:1,Completed:1}});
  });

  it.skipIf(process.platform !== "linux")("retains reports missing-file 404 and original HTML behavior", async () => {
    const dir = mkdtempSync(join(tmpdir(), "runx-cq07b-report404-"));
    try {
      const reply=response();
      await createReadReportFileHandler(ports({reportsDir:()=>dir}))(
        {params:{file:"nope.json"}} as never,reply as never,
      );
      expect(reply.status).toHaveBeenCalledWith(404);
      expect(reply.type).toHaveBeenCalledWith("text/html");
      expect(body(reply)).toContain("报告不存在");
    } finally {
      rmSync(dir, {recursive:true,force:true});
    }
  });
});
