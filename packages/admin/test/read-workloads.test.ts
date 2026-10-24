/** CQ05B narrow GET /jobs split: auth before read, route equivalence and tenant pin. */
import { describe, expect, it, vi } from "vitest";
import { createReadJobsHandler } from "../src/routes/read-workloads.ts";
import type { AuthCtx } from "../src/server.ts";

const own: AuthCtx = {
  user: { id: 1, username: "viewer", role: "viewer", tenant: "tenant-one", disabled: false, created_at: "" },
  csrf: "csrf1",
  via: "session",
};
describe("CQ05B workload read handler", () => {
  it("rejects unauthenticated request with zero upstream CP calls", async () => {
    const listJobs=vi.fn(async () => ({jobs:[]}));
    const handler=createReadJobsHandler(
      {listJobs},
      {requireViewer:()=>undefined,tenantFilter:()=>own.user.tenant,canOperate:()=>false},
      {page:()=>"",csrfField:()=>"",cpError:String},
    );
    const reply={type:vi.fn().mockReturnThis(),send:vi.fn().mockReturnThis()};
    await handler({query:{state:"Running"}} as never,reply as never);
    expect(listJobs).not.toHaveBeenCalled();
    expect(reply.send).not.toHaveBeenCalled();
  });

  it("passes only authenticated tenant to source and keeps HTML escaping/filters", async () => {
    const listJobs=vi.fn(async () => ({jobs:[{
      job_id:"job-1",state:"Running",created_at:"2026-10-20T00:00:00.000Z",
      spec:{job:{idempotency_key:"<script>" }},result:null,
    }]}));
    const handler=createReadJobsHandler(
      {listJobs},
      {requireViewer:()=>own,tenantFilter:()=>own.user.tenant,canOperate:()=>false},
      {page:(_auth,_title,_active,html)=>html,csrfField:()=>"<CSRF>",cpError:String},
    );
    const reply={type:vi.fn().mockReturnThis(),send:vi.fn().mockReturnThis()};
    await handler({query:{tenant:"foreign",state:"Running"}} as never,reply as never);
    expect(listJobs).toHaveBeenCalledWith({state:"Running",tenant:"tenant-one"});
    const rendered=String(reply.send.mock.calls[0]?.[0]);
    expect(rendered).toContain("&lt;script&gt;");
    expect(rendered).not.toContain("<script>");
    expect(rendered).not.toContain('method="post"');
    expect(reply.type).toHaveBeenCalledWith("text/html");
  });

  it("rejects foreign job detail before logs, evidence and artifacts fan-out", async () => {
    const { createReadJobDetailHandler }=await import("../src/routes/read-workloads.ts");
    const getJob=vi.fn(async()=>({job:{job_id:"job-foreign",state:"Running",spec:{job:{tenant:"foreign"}}}}));
    const getJobLogs=vi.fn(async()=>({logs:[]}));
    const getJobEvidence=vi.fn(async()=>({decision:{}}));
    const getJobArtifacts=vi.fn(async()=>({artifacts:[]}));
    const handler=createReadJobDetailHandler({
      requireViewer:()=>own,requireOperator:()=>own,tenantFilter:()=>own.user.tenant,canOperate:()=>false,
      page:()=>"",csrfField:()=>"",cpError:String,getJob,getJobLogs,getJobEvidence,getJobArtifacts,
      listLeases:async()=>[],leaseTenant:()=>own.user.tenant,
      leaseCost:()=>({hourly:null,total:0,currency:"CNY",hours:0}),
      sshAccessAvailable:()=>false,webSshAvailable:()=>false,
      providers:()=>[],submitDefaults:()=>({provider:"",regions:[]}),errFlash:()=>"",
      page403:()=>"<forbidden>",estimatedCost:()=>null,jobSteps:()=>"",
    });
    const reply={status:vi.fn().mockReturnThis(),type:vi.fn().mockReturnThis(),send:vi.fn().mockReturnThis()};
    await handler({params:{id:"job-foreign"}} as never,reply as never);
    expect(reply.status).toHaveBeenCalledWith(403);
    expect(reply.send).toHaveBeenCalledWith("<forbidden>");
    expect(getJob).toHaveBeenCalledOnce();
    expect(getJobLogs).not.toHaveBeenCalled();
    expect(getJobEvidence).not.toHaveBeenCalled();
    expect(getJobArtifacts).not.toHaveBeenCalled();
  });


  it("reads provider and SSH capability live on successive GET requests", async () => {
    const { createReadNewJobHandler, createReadLeasesHandler } = await import("../src/routes/read-workloads.ts");
    const admin: AuthCtx = { ...own, user: { ...own.user, role: "admin" } };
    let providers = [{ name: "provider-old", real: true }];
    let sshEnabled = false;
    const ctx = {
      requireViewer: () => admin,
      requireOperator: () => admin,
      tenantFilter: () => admin.user.tenant,
      canOperate: () => true,
      page: (_auth: AuthCtx, _title: string, _active: string, body: string) => body,
      csrfField: () => '<input name="_csrf">',
      cpError: String,
      getJob: async () => undefined,
      getJobLogs: async () => [],
      getJobEvidence: async () => null,
      getJobArtifacts: async () => [],
      listLeases: async () => ({leases:[]}),
      leaseTenant: () => admin.user.tenant,
      leaseCost: () => ({hourly:null,total:0,currency:"CNY",hours:0}),
      sshAccessAvailable: () => sshEnabled,
      webSshAvailable: () => false,
      sshKeys: () => undefined,
      providers: () => providers,
      submitDefaults: () => ({provider:"",regions:[]}),
      errFlash: () => "",
      page403: () => "forbidden",
      estimatedCost: () => null,
      jobSteps: () => "",
    };
    const newJob = createReadNewJobHandler(ctx);
    const leases = createReadLeasesHandler(ctx);
    const response = () => ({type:vi.fn().mockReturnThis(),send:vi.fn().mockReturnThis()});
    const req = {query:{}} as never;
    const first = response();
    await newJob(req,first as never);
    expect(String(first.send.mock.calls[0]?.[0])).toContain('value="provider-old"');
    const firstLeases = response();
    await leases(req,firstLeases as never);
    expect(String(firstLeases.send.mock.calls[0]?.[0])).not.toContain("SSH ▸：临时放行 SSH");

    providers = [{name:"provider-new",real:true}];
    sshEnabled = true;
    const second = response();
    await newJob(req,second as never);
    const html = String(second.send.mock.calls[0]?.[0]);
    expect(html).toContain('value="provider-new"');
    expect(html).not.toContain('value="provider-old"');
    const secondLeases = response();
    await leases(req,secondLeases as never);
    expect(String(secondLeases.send.mock.calls[0]?.[0])).toContain("SSH ▸：临时放行 SSH");
  });

});
