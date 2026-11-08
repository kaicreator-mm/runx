/**
 * Development/validation server for the NEW Admin-Web only.
 * One same-origin entry: static frontend + /api/** plus a narrow compatibility
 * action proxy. Never forwards to legacy SSR presentation routes or CP directly.
 * Production must use a separate trusted TLS-terminated reverse proxy; this
 * local HTTP validation server is not a production TLS edge.
 */
import { createServer, request as backendRequest } from "node:http";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const dist = fileURLToPath(new URL("../dist/", import.meta.url));
const port = Number(process.env.RUNX_ADMIN_WEB_PORT ?? 8790);
if (!Number.isSafeInteger(port) || port < 1024 || port > 65535) throw Error("invalid web port");
const api = new URL(process.env.RUNX_ADMIN_API_BASE ?? "http://127.0.0.1:8788/");
if (api.protocol !== "http:" || !["127.0.0.1", "localhost", "[::1]"].includes(api.hostname) ||
    api.username || api.password || api.pathname !== "/" || api.search || api.hash) {
  throw Error("local backend URL only (development proxy)");
}
const staticTypes = {
  "/main.js": "text/javascript; charset=utf-8",
  "/api.js": "text/javascript; charset=utf-8",
  "/form.js": "text/javascript; charset=utf-8",
  "/environment-projection.js": "text/javascript; charset=utf-8",
  "/search.js": "text/javascript; charset=utf-8",
  "/legacy-route-map.js": "text/javascript; charset=utf-8",
  "/screens/jobs/create.js": "text/javascript; charset=utf-8",
  "/screens/images/candidates.js": "text/javascript; charset=utf-8",
  "/app.css": "text/css; charset=utf-8",
  "/index.html": "text/html; charset=utf-8",
  "/screens/resources/screens.js": "text/javascript; charset=utf-8",
  "/screens/environments/mod.js": "text/javascript; charset=utf-8",
  "/screens/environments/client/mod.js": "text/javascript; charset=utf-8",
  "/screens/environments/projection/mod.js": "text/javascript; charset=utf-8",
  "/screens/environments/plans/mod.js": "text/javascript; charset=utf-8",
  "/screens/environments/pages/mod.js": "text/javascript; charset=utf-8",
  "/screens/integrations/mcp.js": "text/javascript; charset=utf-8",
  "/screens/integrations/reports.js": "text/javascript; charset=utf-8",
  "/screens/integrations/verification.js": "text/javascript; charset=utf-8",
  "/screens/identity/create-user.js": "text/javascript; charset=utf-8",
};
const csp = "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'";
function jsonError(res, status, code) {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", "x-content-type-options": "nosniff" });
  res.end(JSON.stringify({ok:false,error:{code}}));
}
function proxyApi(req,res) {
  const headers = {
    accept: "application/json",
    host: req.headers.host ?? "127.0.0.1",
    ...(req.headers.cookie ? {cookie:req.headers.cookie} : {}),
    "x-forwarded-for": req.socket.remoteAddress ?? "",
    "x-forwarded-proto": req.socket.encrypted ? "https" : "http",
    ...(req.headers.authorization ? {authorization:req.headers.authorization} : {}),
    ...(req.headers.origin ? {origin:req.headers.origin} : {}),
    ...(req.headers["content-type"] ? {"content-type":req.headers["content-type"]} : {}),
  };
  const proxy = backendRequest({
    hostname: api.hostname, port:api.port || 80, method:req.method,
    path:req.url, headers, timeout:10000,
  }, upstream => {
    const responseHeaders = {"cache-control":"no-store","x-content-type-options":"nosniff"};
    for (const name of ["content-type","set-cookie","vary","content-length","location"]) {
      if (upstream.headers[name] !== undefined) responseHeaders[name]=upstream.headers[name];
    }
    res.writeHead(upstream.statusCode ?? 502,responseHeaders);
    upstream.pipe(res);
  });
  proxy.on("error",()=>{if(!res.headersSent)jsonError(res,502,"backend_unavailable");else res.end();});
  proxy.on("timeout",()=>proxy.destroy(Error("backend_timeout")));
  req.pipe(proxy);
}
// These are the only legacy same-origin endpoints the new UI still consumes.
// Browser navigation keeps receiving the SPA; JSON fetches and explicit form
// submissions are proxied to the authenticated Fastify compatibility handlers.
const compatibilityJsonGets = new Set(["/market", "/nodes", "/selftest"]);
const compatibilityPostPaths = new Set([
  "/market/poller/preview", "/market/poller/start", "/market/poller/stop", "/market/poller/now",
  "/nodes/start", "/selftest", "/images/build", "/images/bake-full",
]);
const compatibilityNodeStop = /^\/nodes\/(?!\.{1,2}\/)[A-Za-z0-9_.:-]{1,128}\/stop$/;

createServer(async (req,res)=>{
  let url;
  try { url = new URL(req.url ?? "/", "http://localhost"); }
  catch { jsonError(res,400,"invalid_url");return; }
  if (url.pathname === "/api" || url.pathname.startsWith("/api/")) {
    if(!["GET","POST","HEAD"].includes(req.method??"")){jsonError(res,405,"method_not_allowed");return;}
    proxyApi(req,res);return;
  }
  const acceptsJson = typeof req.headers.accept === "string" &&
    req.headers.accept.toLowerCase().includes("application/json");
  if ((req.method === "GET" && acceptsJson && compatibilityJsonGets.has(url.pathname)) ||
      (req.method === "POST" &&
        (compatibilityPostPaths.has(url.pathname) || compatibilityNodeStop.test(url.pathname)))) {
    proxyApi(req,res);return;
  }
  if (req.method !== "GET" && req.method !== "HEAD"){jsonError(res,405,"method_not_allowed");return;}
  const path=Object.hasOwn(staticTypes,url.pathname) ? url.pathname :
    (["/","/login","/jobs","/jobs/new","/capabilities","/settings","/audit","/resources","/environments","/executions","/tokens","/integrations","/images","/ssh-keys","/pool","/search","/account","/users"].includes(url.pathname) ||
      /^\/jobs\/[^/]+$/.test(url.pathname) || /^\/environments\/[^/]+(?:\/executions(?:\/[^/]+)?|\/operations\/[^/]+)?$/.test(url.pathname) ||
      /^\/environments\/builds\/[^/]+$/.test(url.pathname) || /^\/images\/[^/]+$/.test(url.pathname) ||
      /^\/instances\/[^/]+$/.test(url.pathname) || /^\/reports\/[^/]+$/.test(url.pathname) ||
      ["/leases","/nodes","/network","/storage","/topo","/woodpecker","/market","/selftest","/reports","/v06","/workloads/new","/environments/new"].includes(url.pathname)) ? "/index.html" : null;
  if (!path){jsonError(res,404,"not_found");return;}
  try {
    const data=await readFile(join(dist,path.slice(1)));
    const type=staticTypes[path];
    res.writeHead(200,{"content-type":type,"content-security-policy":csp,"cache-control":"no-store",
      "x-content-type-options":"nosniff","referrer-policy":"same-origin"});
    res.end(req.method === "HEAD" ? undefined : data);
  }catch { jsonError(res,503,"frontend_not_built"); }
}).listen(port,"127.0.0.1",()=>console.log(`runx Admin-Web validation server on http://127.0.0.1:${port}`));
