/**
 * SEP04-A (#728) — resource/lease/node/topology JSON domain registrar.
 *
 * Importable domain module for the standalone Admin-Web; central composition
 * (server.ts mounting) is deliberately deferred to #760. Reuses the existing
 * control-plane ports and runtime handles as the ONLY authority:
 *
 * - Leases are tenant-pinned per CP row; ownerless or malformed feeds fail
 *   closed and are never rendered as an empty/healthy list.
 * - Fixed-pool nodes carry no tenant field, so the whole feed is fenced behind
 *   the deployment-effective tenant (same rule as routes/admin-web-pool.ts).
 *   Node inventory here is pool membership — NEVER Cell worker lifecycle.
 * - Network/storage have no authoritative admin-plane feed: they are reported
 *   as unknown with null evidence instead of fabricated segments or counts.
 * - Lease release / SSH / WebSSH resolve and authorize the lease BEFORE any
 *   effect, require an interactive session + CSRF + explicit confirmation,
 *   and are audited on the success path only. Release and all opens stay
 *   blocked for terminal leases; ssh-close additionally accepts an
 *   owner-verified TERMINAL lease so break-glass grants cannot strand, but
 *   only when the CP row still carries durable provider/region/instance
 *   identity — otherwise it fails closed with a typed cleanup-unknown state
 *   instead of claiming a revocation it cannot target.
 */
import type { AdminRouteRegistrar } from "../../server-context.ts";
import { CpError } from "../../cp-client.ts";
import { projectPoolNodes } from "../../routes/admin-web-pool.ts";
import {
  buildResourceTopology,
  projectResourceLeases,
  unknownPlaneEvidence,
  type ResourceLeaseRow,
} from "./projection.ts";

const LEASE_ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const OCTET = /^(?:25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])$/;
const ipv4 = (value: string): boolean => {
  const parts = value.split(".");
  return parts.length === 4 && parts.every((p) => OCTET.test(p));
};

export const registerAdminWebResourceRoutes: AdminRouteRegistrar = (app, ctx) => {
  const { requireJsonRole, tenantFilter, config, cp, runtime, audit } = ctx;
  const headers = (reply: { header(name: string, value: string): unknown }) => {
    reply.header("cache-control", "no-store");
    reply.header("vary", "Cookie, Authorization");
    reply.header("x-content-type-options", "nosniff");
  };
  // The pool-node feed (like the fixed-pool route) has no per-row tenant; it
  // is exposed only to the server's explicit effective deployment tenant.
  const deploymentAllowed = (tenant: string) => Boolean(config.effectiveTenant) && config.effectiveTenant === tenant;

  /**
   * Resolve one tenant-owned lease with a bound instance. Terminal leases are
   * rejected for every caller by default; ssh-close passes allowTerminal to
   * clean up stranded break-glass grants, but only when the CP row still
   * carries durable provider/region/instance identity to target revocation.
   */
  async function ownedLease(id: string, tenant: string, opts: { allowTerminal?: boolean } = {}): Promise<
    | { ok: true; lease: ResourceLeaseRow }
    | { ok: false; status: 404 | 409 | 503; code: string } > {
    let raw: unknown;
    try {
      raw = await cp.listLeases();
    } catch {
      return { ok: false, status: 503, code: "control_plane_unavailable" };
    }
    const projected = projectResourceLeases(raw, tenant);
    if (!projected.ok) return { ok: false, status: 503, code: projected.code };
    const lease = projected.leases.find((l) => l.id === id);
    // Foreign and absent lease ids are indistinguishable: typed not-found, zero effect.
    if (!lease) return { ok: false, status: 404, code: "not_found" };
    if (lease.terminal) {
      if (!opts.allowTerminal) return { ok: false, status: 409, code: "lease_terminal" };
      // Terminal cleanup without durable identity cannot be targeted; report
      // cleanup unknown (fail closed) rather than claiming a revocation.
      if (!lease.region || !lease.resourceId)
        return { ok: false, status: 409, code: "cleanup_identity_missing" };
    }
    return { ok: true, lease };
  }

  app.get("/api/v2/admin/resources/leases", async (req, reply) => {
    headers(reply);
    const auth = requireJsonRole("viewer")(req, reply);
    if (!auth) return reply;
    if (Object.keys((req.query ?? {}) as Record<string, unknown>).length > 0)
      return reply.status(400).send({ ok: false, error: { code: "invalid_query" } });
    try {
      const outcome = projectResourceLeases(await cp.listLeases(), tenantFilter(auth));
      if (!outcome.ok) return reply.status(503).send({ ok: false, error: { code: outcome.code } });
      return reply.send({ ok: true, leases: outcome.leases, observedAt: new Date().toISOString() });
    } catch {
      return reply.status(503).send({ ok: false, error: { code: "control_plane_unavailable" } });
    }
  });

  app.post("/api/v2/admin/resources/leases/:id/release", async (req, reply) => {
    headers(reply);
    const auth = requireJsonRole("operator")(req, reply);
    if (!auth) return reply;
    if (auth.via !== "session") return reply.status(403).send({ ok: false, error: { code: "session_required" } });
    const id = (req.params as { id: string }).id;
    const body = (req.body ?? {}) as Record<string, unknown>;
    if (!LEASE_ID.test(id) ||
        Object.keys(body).some((k) => !["_csrf", "confirm", "expectedState", "reason"].includes(k)) ||
        body.confirm !== true ||
        typeof body.expectedState !== "string" || body.expectedState.length > 64 ||
        (body.reason !== undefined && (typeof body.reason !== "string" || body.reason.length > 128))) {
      return reply.status(400).send({ ok: false, error: { code: "invalid_release_request" } });
    }
    const owned = await ownedLease(id, tenantFilter(auth));
    if (!owned.ok) return reply.status(owned.status).send({ ok: false, error: { code: owned.code } });
    if (body.expectedState !== owned.lease.state)
      return reply.status(409).send({ ok: false, error: { code: "stale_lease_state" } });
    const reason = typeof body.reason === "string" && body.reason.trim() ? body.reason.trim() : "admin manual release";
    try {
      await cp.releaseLease(id, reason);
    } catch (err) {
      if (err instanceof CpError && err.code === "OUTCOME_UNKNOWN")
        return reply.status(503).send({ ok: false, error: { code: "outcome_unknown" } });
      return reply.status(503).send({ ok: false, error: { code: "release_unconfirmed" } });
    }
    audit(auth, "lease.release", id, `资源屏释放租约（${reason}）；最终状态以重新读取为准`);
    return reply.status(202).send({ ok: true, accepted: true, code: "release_requested" });
  });

  app.post("/api/v2/admin/resources/leases/:id/webssh", async (req, reply) => {
    headers(reply);
    const auth = requireJsonRole("operator")(req, reply);
    if (!auth) return reply;
    if (auth.via !== "session") return reply.status(403).send({ ok: false, error: { code: "session_required" } });
    const id = (req.params as { id: string }).id;
    const body = (req.body ?? {}) as Record<string, unknown>;
    if (!LEASE_ID.test(id) || Object.keys(body).some((k) => !["_csrf", "confirm"].includes(k)) || body.confirm !== true)
      return reply.status(400).send({ ok: false, error: { code: "invalid_webssh_request" } });
    const owned = await ownedLease(id, tenantFilter(auth));
    if (!owned.ok) return reply.status(owned.status).send({ ok: false, error: { code: owned.code } });
    if (!owned.lease.resourceId)
      return reply.status(409).send({ ok: false, error: { code: "lease_has_no_instance" } });
    if (!runtime.webSsh)
      return reply.status(503).send({ ok: false, error: { code: "webssh_unavailable" } });
    try {
      const session = await runtime.webSsh.open({
        provider: owned.lease.provider,
        region: owned.lease.region ?? "",
        lease_id: owned.lease.id,
        instance_id: owned.lease.resourceId,
      });
      audit(auth, "webssh.open", owned.lease.resourceId, `资源屏打开网页终端（槽位 ${session.slot}，15 分钟空闲自动关闭）`);
      // Auth-by-URL: the terminal URL IS the credential. Relay credentials
      // (user/pass) are never reflected into the JSON response.
      return reply.send({
        ok: true, slot: session.slot, url: session.url, expiresAt: session.expiresAt,
        note: "终端 URL 即凭证，请勿分享；空闲 15 分钟自动关闭。",
      });
    } catch {
      return reply.status(503).send({ ok: false, error: { code: "webssh_open_unconfirmed" } });
    }
  });

  app.post("/api/v2/admin/resources/leases/:id/ssh-open", async (req, reply) => {
    headers(reply);
    const auth = requireJsonRole("admin")(req, reply);
    if (!auth) return reply;
    if (auth.via !== "session") return reply.status(403).send({ ok: false, error: { code: "session_required" } });
    const id = (req.params as { id: string }).id;
    const body = (req.body ?? {}) as Record<string, unknown>;
    if (!LEASE_ID.test(id) ||
        Object.keys(body).some((k) => !["_csrf", "confirm", "sourceIp"].includes(k)) ||
        body.confirm !== true ||
        typeof body.sourceIp !== "string" || !ipv4(body.sourceIp.trim())) {
      return reply.status(400).send({ ok: false, error: { code: "invalid_ssh_request" } });
    }
    const owned = await ownedLease(id, tenantFilter(auth));
    if (!owned.ok) return reply.status(owned.status).send({ ok: false, error: { code: owned.code } });
    if (!owned.lease.resourceId)
      return reply.status(409).send({ ok: false, error: { code: "lease_has_no_instance" } });
    if (!runtime.sshAccess)
      return reply.status(503).send({ ok: false, error: { code: "ssh_access_unavailable" } });
    const sourceIp = body.sourceIp.trim();
    try {
      const opened = await runtime.sshAccess.open({
        provider: owned.lease.provider,
        region: owned.lease.region ?? "",
        lease_id: owned.lease.id,
        instance_id: owned.lease.resourceId,
        source_ip: sourceIp,
      });
      audit(auth, "ssh.open", id, `资源屏临时 SSH 放行（来源 ${sourceIp}${opened.publicIp ? ` → 端口 ${opened.port}` : "，实例无公网 IP"}）`);
      return reply.send({
        ok: true, publicIp: opened.publicIp, port: opened.port, eipAttached: opened.eipAttached,
        note: opened.publicIp
          ? `ssh root@${opened.publicIp} -p ${opened.port}`
          : "实例无公网 IP（EIP 绑定失败）——规则已放行，请确认公网地址",
      });
    } catch {
      return reply.status(503).send({ ok: false, error: { code: "ssh_open_unconfirmed" } });
    }
  });

  app.post("/api/v2/admin/resources/leases/:id/ssh-close", async (req, reply) => {
    headers(reply);
    const auth = requireJsonRole("admin")(req, reply);
    if (!auth) return reply;
    if (auth.via !== "session") return reply.status(403).send({ ok: false, error: { code: "session_required" } });
    const id = (req.params as { id: string }).id;
    const body = (req.body ?? {}) as Record<string, unknown>;
    if (!LEASE_ID.test(id) || Object.keys(body).some((k) => !["_csrf", "confirm"].includes(k)) || body.confirm !== true)
      return reply.status(400).send({ ok: false, error: { code: "invalid_ssh_request" } });
    // Owner-verified terminal leases may still hold a stranded break-glass
    // grant; cleanup is allowed only with durable identity (checked inside).
    const owned = await ownedLease(id, tenantFilter(auth), { allowTerminal: true });
    if (!owned.ok) return reply.status(owned.status).send({ ok: false, error: { code: owned.code } });
    if (!owned.lease.resourceId)
      return reply.status(409).send({ ok: false, error: { code: "lease_has_no_instance" } });
    if (!runtime.sshAccess)
      return reply.status(503).send({ ok: false, error: { code: "ssh_access_unavailable" } });
    try {
      await runtime.sshAccess.close({
        provider: owned.lease.provider,
        region: owned.lease.region ?? "",
        lease_id: owned.lease.id,
        instance_id: owned.lease.resourceId,
      });
      audit(auth, "ssh.close", id, owned.lease.terminal
        ? "资源屏清理已终结租约残留的 SSH 放行并释放临时 EIP"
        : "资源屏撤销 SSH 放行并释放临时 EIP");
      return reply.send({ ok: true });
    } catch {
      return reply.status(503).send({ ok: false, error: { code: "ssh_close_unconfirmed" } });
    }
  });

  app.get("/api/v2/admin/resources/nodes", async (req, reply) => {
    headers(reply);
    const auth = requireJsonRole("viewer")(req, reply);
    if (!auth) return reply;
    if (Object.keys((req.query ?? {}) as Record<string, unknown>).length > 0)
      return reply.status(400).send({ ok: false, error: { code: "invalid_query" } });
    if (!deploymentAllowed(tenantFilter(auth)))
      return reply.status(503).send({ ok: false, error: { code: "deployment_tenant_unverified" } });
    try {
      const outcome = projectPoolNodes(await cp.listPoolNodes());
      if (!outcome.ok) return reply.status(503).send({ ok: false, error: { code: outcome.code } });
      return reply.send({
        ok: true, kind: "fixed_pool",
        // Membership inventory only: the admin plane does not power nodes on/off
        // and this list says nothing about Cell worker lifecycle.
        lifecycleNote: "节点清单仅代表固定池登记与心跳；节点上下电与 Cell Worker 生命周期不在此管理。",
        nodes: outcome.nodes, observedAt: new Date().toISOString(),
      });
    } catch {
      return reply.status(503).send({ ok: false, error: { code: "control_plane_unavailable" } });
    }
  });

  app.get("/api/v2/admin/resources/topology", async (req, reply) => {
    headers(reply);
    const auth = requireJsonRole("viewer")(req, reply);
    if (!auth) return reply;
    if (Object.keys((req.query ?? {}) as Record<string, unknown>).length > 0)
      return reply.status(400).send({ ok: false, error: { code: "invalid_query" } });
    if (!deploymentAllowed(tenantFilter(auth)))
      return reply.status(503).send({ ok: false, error: { code: "deployment_tenant_unverified" } });
    const tenant = tenantFilter(auth);
    try {
      const [leasesRaw, nodesRaw] = await Promise.all([cp.listLeases(), cp.listPoolNodes()]);
      const leases = projectResourceLeases(leasesRaw, tenant);
      if (!leases.ok) return reply.status(503).send({ ok: false, error: { code: leases.code } });
      const nodes = projectPoolNodes(nodesRaw);
      if (!nodes.ok) return reply.status(503).send({ ok: false, error: { code: nodes.code } });
      const at = new Date().toISOString();
      return reply.send({
        ok: true, topology: buildResourceTopology(leases.leases, nodes.nodes, at),
        network: unknownPlaneEvidence("network", at),
        storage: unknownPlaneEvidence("storage", at),
      });
    } catch {
      return reply.status(503).send({ ok: false, error: { code: "control_plane_unavailable" } });
    }
  });

  app.get("/api/v2/admin/resources/network", async (req, reply) => {
    headers(reply);
    const auth = requireJsonRole("viewer")(req, reply);
    if (!auth) return reply;
    if (Object.keys((req.query ?? {}) as Record<string, unknown>).length > 0)
      return reply.status(400).send({ ok: false, error: { code: "invalid_query" } });
    return reply.send({ ok: true, ...unknownPlaneEvidence("network", new Date().toISOString()) });
  });

  app.get("/api/v2/admin/resources/storage", async (req, reply) => {
    headers(reply);
    const auth = requireJsonRole("viewer")(req, reply);
    if (!auth) return reply;
    if (Object.keys((req.query ?? {}) as Record<string, unknown>).length > 0)
      return reply.status(400).send({ ok: false, error: { code: "invalid_query" } });
    return reply.send({ ok: true, ...unknownPlaneEvidence("storage", new Date().toISOString()) });
  });
};
