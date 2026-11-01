import {afterEach,describe,expect,it,vi} from "vitest";
import {api,ApiFailure} from "../src/api.js";
afterEach(()=>vi.unstubAllGlobals());
describe("standalone Admin-Web job detail client",()=>{
  it("requests tenant-verified detail/log APIs only through same-origin JSON",async()=>{
    const fetchMock=vi.fn(async()=>new Response(JSON.stringify({ok:true,job:{id:"job.7",state:"Running"},
      canCancel:true,observedAt:"2026-11-02T00:00:00Z"}),{
      status:200,headers:{"content-type":"application/json"}}));
    vi.stubGlobal("fetch",fetchMock);
    await expect(api.jobDetail("job.7")).resolves.toMatchObject({ok:true,job:{id:"job.7"}});
    expect(fetchMock).toHaveBeenCalledWith("/api/v2/admin/jobs/job%2E7",
      expect.objectContaining({credentials:"same-origin",redirect:"error",cache:"no-store"}));
    await api.jobLogs("job.7",0);
    expect(fetchMock).toHaveBeenCalledWith("/api/v2/admin/jobs/job%2E7/logs?after_seq=0",
      expect.objectContaining({method:"GET"}));
  });
  it("sends cancellation expected state and CSRF in body, never as URL parameters",async()=>{
    const fetchMock=vi.fn(async()=>new Response(JSON.stringify({ok:true,accepted:true,
      code:"cancellation_requested"}),{status:202,headers:{"content-type":"application/json"}}));
    vi.stubGlobal("fetch",fetchMock);
    await expect(api.cancelJob("job-7","csrf-secret","Running")).resolves.toMatchObject({accepted:true});
    expect(fetchMock).toHaveBeenCalledWith("/api/v2/admin/jobs/job-7/cancel",
      expect.objectContaining({method:"POST",
        body:JSON.stringify({_csrf:"csrf-secret",expectedState:"Running"})}));
    expect(fetchMock.mock.calls[0]?.[0]).not.toContain("csrf-secret");
    vi.stubGlobal("fetch",vi.fn(async()=>new Response("<html>legacy</html>",{
      status:200,headers:{"content-type":"text/html"}})));
    await expect(api.jobDetail("job-7")).rejects.toBeInstanceOf(ApiFailure);
  });
});
