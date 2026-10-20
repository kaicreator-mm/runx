#!/usr/bin/env node
/**
 * CQ00 read-only ADMIN baseline driver. It runs OUTSIDE the target Admin
 * process, so a synchronous /storage scan cannot block this driver's timer.
 * No product logic/credentials are printed, no mutation endpoint is invoked.
 *
 * node scripts/quality/cq00-admin-probe.mjs --base http://127.0.0.1:PORT
 * Set CQ00_TEST_ADMIN_TOKEN or CQ00_TEST_ADMIN_COOKIE in this separate test
 * process only. Use a disposable authenticated local Admin instance.
 */
import { performance } from "node:perf_hooks";
const args = process.argv.slice(2);
const get = (name, fallback) => {
  const index=args.indexOf("--" + name);
  return index<0 ? fallback : args[index+1];
};
const url = get("base", "");
const parsed = new URL(url);
if (parsed.protocol !== "http:" ||
    !["127.0.0.1", "[::1]", "::1"].includes(parsed.hostname) ||
    parsed.username || parsed.password || parsed.search || parsed.hash)
  throw Error("CQ00 admin probe requires an explicit HTTP loopback base URL");
const count=Number(get("count","30"));
const timeout=Number(get("timeout-ms","2500"));
if(!Number.isSafeInteger(count)||count<1||count>200||
   !Number.isSafeInteger(timeout)||timeout<100||timeout>10000)
  throw Error("CQ00 count/driver timeout out of permitted bounds");
const storagePath=get("storage-path","/storage");
const mePath=get("me-path","/api/v1/me");
if (![storagePath,mePath].every(s=>s.startsWith("/")&&!s.startsWith("//")&&!s.includes("\\")&&!s.includes("://")&&!s.includes("?")&&!s.includes("#")&&new URL(s,parsed).origin===parsed.origin))
  throw Error("only loopback absolute route paths are permitted; no query or redirect escape");
const headers={};
if(process.env.CQ00_TEST_ADMIN_TOKEN)
  headers.authorization="Bearer " + process.env.CQ00_TEST_ADMIN_TOKEN;
if(process.env.CQ00_TEST_ADMIN_COOKIE)
  headers.cookie=process.env.CQ00_TEST_ADMIN_COOKIE;
const pct=(nums,p)=>nums.length?[...nums].sort((a,b)=>a-b)[Math.max(0,Math.ceil(p*nums.length)-1)]:null;
const sleep=(ms)=>new Promise(r=>setTimeout(r,ms));
let storagePending=false, overlapped=0;
async function request(path) {
  const ac=new AbortController();
  const timer=setTimeout(()=>ac.abort("CQ00_EXTERNAL_TIMEOUT"),timeout);
  const start=performance.now();
  try {
    // No redirect to a non-local public URL, even if the Admin route sends one.
    const resp=await fetch(new URL(path,parsed),{method:"GET",headers,signal:ac.signal,redirect:"manual"});
    let bytes=0, truncated=false;
    if(resp.body){
      const reader=resp.body.getReader();
      try {
        for (;;) {
          const result=await reader.read();
          if(result.done)break;
          bytes+=result.value.byteLength;
          if(bytes>2*1024*1024){truncated=true;await reader.cancel();break;}
        }
      } finally {reader.releaseLock();}
    }
    return {elapsed_ms:Number((performance.now()-start).toFixed(3)),kind:"response",
      status:resp.status,body_bytes:bytes,body_truncated:truncated};
  }catch(e) {
    return {elapsed_ms:Number((performance.now()-start).toFixed(3)),kind:"error",
      error_name:e?.name||"Error"};
  }finally{clearTimeout(timer);}
}
async function sample(n) {
  const raw=[];
  for(let i=0;i<n;i++){
    if(storagePending)overlapped++;
    raw.push(await request(mePath));
    await sleep(5); // serial polling avoids flooding a blocked Admin
  }
  return raw;
}
const before=await sample(Math.min(5,count));
storagePending=true;
const storage=request(storagePath).finally(()=>{storagePending=false;});
const during=await sample(count);
const storageResult=await storage;
const after=await sample(Math.min(5,count));
const summarize=(records)=>({n:records.length,
  p50_ms:pct(records.map(x=>x.elapsed_ms),0.50),
  p95_ms:pct(records.map(x=>x.elapsed_ms),0.95),
  errors:records.filter(x=>x.kind==="error").length,
  statuses:[...new Set(records.map(x=>x.status).filter(x=>x!=null))].sort(),
  raw:records,
});
process.stdout.write(JSON.stringify({
  schema:"runx/cq00/admin-read-only-observation-v1",
  target:"loopback-only",storage_path:storagePath,me_path:mePath,
  external_driver_timeout_ms:timeout,overlapped_me_attempts:overlapped,
  storage:storageResult,before:summarize(before),during:summarize(during),
  after:summarize(after),
  interpretation:"UNFIXED_PRODUCT_OBSERVATION_NOT_CQ07_PASS",
  local_test_auth_only:true,
})+"\n");
