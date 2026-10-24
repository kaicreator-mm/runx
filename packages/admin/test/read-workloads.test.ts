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

describe("T06 F-G02 bounded job log reads", () => {
  const job = {
    job_id: "job-logs", state: "Running", created_at: "2026-10-20T00:00:00.000Z",
    spec: { job: { tenant: "tenant-one", idempotency_key: "k" } },
  };
  function detailCtx(getJobLogs: ReturnType<typeof vi.fn>) {
    return {
      requireViewer: () => own, requireOperator: () => own, tenantFilter: () => own.user.tenant,
      canOperate: () => false,
      page: (_auth: AuthCtx, _title: string, _active: string, body: string) => body,
      csrfField: () => "<CSRF>", cpError: String,
      getJob: vi.fn(async () => ({ job })),
      getJobLogs, getJobEvidence: vi.fn(async () => undefined),
      getJobArtifacts: vi.fn(async () => undefined),
      listLeases: async () => [], leaseTenant: () => own.user.tenant,
      leaseCost: () => ({ hourly: null, total: 0, currency: "CNY", hours: 0 }),
      sshAccessAvailable: () => false, webSshAvailable: () => false,
      providers: () => [], submitDefaults: () => ({ provider: "", regions: [] }),
      errFlash: () => "", page403: () => "<forbidden>", estimatedCost: () => null,
      jobSteps: () => "",
    };
  }
  const reply = () => ({ status: vi.fn().mockReturnThis(), type: vi.fn().mockReturnThis(), send: vi.fn().mockReturnThis() });

  it("first window fetches from the beginning (cursor omitted, seq 0 included) with the server-fixed limit", async () => {
    const { createReadJobDetailHandler, JOB_LOG_PAGE_LIMIT } = await import("../src/routes/read-workloads.ts");
    const getJobLogs = vi.fn(async () => ({
      logs: Array.from({ length: JOB_LOG_PAGE_LIMIT }, (_, i) => ({ seq: i, stream: "stdout", text: `l${i}`, at: "2026-10-20T00:00:01Z" })),
    }));
    const handler = createReadJobDetailHandler(detailCtx(getJobLogs) as never);
    await handler({ params: { id: "job-logs" }, query: {} } as never, reply() as never);
    // The store predicate is `seq > after_seq` (log seqs are 0-based): a
    // literal 0 on the FIRST window would silently skip seq 0 — the first
    // fetch must omit the cursor so CP returns from the very beginning.
    expect(getJobLogs).toHaveBeenCalledWith("job-logs", undefined, JOB_LOG_PAGE_LIMIT);
  });

  it("passes the validated after_seq continuation cursor and falls back to the beginning on hostile ones", async () => {
    const { createReadJobDetailHandler, JOB_LOG_PAGE_LIMIT } = await import("../src/routes/read-workloads.ts");
    const getJobLogs = vi.fn(async () => ({ logs: [] }));
    const handler = createReadJobDetailHandler(detailCtx(getJobLogs) as never);
    await handler({ params: { id: "job-logs" }, query: { after_seq: "41" } } as never, reply() as never);
    // A present cursor is a real boundary: seq > 41.
    expect(getJobLogs).toHaveBeenCalledWith("job-logs", 41, JOB_LOG_PAGE_LIMIT);
    // Cursor 0 is also a REAL boundary (second window after seq 0) — sent as-is.
    const getJobLogsZero = vi.fn(async () => ({ logs: [] }));
    const handlerZero = createReadJobDetailHandler(detailCtx(getJobLogsZero) as never);
    await handlerZero({ params: { id: "job-logs" }, query: { after_seq: "0" } } as never, reply() as never);
    expect(getJobLogsZero).toHaveBeenCalledWith("job-logs", 0, JOB_LOG_PAGE_LIMIT);

    // Hostile/garbage cursors fall back to the beginning (cursor omitted) —
    // they never reach the CP unvalidated.
    const getJobLogs2 = vi.fn(async () => ({ logs: [] }));
    const handler2 = createReadJobDetailHandler(detailCtx(getJobLogs2) as never);
    await handler2({ params: { id: "job-logs" }, query: { after_seq: "-5" } } as never, reply() as never);
    expect(getJobLogs2).toHaveBeenCalledWith("job-logs", undefined, JOB_LOG_PAGE_LIMIT);
    const getJobLogs3 = vi.fn(async () => ({ logs: [] }));
    const handler3 = createReadJobDetailHandler(detailCtx(getJobLogs3) as never);
    await handler3({ params: { id: "job-logs" }, query: { after_seq: "99999999999999999999" } } as never, reply() as never);
    expect(getJobLogs3).toHaveBeenCalledWith("job-logs", undefined, JOB_LOG_PAGE_LIMIT);
  });

  it("renders the incremental follow cursor and history pager links", async () => {
    const { createReadJobDetailHandler, JOB_LOG_PAGE_LIMIT } = await import("../src/routes/read-workloads.ts");
    const fullPage = Array.from({ length: JOB_LOG_PAGE_LIMIT }, (_, i) => ({
      seq: i + 7, stream: "stdout", text: `l${i}`, at: "2026-10-20T00:00:01Z",
    }));
    const getJobLogs = vi.fn(async () => ({ logs: fullPage }));
    const handler = createReadJobDetailHandler(detailCtx(getJobLogs) as never);
    const r = reply();
    await handler({ params: { id: "job-logs" }, query: { after_seq: "6" } } as never, r as never);
    const html = String(r.send.mock.calls[0]?.[0]);
    // Cursor for the 3s incremental follow (next poll fetches only seq > 206).
    expect(html).toContain('data-last-seq="206"');
    // Full page => next-window link. With the `seq > after_seq` predicate the
    // correct continuation is the LAST SEQ itself: after_seq=206 returns
    // seq 207.. — after_seq=207 would skip seq 207 (off-by-one).
    expect(html).toContain(`/jobs/job-logs?after_seq=206`);
    expect(html).not.toContain(`/jobs/job-logs?after_seq=207`);
    // Continuing from after_seq=6: the previous window (−194..6] starts at the
    // beginning, so the older link is the plain first page (after_seq=0 would
    // skip seq 0).
    expect(html).toContain(`href="/jobs/job-logs">`);
    expect(html).not.toContain(`after_seq=0`);
    // Follow marker text is preserved (existing consumer/page contract).
    expect(html).toContain("data-follow=");
    expect(html).toContain("3 秒");
  });

  it("older window deep in history links after_seq = cursor - limit (boundary preserved)", async () => {
    const { createReadJobDetailHandler, JOB_LOG_PAGE_LIMIT } = await import("../src/routes/read-workloads.ts");
    const fullPage = Array.from({ length: JOB_LOG_PAGE_LIMIT }, (_, i) => ({
      seq: i + 251, stream: "stdout", text: `l${i}`, at: "2026-10-20T00:00:01Z",
    }));
    const getJobLogs = vi.fn(async () => ({ logs: fullPage }));
    const handler = createReadJobDetailHandler(detailCtx(getJobLogs) as never);
    const r = reply();
    await handler({ params: { id: "job-logs" }, query: { after_seq: "250" } } as never, r as never);
    const html = String(r.send.mock.calls[0]?.[0]);
    // Window (250, 450]; the previous window is (50, 250] => after_seq=50.
    expect(html).toContain(`/jobs/job-logs?after_seq=50`);
    expect(html).toContain('data-last-seq="450"');
  });

  it("no next-window link when the returned page is not full (tail reached)", async () => {
    const { createReadJobDetailHandler } = await import("../src/routes/read-workloads.ts");
    const getJobLogs = vi.fn(async () => ({ logs: [{ seq: 0, stream: "stdout", text: "only", at: "2026-10-20T00:00:01Z" }] }));
    const handler = createReadJobDetailHandler(detailCtx(getJobLogs) as never);
    const r = reply();
    await handler({ params: { id: "job-logs" }, query: {} } as never, r as never);
    const html = String(r.send.mock.calls[0]?.[0]);
    expect(html).toContain('data-last-seq="0"');
    expect(html).not.toContain("/jobs/job-logs?after_seq=");
  });

  it("end-to-end walk (CpClient + handler cursor/links): every entry exactly once, no gap, no overlap", async () => {
    const { createReadJobDetailHandler, JOB_LOG_PAGE_LIMIT } = await import("../src/routes/read-workloads.ts");
    const { CpClient } = await import("../src/cp-client.ts");
    // 550 entries with JOB_LOG_PAGE_LIMIT=200 => windows [0..199][200..399][400..549].
    const TOTAL = 550;
    const all = Array.from({ length: TOTAL }, (_, seq) => ({
      seq, stream: "stdout", text: `line-${seq}`, at: "2026-10-20T00:00:01Z",
    }));
    // CP-accurate backing store: the wire contract `seq > after_seq`, capped
    // at the page limit, ascending (predicate pinned at HTTP level by the
    // control-plane api.test.ts multi-page walk).
    const cpStorePage = (afterSeq: number | undefined, limit: number) =>
      all.filter((l) => afterSeq === undefined ? true : l.seq > afterSeq).slice(0, limit);
    const fetchStub = (async (url: unknown) => {
      const u = String(url);
      const m = /[?&]after_seq=(\d+)/.exec(u);
      const lm = /[?&]limit=(\d+)/.exec(u);
      const logs = cpStorePage(m ? Number(m[1]) : undefined, lm ? Number(lm[1]) : 200);
      return new Response(JSON.stringify({ logs }), { status: 200, headers: { "content-type": "application/json" } });
    }) as unknown as typeof fetch;
    const cp = new CpClient("http://cp-stub", { fetchImpl: fetchStub });
    const getJobLogs = vi.fn((id: string, afterSeq?: number, limit?: number) => cp.getJobLogs(id, afterSeq, limit));
    const handler = createReadJobDetailHandler(detailCtx(getJobLogs) as never);

    const seen: number[] = [];
    const pages: { cursor: string; newerLinkCursor: string | null }[] = [];
    let query: Record<string, string> = {}; // first window: no cursor
    for (let page = 0; page < 10; page++) {
      const r = reply();
      await handler({ params: { id: "job-logs" }, query } as never, r as never);
      const html = String(r.send.mock.calls[0]?.[0]);
      const cursor = /data-last-seq="([^"]*)"/.exec(html)?.[1];
      const newerHref = /href="\/jobs\/job-logs\?after_seq=(\d+)">更新/.exec(html);
      pages.push({ cursor: cursor ?? "<absent>", newerLinkCursor: newerHref?.[1] ?? null });
      for (const m of html.matchAll(/line-(\d+)</g)) seen.push(Number(m[1]));
      if (!newerHref) break;
      // The browser follows the rendered link: subsequent request behavior
      // is driven by the HTML cursor itself, not by test-side arithmetic.
      query = { after_seq: newerHref[1] ?? "" };
    }

    // Exact coverage: every log entry appears exactly once, in order, across
    // page boundaries — no gap (200/400 present), no overlap (no duplicates).
    expect(seen).toEqual(Array.from({ length: TOTAL }, (_, i) => i));
    // On every full page the newer link targets exactly the rendered cursor
    // (continuation = last seq under `seq > after_seq`).
    for (const p of pages) {
      if (p.newerLinkCursor !== null) expect(p.newerLinkCursor).toBe(p.cursor);
    }
    expect(pages).toHaveLength(3);
    expect(pages[0]).toMatchObject({ cursor: "199", newerLinkCursor: "199" });
    expect(pages[1]).toMatchObject({ cursor: "399", newerLinkCursor: "399" });
    expect(pages[2]!.newerLinkCursor).toBeNull(); // tail page: no newer link
  });
});

describe("T06 F-G02 CpClient bounded incremental log fetches", () => {
  it("sends after_seq and an explicit bounded limit; absent cursor = beginning, hostile inputs clamped", async () => {
    const { CpClient } = await import("../src/cp-client.ts");
    const urls: string[] = [];
    const fetchStub = (async (url: unknown) => {
      urls.push(String(url));
      return new Response(JSON.stringify({ logs: [] }), { status: 200, headers: { "content-type": "application/json" } });
    }) as unknown as typeof fetch;
    const cp = new CpClient("http://cp-stub", { fetchImpl: fetchStub });

    await cp.getJobLogs("job-1", 41, 200);
    expect(urls[0]).toContain("/v1/jobs/job-1/logs?after_seq=41&limit=200");

    // Over-large limit is clamped client-side to the CP-agreed maximum.
    // Cursor 0 is a REAL boundary under `seq > after_seq` — sent as-is.
    await cp.getJobLogs("job-1", 0, 1000000);
    expect(urls[1]).toBe("http://cp-stub/v1/jobs/job-1/logs?after_seq=0&limit=1000");

    // Garbage cursor/limit fall back to bounded defaults instead of being
    // forwarded unvalidated: cursor omitted entirely (beginning), CP default
    // limit applies server-side.
    await cp.getJobLogs("job-1", -9, Number.NaN);
    expect(urls[2]).toBe("http://cp-stub/v1/jobs/job-1/logs");

    // Default call (existing consumer shape) = first window from the very
    // beginning (seq 0 included), bounded by the CP default limit.
    await cp.getJobLogs("job-1");
    expect(urls[3]).toBe("http://cp-stub/v1/jobs/job-1/logs");
  });
});
