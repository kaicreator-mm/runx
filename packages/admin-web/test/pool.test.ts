import { afterEach,describe,expect,it,vi } from "vitest";
import { api,ApiFailure } from "../src/api.js";

afterEach(()=>vi.unstubAllGlobals());

describe("Admin-Web fixed pool JSON client",()=>{
  it("reads pool through same-origin JSON and never accepts HTML fallback",async()=>{
    const fetchMock=vi.fn(async()=>new Response(JSON.stringify({ok:true,nodes:[],
      observedAt:"2026-11-02T00:00:00Z"}),{status:200,
      headers:{"content-type":"application/json"}}));
    vi.stubGlobal("fetch",fetchMock);
    await expect(api.pool()).resolves.toMatchObject({ok:true,nodes:[]});
    expect(fetchMock).toHaveBeenCalledWith("/api/v2/admin/pool",
      expect.objectContaining({credentials:"same-origin",redirect:"error",cache:"no-store"}));
    vi.stubGlobal("fetch",vi.fn(async()=>new Response("<html>old admin</html>",{
      status:200,headers:{"content-type":"text/html"}})));
    await expect(api.pool()).rejects.toBeInstanceOf(ApiFailure);
  });
  it("sends only explicit node fields and CSRF with the POST body",async()=>{
    const fetchMock=vi.fn(async()=>new Response(JSON.stringify({ok:true,
      code:"registration_accepted",online:"unknown"}),{status:202,
      headers:{"content-type":"application/json"}}));
    vi.stubGlobal("fetch",fetchMock);
    const fields={_csrf:"csrf-secret",revision:"pool-register-json-v1",
      nodeId:"pool-2",cpu:"4",memoryGiB:"8",arch:"x86_64",region:"local"};
    await expect(api.registerPoolNode(fields)).resolves.toMatchObject({
      code:"registration_accepted",online:"unknown",
    });
    expect(fetchMock).toHaveBeenCalledWith("/api/v2/admin/pool/register",
      expect.objectContaining({method:"POST",body:JSON.stringify(fields)}));
  });
});
