/**
 * v0.6 CJ6 — bounded operator-managed HTTP Cell ingress data plane.
 *
 * This is NOT a tunnel/provisioner. The operator attaches a separately
 * approved HTTP(S) ingress to this LOOPBACK-only guard listener. All
 * connection/stream decisions use the existing G01 currentness authority.
 * No caller-supplied Worker IP, arbitrary URL, path or provider credentials
 * can become a private backend. Not activated until explicit CP wiring.
 */
import { createServer, request as httpRequest } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createHmac, timingSafeEqual } from "node:crypto";
import { isIP } from "node:net";
import { V06ExposureRoutePlanSchema } from "../../contracts/src/v06-service.ts";
import type { V06ExposureRoutePlan } from "../../contracts/src/v06-service.ts";
import type { createV06CellIngressGuard, V06IngressRequestSecurityContext } from "./v06-ingress-guard.ts";

type Guard = ReturnType<typeof createV06CellIngressGuard>;
type Backend = { address: string; port: number };
const BAD_HEADER = /^(?:host|authorization|proxy-authorization|connection|upgrade|keep-alive|te|trailer|transfer-encoding|forwarded|x-forwarded-.*|x-runx-.*)$/i;

function privateIpv4(address: string): boolean {
  if (isIP(address) !== 4) return false;
  const a = address.split(".").map(Number);
  return a[0] === 10 || a[0] === 127 ||
    (a[0] === 172 && a[1]! >= 16 && a[1]! <= 31) ||
    (a[0] === 192 && a[1] === 168);
}
function safeToken(received: string | undefined, expected: string): boolean {
  if (received == null || !received.startsWith("Bearer ")) return false;
  const a = Buffer.from(received.slice(7), "utf8");
  const b = Buffer.from(expected, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}
function deny(res: ServerResponse, status: number, reason: string): void {
  if (res.headersSent) { res.destroy(); return; }
  res.writeHead(status, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
  res.end(reason);
}

export interface V06OperatorProxyPorts {
  /** Immutable, operator-owned secret resolved outside HTTP inputs/logging. */
  token: string;
  /** Operator-pinned Guard identity. Optional only for older deployments,
   * in which case public preflight remains disabled and fails closed. */
  preflightGuardIdentity?: string;
  /** Exact exposure ID only; must query the authoritative CP Store. */
  readRoute: (exposureId: string) => Promise<V06ExposureRoutePlan | null>;
  /** Operator-configured Cell backend mapping, never user/route URL parsing. */
  resolveApprovedPrivateTarget: (ref: string) => Promise<Backend | null>;
  /** G01 readCurrent() must perform a strongly current CP/Agent check. */
  guard: Pick<Guard, "admit" | "revalidateStream">;
  /** Trusted operator-injected proof of the ACTUAL client, not an incoming
   * x-forwarded-* header or the operator bridge bearer. Absent => untrusted. */
  verifiedCaller?: (req: IncomingMessage, route: V06ExposureRoutePlan) =>
    Promise<V06IngressRequestSecurityContext | null>;
  /** Bounded freshness interval in milliseconds; disabled rechecks forbidden. */
  streamRecheckMs?: number;
  maxBodyBytes?: number;
}
export function createV06OperatorProxyServer(ports: V06OperatorProxyPorts) {
  if (ports.token.length < 32 || ports.token.trim() !== ports.token) {
    throw new Error("operator ingress needs a nonempty opaque secret >=32 bytes");
  }
  const recheckMs = ports.streamRecheckMs ?? 250;
  if (!Number.isSafeInteger(recheckMs) || recheckMs < 50 || recheckMs > 5_000) {
    throw new Error("bounded stream revalidation interval required");
  }
  const maxBody = ports.maxBodyBytes ?? 8 * 1024 * 1024;
  if (!Number.isSafeInteger(maxBody) || maxBody < 1 || maxBody > 64 * 1024 * 1024) {
    throw new Error("bounded proxy request-body limit required");
  }

  async function verifiedCaller(
    req: IncomingMessage, route: V06ExposureRoutePlan,
  ): Promise<V06IngressRequestSecurityContext | null> {
    if (ports.verifiedCaller == null) {
      return { authenticated_principal: false, private_network: false };
    }
    // No caller-supplied boolean becomes authentication or Cell provenance.
    const proof = await ports.verifiedCaller(req, route);
    return proof != null && typeof proof.authenticated_principal === "boolean" &&
      typeof proof.private_network === "boolean" ? proof : null;
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    // A one-time public preflight must work BEFORE K01 is HEALTHY: it proves
    // a real public edge routes to this Guard without opening a Worker path.
    // It cannot authorize or return any private Service data.
    const preflight = /^\/e\/([A-Za-z0-9._-]{1,128})\/__runx\/guard-probe\/([a-f0-9]{32})$/.exec(req.url ?? "");
    if (preflight && req.method === "GET" &&
        ports.preflightGuardIdentity != null &&
        /^[A-Za-z0-9._-]{1,128}$/.test(ports.preflightGuardIdentity)) {
      const digest = createHmac("sha256", ports.token).update(
        "runx-v06-guard-preflight:" + ports.preflightGuardIdentity + ":" + preflight[1]! + ":" + preflight[2]!,
      ).digest("hex");
      res.writeHead(200, {
        "cache-control": "no-store", "content-length": "0",
        "x-runx-guard-preflight": digest,
      });
      res.end(); return;
    }
    if (!safeToken(req.headers.authorization, ports.token)) {
      deny(res, 403, "request denied"); return;
    }
    if (req.headers.upgrade || req.method === "CONNECT") {
      deny(res, 501, "unsupported ingress"); return;
    }
    if (req.method !== "GET" && req.method !== "HEAD" && req.method !== "POST") {
      deny(res, 405, "unsupported method"); return;
    }
    const rawPath = req.url ?? "/";
    const parsed = new URL(rawPath, "http://loopback.invalid");
    const match = /^\/e\/([A-Za-z0-9._-]{1,128})(\/.*)?$/.exec(parsed.pathname);
    if (!match) { deny(res, 404, "resource not visible"); return; }
    const exposureId = match[1]!;
    let route: V06ExposureRoutePlan | null;
    try { route = await ports.readRoute(exposureId); }
    catch { deny(res, 503, "ingress unavailable"); return; }
    // A client may have disappeared during any CP/guard/backend await.
    // Never launch a new private workload effect after the ingress is gone.
    if (res.destroyed || res.writableEnded) return;
    const checked = route == null ? null : V06ExposureRoutePlanSchema.safeParse(route);
    if (!checked?.success || checked.data.exposure_id !== exposureId ||
        checked.data.route_target !== "cell_ingress_guard") {
      deny(res, 503, "ingress unavailable"); return;
    }
    const admittedRoute = checked.data;
    // Operator bearer authenticates the bridge ONLY, not the end user.
    // Without an independently configured trusted proof, only explicitly
    // authorized PUBLIC policy may pass; private/authenticated fail closed.
    let security: V06IngressRequestSecurityContext | null;
    try { security = await verifiedCaller(req, admittedRoute); }
    catch { deny(res, 503, "client admission unavailable"); return; }
    if (security == null) { deny(res, 403, "client admission denied"); return; }
    let admission: Awaited<ReturnType<Guard["admit"]>>;
    try { admission = await ports.guard.admit(admittedRoute, security); }
    catch { deny(res, 503, "ingress unavailable"); return; }
    if (res.destroyed || res.writableEnded) return;
    if (!admission.admitted) {
      deny(res, admission.reason === "POLICY_DENIED" ? 403 : 503, "ingress unavailable"); return;
    }
    let backend: Backend | null;
    try { backend = await ports.resolveApprovedPrivateTarget(admittedRoute.private_target_ref); }
    catch { deny(res, 503, "ingress unavailable"); return; }
    if (res.destroyed || res.writableEnded) return;
    if (backend == null || !privateIpv4(backend.address) ||
        !Number.isSafeInteger(backend.port) || backend.port < 1 || backend.port > 65535) {
      deny(res, 503, "ingress unavailable"); return;
    }
    // The trusted target resolver may block while an owner is replaced.
    // Reobserve the SAME CP authority immediately before the first dial.
    let fresh: Awaited<ReturnType<Guard["admit"]>>;
    try {
      // Authentication may be revoked while target lookup awaits.
      const renewed = await verifiedCaller(req, admittedRoute);
      fresh = renewed == null
        ? { admitted: false, reason: "POLICY_DENIED" }
        : await ports.guard.admit(admittedRoute, renewed);
    } catch { deny(res, 503, "ingress unavailable"); return; }
    if (res.destroyed || res.writableEnded) return;
    if (!fresh.admitted) { deny(res, 503, "ingress unavailable"); return; }

    const headers: Record<string, string | string[]> = {};
    for (const [name, value] of Object.entries(req.headers)) {
      if (BAD_HEADER.test(name) || value === undefined) continue;
      headers[name] = value;
    }
    headers.host = backend.address + ":" + backend.port;
    const upstream = httpRequest({
      hostname: backend.address, port: backend.port,
      method: req.method, path: (match[2] ?? "/") + parsed.search,
      headers,
    });

    let finished = false;
    let checking = false;
    const interval = setInterval(async () => {
      if (finished || checking) return;
      checking = true;
      try {
        const renewed = await verifiedCaller(req, admittedRoute);
        const check = renewed == null
          ? { keep_open: false }
          : await ports.guard.revalidateStream(admittedRoute, renewed);
        if (!check.keep_open) {
          finished = true;
          upstream.destroy();
          deny(res, 503, "ingress unavailable");
        }
      } catch {
        finished = true;
        upstream.destroy();
        deny(res, 503, "ingress unavailable");
      } finally {
        checking = false;
      }
    }, recheckMs);
    interval.unref();
    const cleanup = () => { finished = true; clearInterval(interval); };
    res.once("close", () => { cleanup(); upstream.destroy(); });
    req.once("aborted", () => { cleanup(); upstream.destroy(); });
    upstream.once("error", () => { cleanup(); deny(res, 502, "private service unavailable"); });
    upstream.once("response", (backendRes) => {
      if (finished) { backendRes.destroy(); return; }
      const passHeaders: Record<string, string | string[]> = {};
      for (const [name, value] of Object.entries(backendRes.headers)) {
        if (BAD_HEADER.test(name) || value === undefined) continue;
        passHeaders[name] = value;
      }
      res.writeHead(backendRes.statusCode ?? 502, passHeaders);
      backendRes.pipe(res);
      backendRes.once("end", cleanup);
    });
    let bodyBytes = 0;
    req.on("data", (chunk: Buffer) => {
      bodyBytes += chunk.length;
      if (bodyBytes > maxBody && !finished) {
        cleanup();
        upstream.destroy();
        deny(res, 413, "request too large");
        req.destroy();
      }
    });
    req.pipe(upstream);
  }

  const server = createServer((req, res) => {
    void handle(req, res).catch(() => deny(res, 503, "ingress unavailable"));
  });
  server.headersTimeout = 15_000;
  server.requestTimeout = 30_000;
  server.on("upgrade", (_req, socket) => socket.destroy());
  return {
    /** Expose only read-only address; never the raw server.listen() API. */
    address: () => server.address(),
    async listenLoopback(port: number): Promise<number> {
      if (!Number.isSafeInteger(port) || port < 0 || port > 65535) {
        throw new Error("invalid loopback listen port");
      }
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, "127.0.0.1", () => {
          server.off("error", reject);
          resolve();
        });
      });
      const address = server.address();
      if (address == null || typeof address === "string" || address.address !== "127.0.0.1") {
        server.close();
        throw new Error("operator guard must bind loopback only");
      }
      return address.port;
    },
    async close(): Promise<void> {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => server.close(err => err == null ? resolve() : reject(err)));
    },
  };
}
