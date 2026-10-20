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
});
