/** CQ09: two independent Admin CP transports share a whole-request deadline, not identity/retry. */
import { describe,expect,it,vi,afterEach } from "vitest";
import { CpClient,CpError } from "../src/cp-client.ts";
import { createApplicationAssertionTransport,resolveApplicationPrincipal } from "../src/application-api.ts";
import { withWholeRequestDeadline,RequestDeadlineExceeded } from "../src/transport/deadline.ts";

afterEach(()=>vi.useRealTimers());

const principal=resolveApplicationPrincipal({user:{id:17,username:"operator",role:"operator",tenant:"tenant-a"},via:"session"});
const applicationRequest=(method:"GET"|"POST")=>({
  method,path:"/api/v1/environments",body:method==="POST"?"{}":undefined,query:undefined,
  principal,effectiveTenant:"tenant-a",operationKey:"environment:list",
});
const makeApplication=(fetchImpl:typeof fetch)=>createApplicationAssertionTransport({
  baseUrl:"http://cp.internal",channel:{secret:"cq09-test-shared-secret-0123456789"},
  deadlineMs:10,fetchImpl,
});
const neverResponse=(signalCapture:AbortSignal[])=>async(_url:unknown,init?:RequestInit):Promise<Response>=>{
  if(init?.signal)signalCapture.push(init.signal);
  return new Promise<Response>(()=>{});
};

describe("CQ09 full-request deadlines",()=>{
  it("bounds noncooperative header waits and aborts; no second attempt",async()=>{
    vi.useFakeTimers();
    const signals:AbortSignal[]=[];
    const fetchStub=vi.fn(neverResponse(signals)) as unknown as typeof fetch;
    const cp=new CpClient("http://cp.internal",{fetchImpl:fetchStub,adminToken:"admin-secret",deadlineMs:10});
    const req=cp.listJobs({tenant:"tenant-a"});
    await vi.advanceTimersByTimeAsync(11);
    const error=await req.catch(e=>e);
    expect(error).toBeInstanceOf(CpError);
    expect((error as CpError).code).toBe("unavailable");
    expect(signals[0]?.aborted).toBe(true);
    expect(fetchStub).toHaveBeenCalledTimes(1);
  });

  it("does not treat a CP mutation deadline as definite failure or safe replay",async()=>{
    vi.useFakeTimers();
    const calls:AbortSignal[]=[];
    const fetchStub=vi.fn(neverResponse(calls)) as unknown as typeof fetch;
    const cp=new CpClient("http://cp.internal",{fetchImpl:fetchStub,deadlineMs:10});
    const req=cp.submitJob({idempotency_key:"job-1"});
    await vi.advanceTimersByTimeAsync(11);
    const error=await req.catch(e=>e);
    expect(error).toBeInstanceOf(CpError);
    expect((error as CpError).code).toBe("OUTCOME_UNKNOWN");
    expect((error as CpError).message).toContain("do not blindly retry");
    expect(fetchStub).toHaveBeenCalledTimes(1);
    expect(calls[0]?.aborted).toBe(true);
  });

  it("bounds the body even after headers arrive; JSON stubs ignoring abort cannot hang",async()=>{
    vi.useFakeTimers();
    const signals:AbortSignal[]=[];
    const bodyNever=new Promise<unknown>(()=>{});
    const stub=vi.fn(async(_url:unknown,init?:RequestInit)=>{
      if(init?.signal) signals.push(init.signal);
      return {ok:true,status:200,json:()=>bodyNever} as Response;
    }) as unknown as typeof fetch;
    const cp=new CpClient("http://cp.internal",{fetchImpl:stub,deadlineMs:10});
    const req=cp.getJob("job-1");
    await vi.advanceTimersByTimeAsync(11);
    expect((await req.catch(e=>e) as CpError).code).toBe("unavailable");
    expect(signals[0]?.aborted).toBe(true);
    expect(stub).toHaveBeenCalledTimes(1);
  });

  it("bounds slow error bodies without silently converting a timeout into a normal HTTP status",async()=>{
    vi.useFakeTimers();
    const stub=vi.fn(async()=>({ok:false,status:409,json:()=>new Promise(()=>{})} as unknown as Response)) as unknown as typeof fetch;
    const cp=new CpClient("http://cp.internal",{fetchImpl:stub,deadlineMs:10});
    const req=cp.registerPoolNode({});
    await vi.advanceTimersByTimeAsync(11);
    const error=await req.catch(e=>e) as CpError;
    expect(error.code).toBe("OUTCOME_UNKNOWN");
    expect(error.status).toBe(504);
    expect(stub).toHaveBeenCalledTimes(1);
  });

  it("returns OUTCOME_UNKNOWN/nonretryable when a signed mutation times out, without replay",async()=>{
    vi.useFakeTimers();
    const seen:AbortSignal[]=[];
    const stub=vi.fn(neverResponse(seen)) as unknown as typeof fetch;
    const transport=makeApplication(stub);
    const req=transport.invoke(applicationRequest("POST"));
    await vi.advanceTimersByTimeAsync(11);
    const result=await req;
    expect(result.status).toBe(503);
    expect(result.body).toMatchObject({ok:false,error:{code:"OUTCOME_UNKNOWN",retryable:false}});
    expect(stub).toHaveBeenCalledTimes(1);
    expect(seen[0]?.aborted).toBe(true);
  });

  it("returns typed unavailable for signed reads whose JSON body exceeds deadline",async()=>{
    vi.useFakeTimers();
    const stub=vi.fn(async()=>({status:200,json:()=>new Promise(()=>{})} as unknown as Response)) as unknown as typeof fetch;
    const transport=makeApplication(stub);
    const req=transport.invoke(applicationRequest("GET"));
    await vi.advanceTimersByTimeAsync(11);
    const response=await req;
    expect(response).toMatchObject({status:503,body:{ok:false,error:{code:"unavailable",retryable:true}}});
    expect(stub).toHaveBeenCalledTimes(1);
  });

  it("preserves original headers, assertion nonce envelope, statuses and early success timer cleanup",async()=>{
    vi.useFakeTimers();
    const cpFetch=vi.fn(async(_url:unknown,init?:RequestInit)=>{
      expect((init?.headers as Record<string,string>).authorization).toBe("Bearer admin-secret");
      expect(init?.signal).toBeInstanceOf(AbortSignal);
      return new Response(JSON.stringify({jobs:[]}),{status:200});
    }) as unknown as typeof fetch;
    const cp=new CpClient("http://cp.internal",{fetchImpl:cpFetch,adminToken:"admin-secret",deadlineMs:10});
    expect(await cp.listJobs()).toEqual({jobs:[]});
    await vi.advanceTimersByTimeAsync(11);
    expect(cpFetch).toHaveBeenCalledTimes(1);
    const appFetch=vi.fn(async(_url:unknown,init?:RequestInit)=>{
      const h=init?.headers as Record<string,string>;
      expect(h.authorization).toBeUndefined();
      expect(h["content-type"]).toBe("application/json");
      const envelope=JSON.parse(String(init?.body)) as Record<string,unknown>;
      expect(envelope.assertion).toBeTruthy();
      expect(envelope.principal).toBeTruthy();
      return new Response(JSON.stringify({ok:true,result:{accepted:true}}),{status:200});
    }) as unknown as typeof fetch;
    expect(await makeApplication(appFetch).invoke(applicationRequest("POST"))).toEqual({status:200,body:{ok:true,result:{accepted:true}}});
    await vi.advanceTimersByTimeAsync(11);
    expect(appFetch).toHaveBeenCalledTimes(1);
  });

  it("bounds work that ignores AbortSignal while returning a typed deadline error",async()=>{
    vi.useFakeTimers();
    const task=withWholeRequestDeadline(async()=>new Promise<never>(()=>{}),10);
    await vi.advanceTimersByTimeAsync(11);
    expect(await task.catch(e=>e)).toBeInstanceOf(RequestDeadlineExceeded);
  });
});
