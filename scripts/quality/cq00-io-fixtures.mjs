/**
 * CQ00 isolated IO fixtures for the unfixed Admin baseline.
 * No live paths, cloud addresses, secrets, or product mutations.
 * Import this from scripts/quality/cq00-io.test.ts or a local validator driver.
 */
import { mkdtemp, mkdir, writeFile, rm, symlink, chmod, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { createServer } from "node:http";
import { once } from "node:events";
import { performance } from "node:perf_hooks";

const allowedCounts = new Set([0, 1000, 10000, 10001]);
function guardedInside(root, path) {
  const full = resolve(path);
  if (!full.startsWith(resolve(root) + sep)) throw Error("CQ00 isolation breach");
  return full;
}
/** A generated fixture owns its unique temp directory; never accepts a user path. */
export async function makeIsolatedFsFixture({ entries = 1000, depth = 33, reports = 100 } = {}) {
  if (!allowedCounts.has(entries) || !Number.isInteger(depth) || depth < 0 || depth > 33 ||
      !Number.isInteger(reports) || reports < 0 || reports > 100)
    throw Error("CQ00 fixture dimensions must be within frozen validation matrix");
  const root = await mkdtemp(join(tmpdir(), "runx-cq00-io-"));
  const data = join(root, "data");
  const reportDir = join(root, "reports");
  let permission = null;
  let link = null;
  try {
    await mkdir(data); await mkdir(reportDir);
    const start = performance.now();
    for (let i = 0; i < entries; i++) {
      const name = guardedInside(root, join(data, "entry-" + String(i).padStart(5, "0")));
      await writeFile(name, "cq00 synthetic fixture; no secrets\n");
    }
    let nested = data;
    for (let i = 0; i < depth; i++) {
      nested = guardedInside(root, join(nested, "level-" + i));
      await mkdir(nested);
    }
    for (let i = 0; i < reports; i++)
      await writeFile(guardedInside(root,join(reportDir, "report-" + i + ".json")),
        JSON.stringify({ kind: "cq00_fixture", index: i }) + "\n");
    await writeFile(guardedInside(root,join(reportDir, "oversize-report.json")),
      JSON.stringify({ kind: "cq00_fixture", data: "a".repeat(1024 * 1024 + 1) }));
    // A symlink points only between directories inside this disposable fixture.
    try {
      await symlink(reportDir, guardedInside(root,join(data, "symlink-internal")));
      link = "created";
    } catch (e) { link = "UNSUPPORTED:" + (e?.code ?? "unknown"); }
    const denied = guardedInside(root, join(data, "permission-test"));
    await mkdir(denied);
    try { await chmod(denied, 0); permission = "chmod_000_created"; }
    catch (e) { permission = "UNSUPPORTED:" + (e?.code ?? "unknown"); }
    return {
      root, data, reportDir, denied, entries, depth, reports,
      creation_ms: performance.now() - start, link, permission,
      async cleanup() {
        // chmod back so nonroot cleanup succeeds; no other path is touched.
        try { await chmod(denied, 0o700); } catch { /* best effort */ }
        if ((await stat(root)).isDirectory()) await rm(root, {recursive:true, force:true});
      },
    };
  } catch (error) {
    try { await chmod(join(data, "permission-test"), 0o700); } catch {}
    await rm(root, {recursive:true, force:true});
    throw error;
  }
}
export function percentile(numbers, fraction) {
  if (!numbers.length) return null;
  const s = [...numbers].sort((a,b)=>a-b);
  return Number(s[Math.max(0,Math.ceil(s.length*fraction)-1)].toFixed(4));
}
/**
 * Local loopback HTTP service only. Provides controlled response failures;
 * user-supplied public addresses must NOT be passed to this fixture.
 */
export async function makeLoopbackFixture({ delayMs = 250 } = {}) {
  if (!Number.isSafeInteger(delayMs) || delayMs < 1 || delayMs > 5000) throw Error("invalid delay");
  const timers = new Set();
  const counts = { mutates: 0, health: 0, redirectRequests: 0, oversizedRequests: 0, delayedMutations: 0 };
  const server = createServer((req,res)=>{
    const path = new URL(req.url ?? "/", "http://localhost").pathname;
    if (path === "/redirect-off-origin") {
      counts.redirectRequests++;
      res.writeHead(302, { location: "https://example.invalid/cq00-forbidden-redirect" });
      res.end();
      return;
    }
    if (path === "/oversize") {
      counts.oversizedRequests++;
      res.writeHead(200, { "content-type":"application/octet-stream" });
      res.end(Buffer.alloc(512 * 1024, 65));
      return;
    }
    if ((path === "/slow-mutate-headers" || path === "/slow-mutate-body") && req.method === "POST") {
      counts.mutates++;
      counts.delayedMutations++;
      if (path === "/slow-mutate-body") {
        res.writeHead(200, {"content-type":"application/json"});
        res.write('{"job_id":"');
      }
      const t=setTimeout(()=>{
        timers.delete(t);
        if(res.destroyed)return;
        if(path === "/slow-mutate-headers"){
          res.writeHead(200, {"content-type":"application/json"});
          res.end('{"job_id":"cq00-slow-headers"}');
        } else res.end('cq00-slow-body"}');
      },delayMs);
      timers.add(t);
      return;
    }
    if (path === "/v1/jobs" && req.method === "POST") {
      counts.mutates++;
      res.writeHead(200, {"content-type":"application/json"});
      res.end('{"job_id":"cq00-synthetic"}');
      return;
    }
    if (path === "/v1/health") {
      counts.health++;
      res.writeHead(200, {"content-type":"application/json"});
      res.end('{"status":"fixture-ok"}');
      return;
    }
    if (path === "/error") {
      res.writeHead(400, {"content-type":"application/json"});
      res.end('{"error":{"code":"fixture-bad-request"}}');
      return;
    }
    if (path === "/slow-headers") {
      const t = setTimeout(()=>{
        timers.delete(t); if (res.destroyed) return;
        res.writeHead(200, {"content-type":"application/json"});
        res.end('{"status":"late"}');
      },delayMs);
      timers.add(t);
      return;
    }
    if (path === "/slow-body") {
      res.writeHead(200, {"content-type":"application/json"});
      res.write('{"status":"');
      const t=setTimeout(()=>{timers.delete(t);if(!res.destroyed)res.end('late"}');},delayMs);
      timers.add(t);
      return;
    }
    res.writeHead(404);res.end();
  });
  server.listen(0,"127.0.0.1");await once(server,"listening");
  const address=server.address();
  if (!address || typeof address === "string") throw Error("loopback bind failed");
  return {
    url:"http://127.0.0.1:" + address.port, counts,
    async cleanup(){
      for (const t of timers) clearTimeout(t);
      server.closeAllConnections();
      await new Promise(done=>server.close(done));
    },
  };
}
/** External driver timeout: NOT a claim that product has a deadline. */
export const CQ00_MAX_RESPONSE_BYTES = 64 * 1024;

/** Bounded external harness fetch, never follow redirects or make a remote request. */
export async function externallyBoundedFetch(input, opts={}) {
  const parsed=new URL(input);
  if (parsed.protocol !== "http:" ||
      !["localhost","127.0.0.1","::1","[::1]"].includes(parsed.hostname) ||
      parsed.username || parsed.password || parsed.hash)
    throw Error("CQ00 only permits unauthenticated HTTP loopback destinations");
  const milliseconds=opts.timeoutMs ?? 200;
  if (!Number.isInteger(milliseconds)||milliseconds<10||milliseconds>5000) throw Error("invalid driver deadline");
  if (!["GET","POST"].includes(opts.method??"GET")) throw Error("invalid CQ00 method");
  const controller=new AbortController();
  const timer=setTimeout(()=>controller.abort("CQ00_EXTERNAL_DRIVER_TIMEOUT"),milliseconds);
  const start=performance.now();
  let response;
  try {
    response=await fetch(parsed,{method:opts.method??"GET",signal:controller.signal,redirect:"manual",
      headers:{"accept":"application/json"}});
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel();
      return {kind:"redirect-refused",status:response.status,
        elapsed_ms:performance.now()-start,body_bytes:0};
    }
    let bytes=0;
    if(response.body){
      const reader=response.body.getReader();
      try {
        for (;;) {
          const chunk=await reader.read();
          if(chunk.done)break;
          bytes+=chunk.value.byteLength;
          if(bytes>CQ00_MAX_RESPONSE_BYTES){
            // Aborting independently bounds a malicious/oversized stream.
            controller.abort("CQ00_BODY_LIMIT");
            return {kind:"body-limit",status:response.status,body_bytes:bytes,
              elapsed_ms:performance.now()-start};
          }
        }
      } finally {reader.releaseLock();}
    }
    return {kind:"response",status:response.status,elapsed_ms:performance.now()-start,body_bytes:bytes};
  } catch(e) {
    return {kind:"error",error_name:e?.name??"Error",elapsed_ms:performance.now()-start};
  } finally {clearTimeout(timer);}
}
