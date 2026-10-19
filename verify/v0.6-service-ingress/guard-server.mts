/**
 * Q06 (#360) E3 — P2: stable Cell ingress guard endpoint.
 *
 * Real product code: createV06CellIngressGuard (G01) — every request and
 * every stream revalidation performs a FRESH CP currentness read over real
 * HTTP to the CP source process. The reverse proxy wrapper is the
 * "controlled Cell reverse-proxy ingress" of D-09d (harness-owned transport,
 * the product guard is the authority). Long-lived /stream responses are
 * revalidated on a short interval and CUT when currentness is lost.
 */
import { createServer } from "node:http";
import { createV06CellIngressGuard } from "../../packages/network/src/v06-ingress-guard.ts";

const PORT = Number(process.env.Q06_GUARD_PORT ?? 47632);
const CP = `http://127.0.0.1:${Number(process.env.Q06_CP_PORT ?? 47631)}`;
const WORKER = process.env.Q06_WORKER_URL ?? "http://172.31.202.20:8080";
const GUARD_IDENTITY = "guard-q06";

const ROUTE = {
  exposure_id: "exp-01", service_id: "svc-01",
  effective_tenant: "tenant-q06", deployment_id: "dep-q06",
  visibility: "authenticated", protocol: "http",
  public_visibility_approved: false, policy_revision: "policy-01",
  generation: 2, lease_id: "lease-01", epoch: 3,
  owner_id: "owner-01", agent_incarnation_id: "inc-01", execution_id: "exec-01",
  route_target: "cell_ingress_guard", approved_cell_ingress_identity: GUARD_IDENTITY,
  private_target_ref: "cell-private:service-a", route_generation: 7,
  expires_at: "2026-10-12T23:59:00Z", receipt_nonce: "nonce-01",
};

const currentness = {
  async readCurrent(route) {
    const res = await fetch(`${CP}/currentness`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ route }),
    });
    if (!res.ok) return { available: false, reason: "INGRESS_UNAVAILABLE" };
    return await res.json();
  },
};
const guard = createV06CellIngressGuard({
  approved_cell_ingress_identity: GUARD_IDENTITY,
  currentness,
  now: () => new Date().toISOString(),
});
const SECURITY = { authenticated_principal: true, private_network: false };

const server = createServer(async (req, res) => {
  const decision = await guard.admit(ROUTE, SECURITY);
  if (!decision.admitted) {
    res.writeHead(503, { "content-type": "application/json" });
    res.end(JSON.stringify({ denied: true, reason: decision.reason }));
    return;
  }
  const url = `${WORKER}${req.url}`;
  if (req.url === "/stream") {
    // Long-lived stream: revalidate every 500ms; cut when currentness lost.
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    let open = true;
    res.on("close", () => { open = false; });
    let chunk = 0;
    const pump = setInterval(async () => {
      if (!open) { clearInterval(pump); return; }
      res.write(`data: chunk-${chunk += 1}\n\n`);
      const re = await guard.revalidateStream(ROUTE, SECURITY);
      if (!re.keep_open) {
        res.write(`data: revoked\n\n`);
        res.destroy();
        clearInterval(pump);
        open = false;
      }
    }, 500);
    return;
  }
  const upstream = await fetch(url, { method: req.method });
  const body = Buffer.from(await upstream.arrayBuffer());
  res.writeHead(upstream.status, { "content-type": upstream.headers.get("content-type") ?? "text/plain" });
  res.end(body);
});
server.listen(PORT, "0.0.0.0", () => {
  process.stdout.write(`q06 guard on 0.0.0.0:${PORT} -> worker ${WORKER}\n`);
});
