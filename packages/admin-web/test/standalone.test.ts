import { describe,expect,it,vi,afterEach } from "vitest";
import { ApiFailure,requestJson } from "../src/api.js";
import { validateUiSchema } from "../src/form.js";
afterEach(()=>{vi.unstubAllGlobals();});
describe("Standalone Admin-Web API and schema",()=>{
  it("uses same-origin JSON, no cross-host/HTML fallthrough",async()=>{
    const fetchMock=vi.fn(async()=>new Response(JSON.stringify({ok:true}),{status:200,headers:{"content-type":"application/json"}}));
    vi.stubGlobal("fetch",fetchMock);
    await expect(requestJson("/api/v2/admin/bootstrap")).resolves.toEqual({ok:true});
    expect(fetchMock).toHaveBeenCalledWith("/api/v2/admin/bootstrap",expect.objectContaining({
      credentials:"same-origin",redirect:"error",cache:"no-store",
    }));
    await expect(requestJson("https://evil.example/api/v2/admin/bootstrap")).rejects.toBeInstanceOf(ApiFailure);
    await expect(requestJson("//evil.example/api/v2/admin/bootstrap")).rejects.toBeInstanceOf(ApiFailure);
  });
  it("rejects HTML success responses and typed JSON failures",async()=>{
    vi.stubGlobal("fetch",vi.fn(async()=>new Response("<html>redirect</html>",{status:200,
      headers:{"content-type":"text/html"}})));
    await expect(requestJson("/api/v2/admin/bootstrap")).rejects.toMatchObject({code:"non_json_response"});
    vi.stubGlobal("fetch",vi.fn(async()=>new Response(JSON.stringify({ok:false,error:{code:"unauthorized"}}),{
      status:401,headers:{"content-type":"application/json"}})));
    await expect(requestJson("/api/v2/admin/bootstrap")).rejects.toMatchObject({status:401,code:"unauthorized"});
  });
  it("rejects duplicate/unsafe, unknown-parent and cyclic conditional descriptors",()=>{
    expect(()=>validateUiSchema({id:"login",title:"Login",fields:[{name:"username",kind:"text",label:"Username"}]})).not.toThrow();
    for(const schema of [
      {id:"x",title:"Bad",fields:[{name:"a",kind:"text",label:"A"},{name:"a",kind:"text",label:"A"}]},
      {id:"x",title:"Bad",fields:[{name:"a-b",kind:"text",label:"A"}]},
      {id:"x",title:"Bad",fields:[{name:"token",kind:"text",label:"Token",visibleWhen:{field:"unknown",value:"true"}}]},
      {id:"x",title:"Bad",fields:[{name:"a",kind:"select",label:"A",options:[{value:"yes",label:"Yes"}],visibleWhen:{field:"a",value:"yes"}}]},
    ] as const){
      expect(()=>validateUiSchema(schema)).toThrow();
    }
  });
});
