/**
 * Q06P (#362 remediation #3 successor) E3 — P2: stable Cell ingress guard endpoint.
 *
 * Real product code: createV06CellIngressGuard (G01) — every request and every
 * stream revalidation performs a FRESH CP currentness read over real HTTP to
 * the CP source process. Adapted from the #360 predecessor harness
 * (verify/v0.6-service-ingress/) with q06p_* names, a dynamic future
 * expires_at, and bound on 0.0.0.0:18091 so the WINDOWS host client (the
 * genuinely external compartment of this diagnostic) connects over real TCP.
 *
 * Security-context derivation (harness-owned transport, product guard is the
 * authority): in the trusted runx boundary the reverse proxy classifies the
 * caller. This harness classifies a caller as UNAUTHENTICATED only when the
 * harness marker header x-q06p-auth: none is present — that is how the
 * authenticated-policy negative probe is expressed; every other request is
 * treated as authenticated (same fixed context as the #360 predecessor run).
 */
import { createServer } from "node:http";
import { createV06CellIngressGuard } from "../../packages/network/src/v06-ingress-guard.ts";

const PORT = Number(process.env.Q06P_GUARD_PORT ?? 18091);
const CP = `http://127.0.0.1:${Number(process.env.Q06P_CP_PORT ?? 18092)}`;
const WORKER = process.env.Q06P_WORKER_URL ?? "http://172.31.204.20:8080";
const GUARD_IDENTITY = "guard-q06p";
const EXPIRES_AT = process.env.Q06P_EXPIRES_AT ?? new Date(Date.now() + 2 * 3600_000).toISOString();

const ROUTE = {
  exposure_id: "exp-q06p", service_id: "svc-q06p",
  effective_tenant: "tenant-q06p", deployment_id: "dep-q06p",
  visibility: "authenticated", protocol: "http",
  public_visibility_approved: false, policy_revision: "policy-01",
  generation: 2, lease_id: "lease-01", epoch: 3,
  owner_id: "owner-01", agent_incarnation_id: "inc-01", execution_id: "exec-01",
  route_target: "cell_ingress_guard", approved_cell_ingress_identity: GUARD_IDENTITY,
  private_target_ref: "cell-private:service-a", route_generation: 7,
  expires_at: EXPIRES_AT, receipt_nonce: "nonce-01",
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
  const security = req.headers["x-q06p-auth"] === "none"
    ? { authenticated_principal: false, private_network: false }
    : SECURITY;
  const decision = await guard.admit(ROUTE, security);
  if (!decision.admitted) {
    res.writeHead(503, { "content-type": "application/json" });
    res.end(JSON.stringify({ denied: true, reason: decision.reason }));
    return;
  }
  if (req.url === "/stream") {
    // Long-lived stream: revalidate every 500ms; cut when currentness is lost.
    // Natural life is 100 chunks x 400ms = 40s — a cut before that is the
    // revocation oracle, never the stream's own end.
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    let open = true;
    res.on("close", () => { open = false; });
    let chunk = 0;
    const pump = setInterval(async () => {
      if (!open) { clearInterval(pump); return; }
      res.write(`data: chunk-${chunk += 1}\n\n`);
      if (chunk >= 100) { clearInterval(pump); res.end(); open = false; return; }
      const re = await guard.revalidateStream(ROUTE, security);
      if (!re.keep_open) {
        res.write(`data: revoked\n\n`);
        res.destroy();
        clearInterval(pump);
        open = false;
      }
    }, 400);
    return;
  }
  const upstream = await fetch(`${WORKER}${req.url}`, { method: req.method });
  const body = Buffer.from(await upstream.arrayBuffer());
  res.writeHead(upstream.status, { "content-type": upstream.headers.get("content-type") ?? "text/plain" });
  res.end(body);
});
server.listen(PORT, "0.0.0.0", () => {
  process.stdout.write(`q06p guard on 0.0.0.0:${PORT} -> worker ${WORKER} (expires_at=${EXPIRES_AT})\n`);
});
